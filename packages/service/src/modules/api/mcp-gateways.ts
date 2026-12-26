import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { discoverOAuthServerInfo } from '@modelcontextprotocol/sdk/client/auth.js';
import { z } from 'zod';
import { MCP_GATEWAY_SECRET_PREFIX, mcpCatalog, type McpGatewayConfig, type McpGatewaySecret, type McpGatewayView, type McpGatewaySecretView, type Limit, type McpServerConfig } from '@routerly/shared';
import { ConfigUpdateAbort, readConfig, updateConfig } from '../config/loader.js';
import { requestGatewayUrl } from '../../lib/public-url.js';

type GatewayRequest = Pick<FastifyRequest, 'headers' | 'protocol'>;
import { mcpCallsLimits } from '../budget/limit-schema.js';
import { mintSecret } from '../tokens/tokens.js';
import { abortTokenCaller, extendedExpiry, limitExpiry } from '../tokens/routes.js';
import { validationFailedBody } from './schemas.js';
import { discoverTools, UpstreamError } from '../mcp/gateway/upstream.js';
import { secretUsage } from '../mcp/gateway/gateway.js';
import { audit, err, requirePerm } from './mcp-servers.js';

// Management API for MCP gateways (named endpoints offered to MCP clients), their secrets and the
// server catalog. Error contract: { error, message, fields? }. Secret values are returned once, at
// creation, and never again; audit carries names and ids, never values.

const MAX_SECRETS = 50;
const slug = z.string().regex(/^[a-z0-9-]{1,40}$/, 'id must be lowercase letters, digits and dashes');
const exposes = z.record(slug, z.array(z.string().min(1).max(200)).max(500));

const base = {
  label: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  access: z.enum(['secrets', 'open']),
  /** The operator confirms that anyone who can reach the endpoint may call the exposed tools. */
  confirmOpen: z.boolean(),
  exposes,
  servers: z.array(slug).max(200),
};
const createSchema = z.object({ id: slug, ...base }).partial({ enabled: true, access: true, confirmOpen: true, exposes: true, servers: true });
const patchSchema = z.object(base).partial().refine((b) => Object.keys(b).length > 0, 'At least one field must be provided');
const secretBase = {
  name: z.string().trim().min(1).max(100),
  expiresAt: z.string().datetime().nullable(),
  scope: z.record(slug, z.array(z.string().min(1).max(200))).nullable(),
  limits: mcpCallsLimits,
};
const secretCreate = z.object(secretBase).partial({ expiresAt: true, scope: true, limits: true });
const secretPatch = z.object(secretBase).partial().refine((b) => Object.keys(b).length > 0, 'At least one field must be provided');

/** Absolute endpoint: the configured publicUrl, else the origin of the request (ROUT-1282). */
async function endpointOf(id: string, req: GatewayRequest): Promise<string> {
  return `${(await requestGatewayUrl(req)).url}/mcp/gateways/${id}`;
}

/** The view carries no hash: secrets show name, snippet, dates and consumption. */
async function secretViews(secrets: McpGatewaySecret[]): Promise<McpGatewaySecretView[]> {
  const usage = await secretUsage(secrets);
  return secrets.map(({ secretHash: _h, ...s }) => ({ ...s, usage: usage.get(s.id) ?? [] }));
}

export async function gatewayView(g: McpGatewayConfig, req: GatewayRequest): Promise<McpGatewayView> {
  return { ...g, secrets: await secretViews(g.secrets), endpoint: await endpointOf(g.id, req) };
}

/** Every exposed tool must be switched on at its server. Returns the first offending field. */
function exposureIssue(exp: Record<string, string[]>, servers: McpServerConfig[], members: string[]): { code: string; path: string; message: string } | null {
  for (const [sid, names] of Object.entries(exp)) {
    const server = servers.find((s) => s.id === sid);
    if (!server) return { code: 'mcp_server_not_found', path: `exposes.${sid}`, message: `MCP server "${sid}" not found` };
    if (!members.includes(sid)) return { code: 'mcp_gateway_server_not_member', path: `exposes.${sid}`, message: `Server "${sid}" is not a member of this gateway: add it first with PUT /api/mcp-gateways/:id/servers/${sid}` };
    for (const n of names) {
      if (!server.tools[n]?.enabled) return { code: 'mcp_gateway_tool_not_on_server', path: `exposes.${sid}`, message: `Tool "${n}" is not switched on at server "${sid}"` };
    }
  }
  return null;
}

/** Every member must be a registered server. */
function memberIssue(members: string[], servers: McpServerConfig[]) {
  const id = members.find((m) => !servers.some((s) => s.id === m));
  return id ? { code: 'mcp_server_not_found', path: 'servers', message: `MCP server "${id}" not found` } : null;
}

const issueBody = (bad: { code: string; path: string; message: string }) => ({ ...err(bad.code, bad.message), fields: [{ path: bad.path, message: bad.message }] });
const notFound = (id: string) => err('mcp_gateway_not_found', `MCP gateway "${id}" not found`);
const OPEN_MSG = 'Open access lets anyone who reaches this endpoint call the exposed tools without credentials. Send confirmOpen: true to confirm.';
const OPEN_FROM_SESSION = 'API tokens cannot open a gateway to callers without credentials: use a signed-in session';

/** Tools a caller without credentials may call on this gateway. */
const anonymousTools = (g: McpGatewayConfig) =>
  g.access === 'open' && g.enabled ? Object.entries(g.exposes).flatMap(([server, names]) => names.map((name) => `${server}/${name}`)) : [];

/** Whether a write gives callers without credentials access they did not have. */
function opensGateway(before: McpGatewayConfig | undefined, after: McpGatewayConfig): boolean {
  if (after.access !== 'open') return false;
  if (before?.access !== 'open' || (after.enabled && !before.enabled)) return true;
  const had = anonymousTools(before);
  return anonymousTools(after).some((tool) => !had.includes(tool));
}

/** A gateway secret calls the tools: a token issues or changes one only if it may call them itself. */
const tokenMayUse = (req: FastifyRequest, reply: FastifyReply) => !req.authVia?.tokenId || requirePerm(req, 'mcpgw:use', reply);

export const mcpGatewaysRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/mcp-gateways', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:read', reply)) return;
    return reply.send(await Promise.all((await readConfig('mcpGateways')).map((g) => gatewayView(g, req))));
  });

  fastify.get<{ Params: { id: string } }>('/api/mcp-gateways/:id', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:read', reply)) return;
    const g = (await readConfig('mcpGateways')).find((x) => x.id === req.params.id);
    if (!g) return reply.status(404).send(notFound(req.params.id));
    return reply.send(await gatewayView(g, req));
  });

  fastify.post('/api/mcp-gateways', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid MCP gateway', parsed.error));
    const b = parsed.data;
    const access = b.access ?? 'secrets';
    if (access === 'open' && b.confirmOpen !== true) return reply.status(422).send(err('mcp_gateway_open_unconfirmed', OPEN_MSG));
    const members = [...new Set(b.servers ?? [])];
    const gw: McpGatewayConfig = { id: b.id, label: b.label, enabled: b.enabled ?? true, access, servers: members, exposes: b.exposes ?? {}, secrets: [], createdAt: new Date().toISOString() };
    try {
      // The servers are read under the gateway lock: a deleted one is either refused here or cleaned up after.
      await updateConfig('mcpGateways', async (all) => {
        const servers = await readConfig('mcpServers');
        const bad = memberIssue(members, servers) ?? exposureIssue(b.exposes ?? {}, servers, members);
        if (bad) throw new ConfigUpdateAbort(422, issueBody(bad));
        if (all.some((g) => g.id === gw.id)) throw new ConfigUpdateAbort(409, err('mcp_gateway_exists', `MCP gateway "${b.id}" already exists`));
        if (opensGateway(undefined, gw)) abortTokenCaller(req, OPEN_FROM_SESSION);
        return [...all, gw];
      });
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    audit(req, 'mcp-gateway:create', 'success', { id: gw.id, access });
    if (access === 'open') audit(req, 'mcp-gateway:access', 'success', { id: gw.id, from: null, to: 'open', warning: 'anonymous access' });
    return reply.status(201).send(await gatewayView(gw, req));
  });

  fastify.put<{ Params: { id: string } }>('/api/mcp-gateways/:id', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid MCP gateway', parsed.error));
    const { confirmOpen, ...b } = parsed.data;
    let current!: McpGatewayConfig;
    let next!: McpGatewayConfig;
    try {
      await updateConfig('mcpGateways', async (all) => {
        const found = all.find((g) => g.id === req.params.id);
        if (!found) throw new ConfigUpdateAbort(404, notFound(req.params.id));
        current = found;
        if (b.access === 'open' && current.access !== 'open' && confirmOpen !== true) throw new ConfigUpdateAbort(422, err('mcp_gateway_open_unconfirmed', OPEN_MSG));
        const members = b.servers ? [...new Set(b.servers)] : current.servers;
        if (b.exposes || b.servers) {
          const servers = await readConfig('mcpServers');
          const bad = exposureIssue(b.exposes ?? {}, servers, members) ?? memberIssue(members, servers);
          if (bad) throw new ConfigUpdateAbort(422, issueBody(bad));
        }
        next = { ...current, ...(b as Partial<McpGatewayConfig>), servers: members };
        // A server that stops being a member takes its tool choices with it.
        next.exposes = Object.fromEntries(Object.entries(next.exposes).filter(([id]) => members.includes(id)));
        if (opensGateway(current, next)) abortTokenCaller(req, OPEN_FROM_SESSION);
        return all.map((g) => (g.id === next.id ? next : g));
      });
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    audit(req, 'mcp-gateway:update', 'success', { id: next.id, fields: Object.keys(b), ...(b.exposes ? { exposes: Object.fromEntries(Object.entries(b.exposes).map(([k, v]) => [k, v.length])) } : {}) });
    if (b.access && b.access !== current.access) audit(req, 'mcp-gateway:access', 'success', { id: next.id, from: current.access, to: b.access, ...(b.access === 'open' ? { warning: 'anonymous access' } : {}) });
    return reply.send(await gatewayView(next, req));
  });

  fastify.delete<{ Params: { id: string } }>('/api/mcp-gateways/:id', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    let found = false;
    await updateConfig('mcpGateways', (all) => { found = all.some((g) => g.id === req.params.id); return all.filter((g) => g.id !== req.params.id); });
    if (!found) return reply.status(404).send(notFound(req.params.id));
    audit(req, 'mcp-gateway:delete', 'success', { id: req.params.id });
    return reply.status(204).send();
  });

  // ── Members ────────────────────────────────────────────────────────────────
  // Adding a server makes it a member with every tool off; the tools are chosen with PUT /api/mcp-gateways/:id.
  fastify.put<{ Params: { id: string; serverId: string } }>('/api/mcp-gateways/:id/servers/:serverId', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const { id, serverId } = req.params;
    let next: McpGatewayConfig | undefined;
    let added = false;
    try {
      await updateConfig('mcpGateways', async (all) => {
        if (!(await readConfig('mcpServers')).some((s) => s.id === serverId)) throw new ConfigUpdateAbort(404, err('mcp_server_not_found', `MCP server "${serverId}" not found`));
        const mapped = all.map((g) => {
          if (g.id !== id) return g;
          added = !g.servers.includes(serverId);
          return (next = added ? { ...g, servers: [...g.servers, serverId], exposes: { ...g.exposes, [serverId]: [] } } : g);
        });
        return added ? mapped : all;
      });
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    if (!next) return reply.status(404).send(notFound(id));
    if (added) audit(req, 'mcp-gateway:server-add', 'success', { id, serverId });
    return reply.send(await gatewayView(next, req));
  });

  fastify.delete<{ Params: { id: string; serverId: string } }>('/api/mcp-gateways/:id/servers/:serverId', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const { id, serverId } = req.params;
    let gwFound = false;
    let removed = false;
    await updateConfig('mcpGateways', (all) => all.map((g) => {
      if (g.id !== id) return g;
      gwFound = true;
      removed = g.servers.includes(serverId);
      const { [serverId]: _t, ...exposes } = g.exposes;
      // Secret scopes are left alone: they only narrow what the gateway offers.
      return removed ? { ...g, servers: g.servers.filter((x) => x !== serverId), exposes } : g;
    }));
    if (!gwFound) return reply.status(404).send(notFound(id));
    if (!removed) return reply.status(404).send(err('mcp_gateway_server_not_member', `Server "${serverId}" is not a member of gateway "${id}"`));
    audit(req, 'mcp-gateway:server-remove', 'success', { id, serverId });
    return reply.status(204).send();
  });

  // ── Secrets ────────────────────────────────────────────────────────────────
  fastify.post<{ Params: { id: string } }>('/api/mcp-gateways/:id/secrets', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply) || !tokenMayUse(req, reply)) return;
    const parsed = secretCreate.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid secret', parsed.error));
    const b = parsed.data;
    if (b.expiresAt && new Date(b.expiresAt).getTime() <= Date.now()) {
      return reply.status(400).send({ ...err('validation_failed', 'expiresAt must be in the future'), fields: [{ path: 'expiresAt', message: 'expiresAt must be in the future' }] });
    }
    const { raw, hash, snippet } = mintSecret(MCP_GATEWAY_SECRET_PREFIX);
    const secret: McpGatewaySecret = limitExpiry(req, {
      id: crypto.randomUUID(), name: b.name, secretHash: hash, snippet, createdAt: new Date().toISOString(),
      ...(b.expiresAt ? { expiresAt: b.expiresAt } : {}), ...(b.scope ? { scope: b.scope } : {}), ...(b.limits ? { limits: b.limits as Limit[] } : {}),
    });
    let status: 'ok' | 'missing' | 'full' = 'missing';
    await updateConfig('mcpGateways', (all) => all.map((g) => {
      if (g.id !== req.params.id) return g;
      if (g.secrets.length >= MAX_SECRETS) { status = 'full'; return g; }
      status = 'ok';
      return { ...g, secrets: [...g.secrets, secret] };
    }));
    if (status === 'missing') return reply.status(404).send(notFound(req.params.id));
    if (status === 'full') return reply.status(422).send(err('validation_failed', `A gateway holds at most ${MAX_SECRETS} secrets`));
    audit(req, 'mcp-gateway:secret-create', 'success', { id: req.params.id, secretId: secret.id, name: secret.name });
    const [view] = await secretViews([secret]);
    return reply.status(201).send({ secret: view, value: raw });
  });

  fastify.put<{ Params: { id: string; secretId: string } }>('/api/mcp-gateways/:id/secrets/:secretId', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply) || !tokenMayUse(req, reply)) return;
    const parsed = secretPatch.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid secret', parsed.error));
    const b = parsed.data;
    if (b.expiresAt && new Date(b.expiresAt).getTime() <= Date.now()) {
      return reply.status(400).send({ ...err('validation_failed', 'expiresAt must be in the future'), fields: [{ path: 'expiresAt', message: 'expiresAt must be in the future' }] });
    }
    let out: McpGatewaySecret | undefined;
    let gwFound = false;
    await updateConfig('mcpGateways', (all) => all.map((g) => {
      if (g.id !== req.params.id) return g;
      gwFound = true;
      return { ...g, secrets: g.secrets.map((s) => {
        if (s.id !== req.params.secretId) return s;
        const { expiresAt, scope, limits, ...rest } = b;
        const next: McpGatewaySecret = { ...s, ...(rest as Partial<McpGatewaySecret>) };
        if (expiresAt !== undefined) {
          const end = extendedExpiry(req, s.expiresAt, expiresAt ?? undefined);
          if (end) next.expiresAt = end; else delete next.expiresAt;
        }
        if (scope !== undefined) { if (scope) next.scope = scope; else delete next.scope; }
        if (limits !== undefined) { if (limits.length) next.limits = limits as Limit[]; else delete next.limits; }
        return (out = next);
      }) };
    }));
    if (!gwFound) return reply.status(404).send(notFound(req.params.id));
    if (!out) return reply.status(404).send(err('mcp_gateway_secret_not_found', `Secret "${req.params.secretId}" not found`));
    audit(req, 'mcp-gateway:secret-update', 'success', { id: req.params.id, secretId: out.id, name: out.name, fields: Object.keys(b) });
    const [view] = await secretViews([out]);
    return reply.send(view);
  });

  fastify.delete<{ Params: { id: string; secretId: string } }>('/api/mcp-gateways/:id/secrets/:secretId', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    let gwFound = false;
    let removed: McpGatewaySecret | undefined;
    await updateConfig('mcpGateways', (all) => all.map((g) => {
      if (g.id !== req.params.id) return g;
      gwFound = true;
      removed = g.secrets.find((s) => s.id === req.params.secretId);
      return { ...g, secrets: g.secrets.filter((s) => s.id !== req.params.secretId) };
    }));
    if (!gwFound) return reply.status(404).send(notFound(req.params.id));
    if (!removed) return reply.status(404).send(err('mcp_gateway_secret_not_found', `Secret "${req.params.secretId}" not found`));
    audit(req, 'mcp-gateway:secret-revoke', 'success', { id: req.params.id, secretId: removed.id, name: removed.name });
    return reply.status(204).send();
  });

  // ── Catalog of known MCP servers ───────────────────────────────────────────
  fastify.get('/api/mcp-catalog', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:read', reply)) return;
    return reply.send(mcpCatalog);
  });

  // Same `discoverTools` as the gateway, per entry. Entries that need a header cannot be probed here.
  fastify.post('/api/mcp-catalog/verify', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const only = typeof (req.body as { id?: unknown } | null)?.id === 'string' ? (req.body as { id: string }).id : undefined;
    const entries = only ? mcpCatalog.filter((e) => e.id === only) : mcpCatalog;
    if (only && !entries.length) return reply.status(404).send(err('mcp_catalog_entry_not_found', `Catalog entry "${only}" not found`));
    const results = [];
    for (const e of entries) {
      const at = new Date().toISOString();
      if (e.headers.some((h) => h.required)) { results.push({ id: e.id, ok: false, at, error: 'needs a header value: not probed' }); continue; }
      const probe: McpServerConfig = { id: e.id, label: e.name, transport: 'http', url: e.url, enabled: true, tools: {}, timeoutMs: 15_000, maxResponseBytes: 1_000_000, createdAt: at };
      try {
        // An OAuth server shows its tools only after someone signs in: check that sign-in can be discovered.
        if (e.auth === 'oauth') {
          const { authorizationServerMetadata: m } = await discoverOAuthServerInfo(e.url, { fetchFn: (u, i) => fetch(u, { ...i, signal: AbortSignal.timeout(15_000) }) });
          if (!m) throw new Error('no OAuth metadata');
          results.push({ id: e.id, ok: true, at, toolsSeen: [], missing: [] });
          continue;
        }
        const tools = (await discoverTools(probe)).map((t) => t.name);
        results.push({ id: e.id, ok: true, at, toolsSeen: tools, missing: e.tools && Object.keys(e.tools).filter((n) => !tools.includes(n)) });
      } catch (x) {
        results.push({ id: e.id, ok: false, at, error: x instanceof UpstreamError ? x.message : 'unreachable' });
      }
    }
    audit(req, 'mcp-catalog:verify', 'success', { entries: results.length, failed: results.filter((r) => !r.ok).length });
    return reply.send(results);
  });
};
