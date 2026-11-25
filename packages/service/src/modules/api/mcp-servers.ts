import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Limit, McpServerConfig, McpServerView, McpStdioCommand, McpStdioConfig, Permission, ApiErrorBody } from '@routerly/shared';
import { MCP_GATEWAY_DEFAULT_MAX_RESPONSE_BYTES, MCP_GATEWAY_DEFAULT_TIMEOUT_MS } from '@routerly/shared';
import { readConfig, updateConfig, writeConfig } from '../config/loader.js';
import { logAudit } from '../audit/logger.js';
import { limitSchema } from '../budget/limit-schema.js';
import { encryptCredential } from '../../lib/crypto-cred.js';
import { validationFailedBody } from './schemas.js';
import { getSecurityProfile } from '../routing/profiles/store.js';
import { discoverTools, UpstreamBlockedError, UpstreamError } from '../mcp/gateway/upstream.js';
import { allowedEnv, commandView, ENV_NAME, listStdioCommands, readStdioCommands, stdioSupported } from '../mcp/gateway/stdio-commands.js';

// Management API for upstream MCP servers (the gateway). Error contract: { error, message, fields? }.

export const err = (error: string, message: string): ApiErrorBody => ({ error, message });

export function audit(req: FastifyRequest, action: string, result: 'success' | 'forbidden', details?: Record<string, unknown>): void {
  void logAudit({
    userId: req.dashUser?.id ?? 'unknown', email: req.dashUser?.email ?? 'unknown',
    endpoint: `${req.method} ${req.url}`, action, result, ...(details ? { details } : {}),
  });
}

export function requirePerm(req: FastifyRequest, perm: Permission, reply: FastifyReply): boolean {
  if (req.dashUser?.permissions.includes(perm)) return true;
  reply.status(403).send(err('forbidden', `Required permission: ${perm}`));
  audit(req, perm, 'forbidden');
  return false;
}

/** Header and environment values never leave the service; the view carries names only. */
function toView(s: McpServerConfig, commands: McpStdioCommand[]): McpServerView {
  const { headers, stdio, ...rest } = s;
  const command = stdio && commands.find((c) => c.id === stdio.commandId);
  return {
    ...rest, transport: s.transport ?? 'http', headerNames: Object.keys(headers ?? {}),
    ...(stdio ? { stdio: { commandId: stdio.commandId, envNames: Object.keys(stdio.env ?? {}), commandMissing: !command, ...(command ? { command: commandView(command, s.id) } : {}) } } : {}),
  };
}
const view = async (s: McpServerConfig) => toView(s, s.stdio ? await readStdioCommands() : []);

const callsLimits = z.array(limitSchema).refine((l) => l.every((x) => x.metric === 'calls'), 'Only the "calls" metric applies to an MCP server');

const base = {
  label: z.string().trim().min(1).max(100),
  // Fixed at creation; absent = http.
  transport: z.enum(['http', 'stdio']),
  url: z.string().trim().url().max(2000).refine((u) => /^https?:\/\//i.test(u), 'Only http and https upstream URLs are allowed.'),
  // A local process: which allowed command, and its environment (null value = keep the stored one).
  stdio: z.object({
    commandId: z.string().min(1).max(60).optional(),
    env: z.record(z.string().regex(ENV_NAME, 'Invalid environment variable name'), z.string().max(4000).nullable()).optional(),
  }).strict(),
  enabled: z.boolean(),
  // A null value keeps the stored value of that header; names not listed are removed.
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,100}$/, 'Invalid header name'), z.string().max(4000).nullable()),
  tools: z.record(z.string().min(1).max(200), z.object({ enabled: z.boolean(), scope: z.enum(['read', 'write']), securityProfileId: z.string().min(1).max(100).nullable().optional() })),
  securityProfileId: z.string().min(1).max(100).nullable(),
  catalogId: z.string().regex(/^[a-z0-9-]{1,40}$/),
  limits: callsLimits,
  timeoutMs: z.number().int().min(1000).max(300_000),
  maxResponseBytes: z.number().int().min(1000).max(50_000_000),
};
const createSchema = z.object({ id: z.string().regex(/^[a-z0-9-]{1,40}$/, 'id must be lowercase letters, digits and dashes'), ...base }).partial({
  enabled: true, transport: true, url: true, stdio: true, headers: true, tools: true, limits: true, timeoutMs: true, maxResponseBytes: true, securityProfileId: true, catalogId: true,
});
const patchSchema = z.object(base).partial().refine((b) => Object.keys(b).length > 0, 'At least one field must be provided');

type HeaderIssue = { path: string; message: string };
function mergeHeaders(input: Record<string, string | null>, current: Record<string, string> = {}): { headers: Record<string, string> } | { issue: HeaderIssue } {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(input)) {
    if (value !== null) out[name] = encryptCredential(value);
    else if (current[name] !== undefined) out[name] = current[name];
    else return { issue: { path: `headers.${name}`, message: 'No stored value to keep for this header' } };
  }
  return { headers: out };
}

type Refusal = { status: 400 | 422; body: ApiErrorBody };
const refuse = (status: 400 | 422, error: string, message: string, path: string): Refusal =>
  ({ status, body: { ...err(error, message), fields: [{ path, message }] } });

/** Fields that belong to the other transport are a mistake, never silently ignored. */
function wrongTransport(transport: 'http' | 'stdio', b: { url?: unknown; headers?: unknown; stdio?: unknown }): Refusal | null {
  const path = transport === 'http' ? (b.stdio !== undefined ? 'stdio' : null) : b.url !== undefined ? 'url' : b.headers !== undefined && Object.keys(b.headers as object).length ? 'headers' : null;
  return path ? refuse(400, 'validation_failed', `"${path}" does not apply to a ${transport} server`, path) : null;
}

/** The command must be one of the machine's file, and the environment only the names it allows. */
async function resolveStdio(input: { commandId?: string | undefined; env?: Record<string, string | null> | undefined }, current?: McpStdioConfig): Promise<{ stdio: McpStdioConfig } | Refusal> {
  if (!stdioSupported()) return refuse(422, 'mcp_stdio_unsupported_platform', 'Local (stdio) MCP servers are not available on Windows.', 'transport');
  const commandId = input.commandId ?? current?.commandId;
  if (!commandId) return refuse(400, 'validation_failed', 'A local server needs a command', 'stdio.commandId');
  const command = (await readStdioCommands()).find((c) => c.id === commandId);
  if (!command) return refuse(422, 'mcp_stdio_command_not_allowed', `Command "${commandId}" is not in the list of allowed commands`, 'stdio.commandId');
  const wanted = input.env ?? Object.fromEntries(Object.keys(current?.env ?? {}).map((n) => [n, null]));
  const allowed = allowedEnv(command);
  const refused = Object.keys(wanted).find((n) => !allowed.includes(n));
  if (refused) return refuse(422, 'mcp_stdio_env_not_allowed', `Environment variable ${refused} is not allowed for command "${commandId}"`, `stdio.env.${refused}`);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(wanted)) {
    if (value !== null) env[name] = encryptCredential(value);
    else if (current?.env?.[name] !== undefined) env[name] = current.env[name]!;
    else return refuse(400, 'validation_failed', 'No stored value to keep for this variable', `stdio.env.${name}`);
  }
  return { stdio: { commandId, ...(Object.keys(env).length ? { env } : {}) } };
}

/** What audit keeps of how a server is reached: never a header or environment value. */
const target = (s: McpServerConfig) => (s.stdio
  ? { transport: 'stdio', commandId: s.stdio.commandId, env: Object.keys(s.stdio.env ?? {}) }
  : { transport: 'http', url: s.url });

function upstreamFailure(reply: FastifyReply, e: unknown) {
  if (e instanceof UpstreamBlockedError) return reply.status(e.code === 'mcp_stdio_busy' ? 503 : 422).send(err(e.code, e.message));
  const message = e instanceof UpstreamError ? `${e.message}${e.stderr ? `\nstderr: ${e.stderr}` : ''}` : 'Upstream call failed.';
  return reply.status(502).send(err('mcp_server_unreachable', message));
}

/** A security profile bound to a server or a tool must exist (422 with the field otherwise). */
async function missingProfile(ids: Array<string | null | undefined>, paths: string[]): Promise<HeaderIssue | null> {
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (id && !(await getSecurityProfile(id))) return { path: paths[i]!, message: `Security profile "${id}" not found` };
  }
  return null;
}

/** Audit detail of the tool switches that changed (names and scopes only). */
function toolChanges(before: McpServerConfig['tools'], after: McpServerConfig['tools']): Array<Record<string, unknown>> {
  return Object.keys({ ...before, ...after }).flatMap((name) => {
    const a = before[name], b = after[name];
    return JSON.stringify(a) === JSON.stringify(b) ? [] : [{ tool: name, from: a ? (a.enabled ? a.scope : 'off') : 'new', to: b ? (b.enabled ? b.scope : 'off') : 'removed', ...(b?.securityProfileId !== a?.securityProfileId ? { securityProfileId: b?.securityProfileId ?? null } : {}) }];
  });
}

export const mcpServersRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/mcp-servers', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:read', reply)) return;
    const commands = await readStdioCommands();
    return reply.send((await readConfig('mcpServers')).map((s) => toView(s, commands)));
  });

  fastify.get<{ Params: { id: string } }>('/api/mcp-servers/:id', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:read', reply)) return;
    const found = (await readConfig('mcpServers')).find((s) => s.id === req.params.id);
    if (!found) return reply.status(404).send(err('mcp_server_not_found', `MCP server "${req.params.id}" not found`));
    return reply.send(await view(found));
  });

  // Read only, on purpose: commands are added by editing the file on the machine.
  fastify.get('/api/mcp-stdio-commands', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:read', reply)) return;
    return reply.send(await listStdioCommands());
  });

  fastify.post('/api/mcp-servers', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid MCP server', parsed.error));
    const b = parsed.data;
    const bad = await missingProfile([b.securityProfileId, ...Object.values(b.tools ?? {}).map((t) => t.securityProfileId)], ['securityProfileId', ...Object.keys(b.tools ?? {}).map((n) => `tools.${n}.securityProfileId`)]);
    if (bad) return reply.status(422).send({ ...err('validation_failed', bad.message), fields: [bad] });
    const servers = await readConfig('mcpServers');
    if (servers.some((s) => s.id === b.id)) return reply.status(409).send(err('mcp_server_exists', `MCP server "${b.id}" already exists`));
    const transport = b.transport ?? 'http';
    const wrong = wrongTransport(transport, b);
    if (wrong) return reply.status(wrong.status).send(wrong.body);
    if (transport === 'http' && !b.url) return reply.status(400).send(refuse(400, 'validation_failed', 'An HTTP server needs a URL', 'url').body);
    const local = transport === 'stdio' ? await resolveStdio(b.stdio ?? {}) : undefined;
    if (local && 'status' in local) return reply.status(local.status).send(local.body);
    const merged0 = mergeHeaders(b.headers ?? {});
    if ('issue' in merged0) return reply.status(400).send({ ...err('validation_failed', merged0.issue.message), fields: [merged0.issue] });
    const server: McpServerConfig = {
      id: b.id, label: b.label, transport, enabled: b.enabled ?? true,
      ...(local ? { stdio: local.stdio } : { url: b.url!, headers: merged0.headers }),
      tools: b.tools ?? {}, ...(b.limits ? { limits: b.limits as Limit[] } : {}),
      timeoutMs: b.timeoutMs ?? MCP_GATEWAY_DEFAULT_TIMEOUT_MS,
      maxResponseBytes: b.maxResponseBytes ?? MCP_GATEWAY_DEFAULT_MAX_RESPONSE_BYTES,
      securityProfileId: b.securityProfileId ?? null, ...(b.catalogId ? { catalogId: b.catalogId } : {}), createdAt: new Date().toISOString(),
    };
    await writeConfig('mcpServers', [...servers, server]);
    audit(req, 'mcp-server:create', 'success', { id: server.id, ...target(server) });
    return reply.status(201).send(await view(server));
  });

  fastify.put<{ Params: { id: string } }>('/api/mcp-servers/:id', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid MCP server', parsed.error));
    const servers = await readConfig('mcpServers');
    const current = servers.find((s) => s.id === req.params.id);
    if (!current) return reply.status(404).send(err('mcp_server_not_found', `MCP server "${req.params.id}" not found`));
    const transport = current.transport ?? 'http';
    if (parsed.data.transport && parsed.data.transport !== transport) return reply.status(422).send(refuse(422, 'validation_failed', 'The transport is fixed at creation', 'transport').body);
    const wrong = wrongTransport(transport, parsed.data);
    if (wrong) return reply.status(wrong.status).send(wrong.body);
    const { headers: inHeaders, stdio: inStdio, ...rest } = parsed.data;
    const next: McpServerConfig = { ...current, ...(rest as Partial<McpServerConfig>) };
    if (inStdio) {
      const local = await resolveStdio(inStdio, current.stdio);
      if ('status' in local) return reply.status(local.status).send(local.body);
      next.stdio = local.stdio;
    }
    if (inHeaders) {
      const merged = mergeHeaders(inHeaders, current.headers);
      if ('issue' in merged) return reply.status(400).send({ ...err('validation_failed', merged.issue.message), fields: [merged.issue] });
      next.headers = merged.headers;
    }
    const bad = await missingProfile([next.securityProfileId, ...Object.values(next.tools).map((t) => t.securityProfileId)], ['securityProfileId', ...Object.keys(next.tools).map((n) => `tools.${n}.securityProfileId`)]);
    if (bad) return reply.status(422).send({ ...err('validation_failed', bad.message), fields: [bad] });
    await writeConfig('mcpServers', servers.map((s) => (s.id === next.id ? next : s)));
    audit(req, 'mcp-server:update', 'success', { id: next.id, fields: Object.keys(parsed.data), ...(parsed.data.url || inStdio ? target(next) : {}) });
    const changes = toolChanges(current.tools, next.tools);
    if (changes.length) audit(req, 'mcp-server:tool', 'success', { id: next.id, changes });
    return reply.send(await view(next));
  });

  fastify.delete<{ Params: { id: string } }>('/api/mcp-servers/:id', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const servers = await readConfig('mcpServers');
    if (!servers.some((s) => s.id === req.params.id)) return reply.status(404).send(err('mcp_server_not_found', `MCP server "${req.params.id}" not found`));
    await writeConfig('mcpServers', servers.filter((s) => s.id !== req.params.id));
    // A removed server leaves every gateway that exposed it (and the scope of their secrets).
    await updateConfig('mcpGateways', (all) => all.map((g) => {
      const { [req.params.id]: _gone, ...exposes } = g.exposes;
      return { ...g, exposes, secrets: g.secrets.map((x) => { if (!x.scope) return x; const { [req.params.id]: _s, ...scope } = x.scope; return { ...x, scope }; }) };
    }));
    audit(req, 'mcp-server:delete', 'success', { id: req.params.id });
    return reply.status(204).send();
  });

  // Asks the upstream for its tools and stores them (names, descriptions, input schemas). Discovered tools stay OFF until enabled.
  fastify.post<{ Params: { id: string } }>('/api/mcp-servers/:id/discover', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const servers = await readConfig('mcpServers');
    const current = servers.find((s) => s.id === req.params.id);
    if (!current) return reply.status(404).send(err('mcp_server_not_found', `MCP server "${req.params.id}" not found`));
    try {
      const tools = await discoverTools(current);
      const next: McpServerConfig = { ...current, discovered: { at: new Date().toISOString(), tools } };
      await writeConfig('mcpServers', (await readConfig('mcpServers')).map((s) => (s.id === next.id ? { ...s, discovered: next.discovered! } : s)));
      audit(req, 'mcp-server:discover', 'success', { id: next.id, tools: tools.length });
      return reply.send(await view(next));
    } catch (e) {
      return upstreamFailure(reply, e);
    }
  });

  // Connection test: lists the tools through the same code a real call uses, and stores nothing.
  fastify.post<{ Params: { id: string } }>('/api/mcp-servers/:id/test', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const current = (await readConfig('mcpServers')).find((s) => s.id === req.params.id);
    if (!current) return reply.status(404).send(err('mcp_server_not_found', `MCP server "${req.params.id}" not found`));
    try {
      const tools = await discoverTools(current);
      audit(req, 'mcp-server:test', 'success', { id: current.id, tools: tools.length });
      return reply.send({ ok: true, tools: tools.map((t) => t.name) });
    } catch (e) {
      return upstreamFailure(reply, e);
    }
  });
};
