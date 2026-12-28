import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { McpOAuthConfig, McpOAuthState, McpServerConfig, McpServerView, McpStdioConfig, Permission, ApiErrorBody } from '@routerly/shared';
import { MCP_GATEWAY_DEFAULT_MAX_RESPONSE_BYTES, MCP_GATEWAY_DEFAULT_TIMEOUT_MS } from '@routerly/shared';
import { ConfigUpdateAbort, readConfig, updateConfig } from '../config/loader.js';
import { logAudit } from '../audit/logger.js';
import { encryptCredential } from '../../lib/crypto-cred.js';
import { validationFailedBody } from './schemas.js';
import { discoverTools, UpstreamBlockedError, UpstreamError } from '../mcp/gateway/upstream.js';
import { authorizationTarget, disconnectOAuth, finishOAuth, keepsAuthorization, oauthCallbackUri, OAuthError, OAuthRequiredError, oauthStatus, removeAuthorization, revokeAuthorization, startOAuth, takePending } from '../mcp/gateway/oauth.js';
import { getEffectiveRoles, resolvePermissions } from '../auth/roles.js';
import { localhostWarning } from '../../lib/public-url.js';
import { forbidden } from '../../lib/api-error.js';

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
  forbidden(reply, perm);
  audit(req, perm, 'forbidden');
  return false;
}

/** Header values never leave the service; the view carries names only. */
export function toView(s: McpServerConfig, states: Record<string, McpOAuthState>): McpServerView {
  const { headers, stdio, auth, ...rest } = s;
  const view: McpServerView = {
    ...rest, transport: s.transport ?? 'http', headerNames: Object.keys(headers ?? {}),
    ...(stdio ? { stdio: { command: stdio.command, args: stdio.args, envNames: Object.keys(stdio.env ?? {}) } } : {}),
  };
  if (!auth) return view;
  const { clientSecret, ...open } = auth;
  return { ...view, auth: { ...open, hasClientSecret: !!clientSecret }, oauth: oauthStatus(states[s.id]) };
}
const viewOf = async (s: McpServerConfig) => toView(s, await readConfig('mcpOauth'));


const authSchema = z.object({
  type: z.literal('oauth'),
  clientId: z.string().trim().max(500).optional(),
  // null keeps the stored secret; omitted or '' removes it.
  clientSecret: z.string().max(2000).nullable().optional(),
  scope: z.string().trim().max(1000).optional(),
});
function mergeAuth(input: z.infer<typeof authSchema>, current?: McpOAuthConfig): McpOAuthConfig {
  const secret = input.clientSecret === null ? current?.clientSecret : input.clientSecret ? encryptCredential(input.clientSecret) : undefined;
  return {
    type: 'oauth', ...(input.clientId ? { clientId: input.clientId } : {}),
    ...(input.clientId && secret ? { clientSecret: secret } : {}), ...(input.scope ? { scope: input.scope } : {}),
  };
}
/** With OAuth on, Routerly writes `Authorization` itself. */
function authHeaderIssue(s: McpServerConfig): HeaderIssue | undefined {
  const name = s.auth && Object.keys(s.headers ?? {}).find((n) => n.toLowerCase() === 'authorization');
  return name ? { path: `headers.${name}`, message: 'With OAuth on, Routerly sets the Authorization header: remove it' } : undefined;
}
const invalid = (issue: HeaderIssue) => ({ ...err('validation_failed', issue.message), fields: [issue] });

const base = {
  label: z.string().trim().min(1).max(100),
  // Fixed at creation; absent = http.
  transport: z.enum(['http', 'stdio']),
  url: z.string().trim().url().max(2000).refine((u) => /^https?:\/\//i.test(u), 'Only http and https upstream URLs are allowed.'),
  // A local process, as any MCP client writes it. In `env` a null value keeps the stored one.
  stdio: z.object({
    command: z.string().trim().min(1).max(1000).optional(),
    args: z.array(z.string().max(4000)).max(200).optional(),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/, 'Invalid environment variable name'), z.string().max(4000).nullable()).optional(),
  }).strict(),
  enabled: z.boolean(),
  // A null value keeps the stored value of that header; names not listed are removed.
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,100}$/, 'Invalid header name'), z.string().max(4000).nullable()),
  tools: z.record(z.string().min(1).max(200), z.object({ enabled: z.boolean(), scope: z.enum(['read', 'write']) })),
  catalogId: z.string().regex(/^[a-z0-9-]{1,40}$/),
  timeoutMs: z.number().int().min(1000).max(300_000),
  maxResponseBytes: z.number().int().min(1000).max(50_000_000),
  // null turns OAuth off.
  auth: authSchema.nullable(),
};
const createSchema = z.object({ id: z.string().regex(/^[a-z0-9-]{1,40}$/, 'id must be lowercase letters, digits and dashes'), ...base }).partial({
  enabled: true, transport: true, url: true, stdio: true, headers: true, tools: true, timeoutMs: true, maxResponseBytes: true, catalogId: true, auth: true,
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
function wrongTransport(transport: 'http' | 'stdio', b: { url?: unknown; headers?: unknown; stdio?: unknown; auth?: unknown }): Refusal | null {
  const path = transport === 'http' ? (b.stdio !== undefined ? 'stdio' : null) : b.url !== undefined ? 'url' : b.auth ? 'auth' : b.headers !== undefined && Object.keys(b.headers as object).length ? 'headers' : null;
  return path ? refuse(400, 'validation_failed', `"${path}" does not apply to a ${transport} server`, path) : null;
}

type StdioInput = { command?: string | undefined; args?: string[] | undefined; env?: Record<string, string | null> | undefined };
/** What is not sent keeps its stored value; environment values are stored encrypted. */
function resolveStdio(input: StdioInput, current?: McpStdioConfig): { stdio: McpStdioConfig } | Refusal {
  if (process.platform === 'win32') return refuse(422, 'mcp_stdio_unsupported_platform', 'Local (stdio) MCP servers are not available on Windows.', 'transport');
  const command = input.command ?? current?.command;
  if (!command) return refuse(400, 'validation_failed', 'A local server needs a command', 'stdio.command');
  const wanted = input.env ?? Object.fromEntries(Object.keys(current?.env ?? {}).map((n) => [n, null]));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(wanted)) {
    if (value !== null) env[name] = encryptCredential(value);
    else if (current?.env?.[name] !== undefined) env[name] = current.env[name]!;
    else return refuse(400, 'validation_failed', 'No stored value to keep for this variable', `stdio.env.${name}`);
  }
  return { stdio: { command, args: input.args ?? current?.args ?? [], ...(Object.keys(env).length ? { env } : {}) } };
}

/** What audit keeps of how a server is reached: never arguments, header or environment values. */
const target = (s: McpServerConfig) => (s.stdio
  ? { transport: 'stdio', command: s.stdio.command, env: Object.keys(s.stdio.env ?? {}) }
  : { transport: 'http', url: s.url });

function upstreamFailure(reply: FastifyReply, e: unknown) {
  if (e instanceof UpstreamBlockedError) return reply.status(422).send(err(e.code, e.message));
  if (e instanceof OAuthRequiredError) return reply.status(422).send(err('mcp_server_oauth_required', e.message));
  const message = e instanceof UpstreamError ? `${e.message}${e.stderr ? `\nstderr: ${e.stderr}` : ''}` : 'Upstream call failed.';
  return reply.status(502).send(err('mcp_server_unreachable', message));
}

const notFound = (id: string) => err('mcp_server_not_found', `MCP server "${id}" not found`);
const abort = (status: number, body: ApiErrorBody): never => { throw new ConfigUpdateAbort(status, body); };

/** A refusal raised inside a locked update becomes the reply; anything else stays an error. */
function refused(reply: FastifyReply, e: unknown) {
  if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
  throw e;
}

/** Audit detail of the tool switches that changed (names and scopes only). */
function toolChanges(before: McpServerConfig['tools'], after: McpServerConfig['tools']): Array<Record<string, unknown>> {
  return Object.keys({ ...before, ...after }).flatMap((name) => {
    const a = before[name], b = after[name];
    return JSON.stringify(a) === JSON.stringify(b) ? [] : [{ tool: name, from: a ? (a.enabled ? a.scope : 'off') : 'new', to: b ? (b.enabled ? b.scope : 'off') : 'removed' }];
  });
}

export const mcpServersRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/mcp-servers', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:read', reply)) return;
    const states = await readConfig('mcpOauth');
    return reply.send((await readConfig('mcpServers')).map((s) => toView(s, states)));
  });

  fastify.get<{ Params: { id: string } }>('/api/mcp-servers/:id', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:read', reply)) return;
    const found = (await readConfig('mcpServers')).find((s) => s.id === req.params.id);
    if (!found) return reply.status(404).send(err('mcp_server_not_found', `MCP server "${req.params.id}" not found`));
    return reply.send(await viewOf(found));
  });

  fastify.post('/api/mcp-servers', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid MCP server', parsed.error));
    const b = parsed.data;
    let server!: McpServerConfig;
    try {
      await updateConfig('mcpServers', (servers) => {
        if (servers.some((s) => s.id === b.id)) throw new ConfigUpdateAbort(409, err('mcp_server_exists', `MCP server "${b.id}" already exists`));
        const transport = b.transport ?? 'http';
        const wrong = wrongTransport(transport, b);
        if (wrong) throw new ConfigUpdateAbort(wrong.status, wrong.body);
        if (transport === 'http' && !b.url) throw new ConfigUpdateAbort(400, refuse(400, 'validation_failed', 'An HTTP server needs a URL', 'url').body);
        const local = transport === 'stdio' ? resolveStdio(b.stdio ?? {}) : undefined;
        if (local && 'status' in local) throw new ConfigUpdateAbort(local.status, local.body);
        const merged = mergeHeaders(b.headers ?? {});
        if ('issue' in merged) throw new ConfigUpdateAbort(400, invalid(merged.issue));
        server = {
          id: b.id, label: b.label, transport, enabled: b.enabled ?? true,
          ...(local ? { stdio: local.stdio } : { url: b.url!, headers: merged.headers }),
          tools: b.tools ?? {},
          timeoutMs: b.timeoutMs ?? MCP_GATEWAY_DEFAULT_TIMEOUT_MS,
          maxResponseBytes: b.maxResponseBytes ?? MCP_GATEWAY_DEFAULT_MAX_RESPONSE_BYTES,
          ...(b.auth ? { auth: mergeAuth(b.auth) } : {}),
          ...(b.catalogId ? { catalogId: b.catalogId } : {}), createdAt: new Date().toISOString(),
        };
        const clash = authHeaderIssue(server);
        if (clash) throw new ConfigUpdateAbort(400, invalid(clash));
        return [...servers, server];
      });
    } catch (e) {
      return refused(reply, e);
    }
    audit(req, 'mcp-server:create', 'success', { id: server.id, ...target(server) });
    return reply.status(201).send(await viewOf(server));
  });

  fastify.put<{ Params: { id: string } }>('/api/mcp-servers/:id', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid MCP server', parsed.error));
    const { headers: inHeaders, stdio: inStdio, auth: inAuth, ...rest } = parsed.data;
    let current!: McpServerConfig;
    let next!: McpServerConfig;
    let oldAuthorization: McpOAuthState | undefined;
    try {
      await updateConfig('mcpServers', async (servers) => {
        const found = servers.find((s) => s.id === req.params.id);
        if (!found) throw new ConfigUpdateAbort(404, notFound(req.params.id));
        current = found;
        const transport = current.transport ?? 'http';
        if (parsed.data.transport && parsed.data.transport !== transport) throw new ConfigUpdateAbort(422, refuse(422, 'validation_failed', 'The transport is fixed at creation', 'transport').body);
        const wrong = wrongTransport(transport, parsed.data);
        if (wrong) throw new ConfigUpdateAbort(wrong.status, wrong.body);
        next = { ...current, ...(rest as Partial<McpServerConfig>) };
        if (inStdio) {
          const local = resolveStdio(inStdio, current.stdio);
          if ('status' in local) throw new ConfigUpdateAbort(local.status, local.body);
          next.stdio = local.stdio;
        }
        if (inHeaders) {
          const merged = mergeHeaders(inHeaders, current.headers);
          if ('issue' in merged) throw new ConfigUpdateAbort(400, invalid(merged.issue));
          next.headers = merged.headers;
        }
        if (inAuth) next.auth = mergeAuth(inAuth, current.auth);
        else if (inAuth === null) delete next.auth;
        const clash = authHeaderIssue(next);
        if (clash) throw new ConfigUpdateAbort(400, invalid(clash));
        // The authorization belongs to this address and this client: it is forgotten BEFORE a new one is
        // published, so the token never reaches the new address. The revocation waits for the lock to be gone.
        if (current.auth && !keepsAuthorization(authorizationTarget(current), next)) oldAuthorization = await removeAuthorization(current.id);
        return servers.map((s) => (s.id === next.id ? next : s));
      });
    } catch (e) {
      return refused(reply, e);
    }
    if (oldAuthorization) await revokeAuthorization(current, oldAuthorization);
    audit(req, 'mcp-server:update', 'success', { id: next.id, fields: Object.keys(parsed.data), ...(parsed.data.url || inStdio ? target(next) : {}) });
    const changes = toolChanges(current.tools, next.tools);
    if (changes.length) audit(req, 'mcp-server:tool', 'success', { id: next.id, changes });
    return reply.send(await viewOf(next));
  });

  fastify.delete<{ Params: { id: string } }>('/api/mcp-servers/:id', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    let gone!: McpServerConfig;
    let oldAuthorization: McpOAuthState | undefined;
    try {
      await updateConfig('mcpServers', async (servers) => {
        const found = servers.find((s) => s.id === req.params.id);
        if (!found) throw new ConfigUpdateAbort(404, notFound(req.params.id));
        gone = found;
        oldAuthorization = await removeAuthorization(gone.id);
        return servers.filter((s) => s.id !== req.params.id);
      });
    } catch (e) {
      return refused(reply, e);
    }
    // A removed server leaves every gateway that exposed it (and the scope of their secrets).
    await updateConfig('mcpGateways', (all) => all.map((g) => {
      const { [req.params.id]: _gone, ...exposes } = g.exposes;
      return { ...g, servers: g.servers.filter((x) => x !== req.params.id), exposes, secrets: g.secrets.map((x) => { if (!x.scope) return x; const { [req.params.id]: _s, ...scope } = x.scope; return { ...x, scope }; }) };
    }));
    if (oldAuthorization) await revokeAuthorization(gone, oldAuthorization);
    audit(req, 'mcp-server:delete', 'success', { id: req.params.id });
    return reply.status(204).send();
  });

  // Asks the upstream for its tools and stores them (names, descriptions, input schemas). Discovered tools stay OFF until enabled.
  fastify.post<{ Params: { id: string } }>('/api/mcp-servers/:id/discover', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const current = (await readConfig('mcpServers')).find((s) => s.id === req.params.id);
    if (!current) return reply.status(404).send(notFound(req.params.id));
    // The upstream is asked outside the lock; only what it answered is saved, on the server as it is by then.
    let tools: Awaited<ReturnType<typeof discoverTools>>;
    try {
      tools = await discoverTools(current);
    } catch (e) {
      return upstreamFailure(reply, e);
    }
    let next!: McpServerConfig;
    try {
      await updateConfig('mcpServers', (servers) => servers.some((s) => s.id === current.id)
        ? servers.map((s) => (s.id === current.id ? (next = { ...s, discovered: { at: new Date().toISOString(), tools } }) : s))
        : abort(404, notFound(current.id)));
    } catch (e) {
      return refused(reply, e);
    }
    audit(req, 'mcp-server:discover', 'success', { id: next.id, tools: tools.length });
    return reply.send(await viewOf(next));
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

  // ── OAuth sign-in ─────────────────────────────────────────────────────────
  fastify.post<{ Params: { id: string } }>('/api/mcp-servers/:id/oauth/start', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const current = (await readConfig('mcpServers')).find((s) => s.id === req.params.id);
    if (!current) return reply.status(404).send(err('mcp_server_not_found', `MCP server "${req.params.id}" not found`));
    if (!current.auth) return reply.status(422).send(err('mcp_server_oauth_not_configured', `OAuth is off for "${current.id}"`));
    try {
      const started = await startOAuth(current, { id: req.dashUser!.id, email: req.dashUser!.email });
      audit(req, 'mcp-server:oauth-start', 'success', { id: current.id });
      return reply.send({ ...started, publicUrlWarning: localhostWarning(started.redirectUri, req.ip) });
    } catch (e) {
      if (!(e instanceof OAuthError)) throw e;
      if (e.code === 'mcp_server_oauth_client_required') {
        return reply.status(422).send({ ...err(e.code, e.message), fields: [{ path: 'auth.clientId', message: e.message }] });
      }
      return reply.status(502).send(err(e.code, e.message));
    }
  });

  // What the sign-in page needs before anyone clicks: the redirect URI to register by hand.
  fastify.get('/api/mcp-servers/oauth/redirect-uri', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:read', reply)) return;
    const redirectUri = await oauthCallbackUri();
    return reply.send({ redirectUri, publicUrlWarning: localhostWarning(redirectUri, req.ip) });
  });

  // Public (the browser comes back from the authorization server): the single-use `state` says who and what.
  // The redirect only ever targets this dashboard.
  fastify.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/api/mcp-servers/oauth/callback', async (req, reply) => {
    const p = takePending(req.query.state);
    if (!p) return reply.redirect('/dashboard/mcp/servers?oauth_error=state_invalid');
    let page = `/dashboard/mcp/servers/${encodeURIComponent(p.serverId)}`;
    const done = (result: 'success' | 'error', outcome: string) => {
      void logAudit({ userId: p.user.id, email: p.user.email, endpoint: 'GET /api/mcp-servers/oauth/callback', action: 'mcp-server:oauth-connect', result, details: { id: p.serverId, outcome } });
      return reply.redirect(result === 'success' ? `${page}?oauth=connected` : `${page}?oauth_error=${outcome}`);
    };
    if (req.query.error || !req.query.code) return done('error', req.query.error === 'access_denied' ? 'access_denied' : 'exchange_failed');
    const user = (await readConfig('users')).find((u) => u.id === p.user.id);
    if (!user || user.suspendedAt || !resolvePermissions(user.roleId, getEffectiveRoles(await readConfig('roles'))).includes('mcpgw:manage')) {
      return done('error', 'forbidden');
    }
    const current = (await readConfig('mcpServers')).find((s) => s.id === p.serverId);
    // A deleted server has no page to come back to: the list shows the notice instead.
    if (!current) page = '/dashboard/mcp/servers';
    if (!current?.auth || p.cancelled) return done('error', 'server_not_found');
    let outcome: Awaited<ReturnType<typeof finishOAuth>>;
    try {
      outcome = await finishOAuth(current, p, req.query.code);
    } catch (e) {
      req.log.warn({ server: p.serverId, err: (e as Error).message.slice(0, 200) }, 'mcp oauth code exchange failed');
      return done('error', 'exchange_failed');
    }
    // Changed, disconnected or deleted while the code was being exchanged: nothing was saved.
    if (outcome === 'deleted') page = '/dashboard/mcp/servers';
    return outcome === 'saved' ? done('success', 'connected') : done('error', 'server_not_found');
  });

  fastify.delete<{ Params: { id: string } }>('/api/mcp-servers/:id/oauth', async (req, reply) => {
    if (!requirePerm(req, 'mcpgw:manage', reply)) return;
    const current = (await readConfig('mcpServers')).find((s) => s.id === req.params.id);
    if (!current) return reply.status(404).send(err('mcp_server_not_found', `MCP server "${req.params.id}" not found`));
    const done = await disconnectOAuth(current);
    audit(req, 'mcp-server:oauth-disconnect', 'success', { id: current.id, ...done });
    return reply.send(done);
  });
};
