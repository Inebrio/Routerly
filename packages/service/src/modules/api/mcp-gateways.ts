import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { discoverOAuthServerInfo } from '@modelcontextprotocol/sdk/client/auth.js';
import { z } from 'zod';
import { MCP_GATEWAY_SECRET_PREFIX, mcpCatalog, type McpGatewayConfig, type McpGatewaySecret, type McpGatewayView, type McpGatewaySecretView, type Limit, type McpServerConfig } from '@routerly/shared';
import { readConfig, updateConfig } from '../config/loader.js';
import { requestGatewayUrl } from '../../lib/public-url.js';

type GatewayRequest = Pick<FastifyRequest, 'headers' | 'protocol'>;
import { mcpCallsLimits } from '../budget/limit-schema.js';
import { mintSecret } from '../tokens/tokens.js';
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

const notFound = (id: string) => err('mcp_gateway_not_found', `MCP gateway "${id}" not found`);
const OPEN_MSG = 'Open access lets anyone who reaches this endpoint call the exposed tools without credentials. Send confirmOpen: true to confirm.';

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
    const all = await readConfig('mcpServers');
    const bad = memberIssue(members, all) ?? exposureIssue(b.exposes ?? {}, all, members);
    if (bad) return reply.status(422).send({ ...err(bad.code, bad.message), fields: [{ path: bad.path, message: bad.message }] });
    const gw: McpGatewayConfig = { id: b.id, label: b.label, enabled: b.enabled ?? true, access, servers: members, exposes: b.exposes ?? {}, secrets: [], createdAt: new Date().toISOString() };
    let exists = false;
    await updateConfig('mcpGateways', (all) => { if (all.some((g) => g.id === gw.id)) { exists = true; return all; } return [...all, gw]; });
    if (exists) return reply.status(409).send(err('mcp_gateway_exists', `MCP gateway "${b.id}" already exists`));
    audit(req, 'mcp-gateway:create', 'success', { id: gw.id, access });
    if (access === 'open') audit(req, 'mcp-gateway:access', 'success', { id: gw.id, from: null, to: 'open', warning: 'anonymous access' });
    return reply.status(201).send(await gatewayView(gw, req));
  });

  fastify.put<{ Params: { id: string } }>('/api/mcp-gateways/:id', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid MCP gateway', parsed.error));
    const { confirmOpen, ...b } = parsed.data;
    const current = (await readConfig('mcpGateways')).find((g) => g.id === req.params.id);
    if (!current) return reply.status(404).send(notFound(req.params.id));
    if (b.access === 'open' && current.access !== 'open' && confirmOpen !== true) return reply.status(422).send(err('mcp_gateway_open_unconfirmed', OPEN_MSG));
    const members = b.servers ? [...new Set(b.servers)] : current.servers;
    if (b.exposes || b.servers) {
      const all = await readConfig('mcpServers');
      const bad = exposureIssue(b.exposes ?? {}, all, members) ?? memberIssue(members, all);
      if (bad) return reply.status(422).send({ ...err(bad.code, bad.message), fields: [{ path: bad.path, message: bad.message }] });
    }
    let next = current;
    await updateConfig('mcpGateways', (all) => all.map((g) => {
      if (g.id !== current.id) return g;
      const merged = { ...g, ...(b as Partial<McpGatewayConfig>), servers: members };
      // A server that stops being a member takes its tool choices with it.
      merged.exposes = Object.fromEntries(Object.entries(merged.exposes).filter(([id]) => members.includes(id)));
      return (next = merged);
    }));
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
    if (!(await readConfig('mcpServers')).some((s) => s.id === serverId)) return reply.status(404).send(err('mcp_server_not_found', `MCP server "${serverId}" not found`));
    let next: McpGatewayConfig | undefined;
    let added = false;
    await updateConfig('mcpGateways', (all) => all.map((g) => {
      if (g.id !== id) return g;
      added = !g.servers.includes(serverId);
      return (next = added ? { ...g, servers: [...g.servers, serverId], exposes: { ...g.exposes, [serverId]: [] } } : g);
    }));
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
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const parsed = secretCreate.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid secret', parsed.error));
    const b = parsed.data;
    if (b.expiresAt && new Date(b.expiresAt).getTime() <= Date.now()) {
      return reply.status(400).send({ ...err('validation_failed', 'expiresAt must be in the future'), fields: [{ path: 'expiresAt', message: 'expiresAt must be in the future' }] });
    }
    const { raw, hash, snippet } = mintSecret(MCP_GATEWAY_SECRET_PREFIX);
    const secret: McpGatewaySecret = {
      id: crypto.randomUUID(), name: b.name, secretHash: hash, snippet, createdAt: new Date().toISOString(),
      ...(b.expiresAt ? { expiresAt: b.expiresAt } : {}), ...(b.scope ? { scope: b.scope } : {}), ...(b.limits ? { limits: b.limits as Limit[] } : {}),
    };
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
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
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
        if (expiresAt !== undefined) { if (expiresAt) next.expiresAt = expiresAt; else delete next.expiresAt; }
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
