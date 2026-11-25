import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { Limit, McpGatewayConfig, McpGatewaySecret, McpServerConfig, UsageRecord, UserConfig, Permission, ActivityRecord } from '@routerly/shared'
import { MCP_GATEWAY_TOOL_SEPARATOR as SEP } from '@routerly/shared'
import { readConfig } from '../../config/loader.js'
import { snapshotLimits } from '../../budget/budget.js'
import { appendActivity, readActivity } from '../../usage/activity.js'
import { logAudit } from '../../audit/logger.js'
import { callUpstreamTool, UpstreamError } from './upstream.js'
import { guardArguments, guardResult, loadProfile, profileIdFor, PROFILE_MISSING, type SecurityOutcome, type SecurityState } from './security.js'

const validator = new AjvJsonSchemaValidator()
/** Fixed values, shown read-only in the dashboard and documented (docs/guides/mcp-gateway.md). */
export const MAX_ARGS_BYTES = 100_000
export const MAX_INFLIGHT_PER_SERVER = 10
const inflight = new Map<string, number>()

const fail = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true })

/** Who is calling a gateway. A secret and an anonymous caller have no user. */
export type GatewayCaller =
  | { kind: 'secret'; secret: McpGatewaySecret }
  | { kind: 'user'; user: UserConfig; tokenId: string; permissions: Permission[] }
  | { kind: 'anonymous' }

const toolsOf = (s: McpServerConfig) => s.discovered?.tools ?? []

/** One tool as offered by a gateway: exposed ∩ switched on at the server ∩ discovered ∩ in the caller's scope. */
function offered(gw: McpGatewayConfig, servers: McpServerConfig[], caller: GatewayCaller) {
  const scope = caller.kind === 'secret' ? caller.secret.scope : undefined
  return servers.filter((s) => s.enabled && gw.exposes[s.id]).flatMap((s) =>
    toolsOf(s)
      .filter((t) => s.tools[t.name]?.enabled && gw.exposes[s.id]!.includes(t.name) && (!scope || scope[s.id]?.includes(t.name)))
      .map((t) => ({ server: s, tool: t })))
}

export async function listGatewayTools(gw: McpGatewayConfig, caller: GatewayCaller) {
  if (caller.kind === 'user' && !caller.permissions.includes('mcpgw:use')) return []
  return offered(gw, await readConfig('mcpServers'), caller).map(({ server: s, tool: t }) => ({
    name: `${s.id}${SEP}${t.name}`,
    description: `[${s.label}] ${t.description ?? ''}`.trim(),
    inputSchema: t.inputSchema as { type: 'object' },
  }))
}

/**
 * Runs a `<server>__<tool>` call through a gateway. Every call, allowed or not, ends in one
 * activity record (outcome, duration, gateway, caller); arguments, results, headers and secret
 * values are never recorded.
 */
export async function callGatewayTool(gw: McpGatewayConfig, caller: GatewayCaller, name: string, rawArgs: unknown): Promise<CallToolResult> {
  const startedAt = Date.now()
  let security: SecurityOutcome | undefined
  const i = name.indexOf(SEP)
  const serverId = i > 0 ? name.slice(0, i) : undefined
  const tool = i > 0 ? name.slice(i + SEP.length) : name
  const who = caller.kind === 'secret' ? { secretId: caller.secret.id, secretName: caller.secret.name }
    : caller.kind === 'user' ? { userId: caller.user.id, tokenId: caller.tokenId } : { anonymous: true as const }
  const record = (outcome: 'success' | 'error' | 'blocked', errorMessage?: string) =>
    void appendActivity({
      kind: 'mcp', outcome, durationMs: Date.now() - startedAt, name, gatewayId: gw.id, ...(serverId ? { serverId } : {}), ...who,
      ...(security ? { security: { profileId: security.profileId, request: security.request, response: security.response } } : {}),
      ...(errorMessage ? { errorMessage: errorMessage.slice(0, 200) } : {}),
    } as Omit<ActivityRecord, 'id' | 'timestamp'>).catch(() => {})
  const blocked = (msg: string) => { record('blocked', msg); return fail(msg) }

  if (caller.kind === 'user' && !caller.permissions.includes('mcpgw:use')) return blocked('Permission denied: mcpgw:use is required to call this tool.')
  const servers = await readConfig('mcpServers')
  const hit = offered(gw, servers, caller).find(({ server: s, tool: t }) => s.id === serverId && t.name === tool)
  if (!hit) return blocked(`Tool ${name} is not offered by this gateway.`)
  const { server, tool: known } = hit
  const cfg = server.tools[tool]!

  const args = (rawArgs ?? {}) as Record<string, unknown>
  if (Buffer.byteLength(JSON.stringify(args)) > MAX_ARGS_BYTES) return blocked('Arguments are too large.')
  const check = validator.getValidator(known.inputSchema as Record<string, unknown>)(args)
  if (!check.valid) return blocked(`Invalid arguments: ${check.errorMessage ?? 'schema mismatch'}`)

  const exceeded = await violatedLimit(server, caller.kind === 'secret' ? caller.secret : undefined)
  if (exceeded) return blocked(`budget_exceeded: ${exceeded}`)

  // Security profile of the tool (else of the server) on the arguments, then on the result.
  const profileId = profileIdFor(server, tool)
  const profile = profileId ? await loadProfile(profileId) : null
  if (profileId && !profile) { security = { profileId, request: 'blocked', response: 'none' }; return blocked(PROFILE_MISSING) }
  let sendArgs = args
  if (profile && profileId) {
    const g = await guardArguments(profile, args)
    security = { profileId, request: g.ok ? g.state : 'blocked', response: 'none' }
    if (!g.ok) return blocked(g.reason)
    sendArgs = g.value
  }

  if ((inflight.get(server.id) ?? 0) >= MAX_INFLIGHT_PER_SERVER) return blocked('Too many concurrent calls to this server.')
  inflight.set(server.id, (inflight.get(server.id) ?? 0) + 1)
  try {
    const res = (await callUpstreamTool(server, tool, sendArgs)) as CallToolResult
    let content = res.content ?? []
    if (Buffer.byteLength(JSON.stringify(content)) > server.maxResponseBytes) {
      record('error', 'Response too large')
      return fail('The upstream response exceeds the size limit configured for this server.')
    }
    if (profile && security) {
      const g = await guardResult(profile, content)
      security = { ...security, response: (g.ok ? g.state : 'blocked') as SecurityState }
      if (!g.ok) return blocked(g.reason)
      content = g.value
    }
    record(res.isError ? 'error' : 'success', res.isError ? 'Upstream tool error' : undefined)
    if (cfg.scope === 'write') {
      void logAudit({
        userId: caller.kind === 'user' ? caller.user.id : caller.kind === 'secret' ? `secret:${caller.secret.id}` : 'anonymous',
        email: caller.kind === 'user' ? caller.user.email : caller.kind === 'secret' ? caller.secret.name : 'anonymous',
        endpoint: `MCP gateway ${gw.id} tools/call ${name}`, action: `mcp:${name}`, result: res.isError ? 'error' : 'success',
        details: { gatewayId: gw.id, serverId, tool, caller: caller.kind },
      })
    }
    return { content, ...(res.isError ? { isError: true } : {}) }
  } catch (err) {
    const blockedByGuard = err instanceof UpstreamError && err.blocked
    const msg = err instanceof UpstreamError ? err.message : 'Upstream call failed.'
    record(blockedByGuard ? 'blocked' : 'error', msg)
    return fail(msg)
  } finally {
    inflight.set(server.id, (inflight.get(server.id) ?? 1) - 1)
  }
}

/**
 * Same limit machinery as model calls (`snapshotLimits`), counting successful calls from the
 * activity log: those of the server, and those of the secret when the caller is one. Both apply,
 * the tighter wins. Returns a short description of the exhausted limit, or null.
 * ponytail: reads the whole activity file per call; add an index when volumes require it.
 */
async function violatedLimit(server: McpServerConfig, secret: McpGatewaySecret | undefined): Promise<string | null> {
  const serverLimits = (server.limits ?? []).filter((l) => l.metric === 'calls')
  const secretLimits = (secret?.limits ?? []).filter((l) => l.metric === 'calls')
  if (!serverLimits.length && !secretLimits.length) return null
  const ok = (await readActivity()).filter((a) => a.kind === 'mcp' && a.outcome === 'success')
  const check = (limits: Limit[], mine: ActivityRecord[]) =>
    snapshotLimits(limits, mine as unknown as UsageRecord[], new Date()).find((s) => s.remaining <= 0)
  const s = serverLimits.length ? check(serverLimits, ok.filter((a) => a.serverId === server.id)) : undefined
  if (s) return `${server.id} calls limit reached (${s.current}/${s.value} per ${s.window})`
  const k = secret && secretLimits.length ? check(secretLimits, ok.filter((a) => a.secretId === secret.id)) : undefined
  return k ? `secret "${secret!.name}" calls limit reached (${k.current}/${k.value} per ${k.window})` : null
}
