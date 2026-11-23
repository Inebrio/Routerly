import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { McpAuthContext, McpServerConfig, UsageRecord } from '@routerly/shared'
import { MCP_GATEWAY_TOOL_SEPARATOR as SEP } from '@routerly/shared'
import { readConfig } from '../../config/loader.js'
import { snapshotLimits } from '../../budget/budget.js'
import { appendActivity, readActivity } from '../../usage/activity.js'
import { logAudit } from '../../audit/logger.js'
import { callUpstreamTool, UpstreamError } from './upstream.js'

const validator = new AjvJsonSchemaValidator()
const MAX_ARGS_BYTES = 100_000
const MAX_INFLIGHT_PER_SERVER = 10
const inflight = new Map<string, number>()

const fail = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true })

/** Tools of enabled servers that are switched on and that the caller may use. Absent = not offered. */
export async function listGatewayTools(ctx: McpAuthContext) {
  if (!ctx.permissions.includes('mcpgw:use')) return []
  const servers = await readConfig('mcpServers')
  return servers.filter((s) => s.enabled).flatMap((s) =>
    (s.discovered?.tools ?? []).filter((t) => s.tools[t.name]?.enabled).map((t) => ({
      name: `${s.id}${SEP}${t.name}`,
      description: `[${s.label}] ${t.description ?? ''}`.trim(),
      inputSchema: t.inputSchema as { type: 'object' },
    })))
}

/**
 * Runs a `<server>__<tool>` call. Returns undefined when `name` is not a gateway tool
 * (the caller then reports an unknown tool). Every call, allowed or not, ends in one
 * activity record (outcome + duration); arguments, results and headers are never recorded.
 */
export async function callGatewayTool(name: string, rawArgs: unknown, ctx: McpAuthContext): Promise<CallToolResult | undefined> {
  const i = name.indexOf(SEP)
  if (i < 1) return undefined
  const serverId = name.slice(0, i)
  const tool = name.slice(i + SEP.length)
  const server = (await readConfig('mcpServers')).find((s) => s.id === serverId)
  if (!server) return undefined

  const startedAt = Date.now()
  const record = (outcome: 'success' | 'error' | 'blocked', errorMessage?: string) =>
    void appendActivity({
      kind: 'mcp', outcome, durationMs: Date.now() - startedAt, name, serverId,
      userId: ctx.user.id, tokenId: ctx.token.id,
      ...(errorMessage ? { errorMessage: errorMessage.slice(0, 200) } : {}),
    }).catch(() => {})
  const blocked = (msg: string) => { record('blocked', msg); return fail(msg) }

  const cfg = server.tools[tool]
  const known = server.discovered?.tools.find((t) => t.name === tool)
  if (!ctx.permissions.includes('mcpgw:use')) return blocked('Permission denied: mcpgw:use is required to call this tool.')
  if (!server.enabled || !cfg?.enabled || !known) return blocked(`Tool ${name} is not enabled on this gateway.`)

  const args = (rawArgs ?? {}) as Record<string, unknown>
  if (Buffer.byteLength(JSON.stringify(args)) > MAX_ARGS_BYTES) return blocked('Arguments are too large.')
  const check = validator.getValidator(known.inputSchema as Record<string, unknown>)(args)
  if (!check.valid) return blocked(`Invalid arguments: ${check.errorMessage ?? 'schema mismatch'}`)

  const exceeded = await violatedLimit(server)
  if (exceeded) return blocked(`budget_exceeded: ${server.id} calls limit reached (${exceeded}).`)

  if ((inflight.get(server.id) ?? 0) >= MAX_INFLIGHT_PER_SERVER) return blocked('Too many concurrent calls to this server.')
  inflight.set(server.id, (inflight.get(server.id) ?? 0) + 1)
  try {
    const res = (await callUpstreamTool(server, tool, args)) as CallToolResult
    const content = res.content ?? []
    if (Buffer.byteLength(JSON.stringify(content)) > server.maxResponseBytes) {
      record('error', 'Response too large')
      return fail('The upstream response exceeds the size limit configured for this server.')
    }
    record(res.isError ? 'error' : 'success', res.isError ? 'Upstream tool error' : undefined)
    if (cfg.scope === 'write') {
      void logAudit({ userId: ctx.user.id, email: ctx.user.email, endpoint: `MCP tools/call ${name}`, action: `mcp:${name}`, result: res.isError ? 'error' : 'success', details: { serverId, tool } })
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
 * Same limit machinery as model calls (`snapshotLimits`), counting this server's successful
 * calls from the activity log. Returns a short description of the exhausted limit, or null.
 * ponytail: reads the whole activity file per call; add an index when volumes require it.
 */
async function violatedLimit(server: McpServerConfig): Promise<string | null> {
  const limits = (server.limits ?? []).filter((l) => l.metric === 'calls')
  if (!limits.length) return null
  const records = (await readActivity()).filter((a) => a.kind === 'mcp' && a.serverId === server.id && a.outcome === 'success')
  const hit = snapshotLimits(limits, records as unknown as UsageRecord[], new Date()).find((s) => s.remaining <= 0)
  return hit ? `${hit.current}/${hit.value} per ${hit.window}` : null
}
