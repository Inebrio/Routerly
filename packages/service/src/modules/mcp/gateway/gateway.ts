import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { Limit, McpGatewayConfig, McpGatewaySecret, McpServerConfig, SpendGroupUsage, UsageRecord, UserConfig, Permission, ActivityRecord } from '@routerly/shared'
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

/** Calls admitted under a calls limit and not yet written to the activity log, per `server:<id>` / `secret:<id>`. */
const pending = new Map<string, number>()
let gate: Promise<unknown> = Promise.resolve()
/**
 * One at a time: "read the log, compare, reserve" and "write the record, release" never interleave,
 * so concurrent calls cannot pass a limit together.
 * ponytail: one process-wide queue, only for calls that have a limit; per-key queues if it ever shows up.
 */
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = gate.then(fn, fn)
  gate = run.catch(() => {})
  return run
}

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
  let written: Promise<unknown> = Promise.resolve()
  const record = (outcome: 'success' | 'error' | 'blocked', errorMessage?: string) => {
    written = appendActivity({
      kind: 'mcp', outcome, durationMs: Date.now() - startedAt, name, gatewayId: gw.id, ...(serverId ? { serverId } : {}), ...who,
      ...(security ? { security: { profileId: security.profileId, request: security.request, response: security.response } } : {}),
      ...(errorMessage ? { errorMessage: errorMessage.slice(0, 200) } : {}),
    } as Omit<ActivityRecord, 'id' | 'timestamp'>).catch(() => {})
  }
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

  // Security profile of the tool (else of the server) on the arguments, then on the result.
  const profileId = profileIdFor(server, tool)
  const profile = profileId ? await loadProfile(profileId) : null
  if (profileId && !profile) { security = { profileId, request: 'blocked', response: 'none' }; return blocked(PROFILE_MISSING) }
  if (profile && profileId) {
    const g = await guardArguments(profile, args)
    security = { profileId, request: g.ok ? g.state : 'blocked', response: 'none' }
    if (!g.ok) return blocked(g.reason)
  }

  if ((inflight.get(server.id) ?? 0) >= MAX_INFLIGHT_PER_SERVER) return blocked('Too many concurrent calls to this server.')
  inflight.set(server.id, (inflight.get(server.id) ?? 0) + 1)
  let reserved: string[] = []
  try {
    const slot = await reserve(server, caller.kind === 'secret' ? caller.secret : undefined)
    if ('exceeded' in slot) return blocked(`budget_exceeded: ${slot.exceeded}`)
    reserved = slot.keys

    const res = (await callUpstreamTool(server, tool, args)) as CallToolResult
    const content = res.content ?? []
    if (Buffer.byteLength(JSON.stringify(content)) > server.maxResponseBytes) {
      record('error', 'Response too large')
      return fail('The upstream response exceeds the size limit configured for this server.')
    }
    if (profile && security) {
      const g = await guardResult(profile, content)
      security = { ...security, response: (g.ok ? g.state : 'blocked') as SecurityState }
      if (!g.ok) return blocked(g.reason)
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
    const msg = err instanceof UpstreamError ? err.message : 'Upstream call failed.'
    record('error', msg)
    return fail(msg)
  } finally {
    inflight.set(server.id, (inflight.get(server.id) ?? 1) - 1)
    if (reserved.length) {
      await exclusive(async () => {
        await written
        for (const k of reserved) pending.set(k, (pending.get(k) ?? 1) - 1)
      })
    }
  }
}

/** A call counts once it reached the upstream: `blocked` ones never left, except those whose RESULT was withheld. */
const reachedUpstream = (a: ActivityRecord) => a.kind === 'mcp' && (a.outcome !== 'blocked' || a.security?.response === 'blocked')

const callsOnly = (limits: Limit[] | undefined) => (limits ?? []).filter((l) => l.metric === 'calls')
const snapshot = (limits: Limit[], calls: ActivityRecord[], now: Date) => snapshotLimits(limits, calls as unknown as UsageRecord[], now)

/**
 * Consumption of each secret's limits, in the order they are configured: same engine and same records
 * the gateway enforces with, same shape as a spend group's `usage`.
 */
export async function secretUsage(secrets: McpGatewaySecret[]): Promise<Map<string, SpendGroupUsage[]>> {
  const calls = secrets.some((s) => callsOnly(s.limits).length) ? (await readActivity()).filter(reachedUpstream) : []
  const now = new Date()
  return new Map(secrets.map((s) => [s.id, snapshot(callsOnly(s.limits), calls.filter((a) => a.secretId === s.id), now)
    .map(({ metric, window, value, current, remaining, resetsAt }): SpendGroupUsage => ({ metric, window, value, current, remaining, ...(resetsAt ? { resetsAt } : {}) }))]))
}

/**
 * Same limit machinery as model calls (`snapshotLimits`) over the activity log plus the calls still in
 * flight: limits of the server, and of the secret when the caller is one. Both apply, the tighter wins.
 * Reserves a place, or says which limit is exhausted.
 * ponytail: reads the whole activity file per call; add an index when volumes require it.
 */
async function reserve(server: McpServerConfig, secret: McpGatewaySecret | undefined): Promise<{ keys: string[] } | { exceeded: string }> {
  const checks = [
    { key: `server:${server.id}`, name: server.id, limits: callsOnly(server.limits), mine: (a: ActivityRecord) => a.serverId === server.id },
    ...(secret ? [{ key: `secret:${secret.id}`, name: `secret "${secret.name}"`, limits: callsOnly(secret.limits), mine: (a: ActivityRecord) => a.secretId === secret.id }] : []),
  ].filter((c) => c.limits.length)
  if (!checks.length) return { keys: [] }
  return exclusive(async () => {
    const calls = (await readActivity()).filter(reachedUpstream)
    const now = new Date()
    for (const c of checks) {
      const flying = Array.from({ length: pending.get(c.key) ?? 0 }, () => ({ timestamp: now.toISOString() }) as ActivityRecord)
      const out = snapshot(c.limits, [...calls.filter(c.mine), ...flying], now).find((s) => s.remaining <= 0)
      if (out) return { exceeded: `${c.name} calls limit reached (${out.current}/${out.value} per ${out.window}${out.resetsAt ? `, resets ${out.resetsAt}` : ''})` }
    }
    for (const c of checks) pending.set(c.key, (pending.get(c.key) ?? 0) + 1)
    return { keys: checks.map((c) => c.key) }
  })
}
