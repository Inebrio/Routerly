import { CALL_TYPES, FORWARDED_UNREAD_REASONS, REQUEST_TYPES, TIMELINE_EVENT_KINDS, streamedTtftMs } from '@routerly/shared'
import { USAGE_TRACKER } from '../../../core/tokens.js'
import type { McpToolEntry } from '../registry.js'
import { apiResult, errorResult, jsonResult, resolveRouter } from './context.js'

/** Read tools on single requests (ROUT-1097): thin views over GET /api/usage, /api/usage/:id and /api/timeline/:id. */

const LIST_FIELDS = [
  'id', 'timestamp', 'routerId', 'modelId', 'auxiliary', 'outcome', 'errorStatus', 'errorMessage', 'inputTokens', 'outputTokens', 'uncachedInputTokens',
  'tokensUnknown', 'sessionId', 'endUserId', 'tokenId', 'userId', 'experimentId', 'experimentVariantId', 'experimentPick', 'taskId', 'clientAborted', 'latencyMs', 'routingMemory', 'forwardedUnread',
] as const

/** Said once for every tool that shows the field (RLY-703). */
export const FORWARDED_UNREAD_DOC = `forwardedUnread (present only when something of the call left unread because the router authorises it: ${FORWARDED_UNREAD_REASONS.join(', ')}; absent otherwise, never false)`

/** A usage record as the list shows it: unknown values are null, never 0, and no trace text. */
function requestView(r: Record<string, unknown>): Record<string, unknown> {
  const view: Record<string, unknown> = {}
  for (const k of LIST_FIELDS) if (r[k] !== undefined) view[k] = r[k]
  return {
    ...view,
    // Legacy records carry neither type: they are client chat calls.
    callType: r['callType'] ?? 'completion',
    requestType: r['requestType'] ?? 'chat',
    traceId: r['traceId'] ?? null,
    cachedInputTokens: r['cachedInputTokens'] ?? null,
    cacheCreationInputTokens: r['cacheCreationInputTokens'] ?? null,
    // Old non-streamed records stored their whole latency as ttft (ROUT-1297).
    ttftMs: streamedTtftMs(r as { ttftMs?: number; latencyMs: number; outputChunks?: number }) ?? null,
    // ROUT-1330: absent on records written before it, and on calls that were not streamed or sent no answer: null, never 0.
    answerTtftMs: r['answerTtftMs'] ?? null,
    reasoningTokens: r['reasoningTokens'] ?? null,
    reasoningTokensSource: r['reasoningTokensSource'] ?? null,
    cost: r['cost'] ?? null,
  }
}

/** The tool refuses what the route would silently turn into an empty or wrong window. */
export function badInstant(name: string, value: unknown): string | undefined {
  return typeof value !== 'string' || Number.isNaN(Date.parse(value)) ? `${name} must be an ISO 8601 date or date-time (UTC when it has no zone), got: ${String(value)}` : undefined
}

const STATUS_PROPERTY = {
  type: 'array', items: { type: ['integer', 'string'] },
  description: "HTTP statuses of the failed attempt (100-599), and/or 'unknown' for a failed call whose record carries no status (older records, errors without a status). Never inferred from the error text.",
} as const

// A scalar ("429", 429, "429,503") is read like the API reads it, never dropped in silence.
export const csv = (v: unknown) => (Array.isArray(v) ? (v.length > 0 ? v.map(String).join(',') : undefined) : v === undefined || v === null || v === '' ? undefined : String(v))

export const listRequestsTool: McpToolEntry = {
  name: 'list_requests',
  description:
    "List the requests (calls) Routerly recorded, newest first, one record per call: router, model, callType, requestType, outcome, errorStatus (HTTP status of a failed attempt, absent = unknown), input/output tokens, cachedInputTokens and cacheCreationInputTokens (null: not measured), latencyMs, ttftMs (time to the first output chunk of any kind, reasoning included; null: not streamed or not measured), answerTtftMs (time to the first chunk of the answer, text or tool call; null: not streamed, only reasoning arrived, or recorded before it existed), reasoningTokens (a subset of the output tokens, never added to them; null: not measured) with reasoningTokensSource (provider = reported by the provider, estimate = the output total split by the share of reasoning in what was received), cost in USD (null: unknown, never 0), sessionId, endUserId, tokenId, experimentId, experimentVariantId and experimentPick (present when the call came in on an experiment token; experimentPick says why the rotation drew the variant: only_variant, round_robin, weighted_draw, sticky_kept, sticky_first_draw or sticky_no_key, absent on calls recorded before it was stored) and traceId; routing calls of an llm policy with memory on also carry routingMemory ({ turn, loggedTurns, state: new | continued | compacted | no_identity }; loggedTurns = register entries sent with the call, no_identity = no session to remember by, turn and loggedTurns are then 0; absent with memory off); " + FORWARDED_UNREAD_DOC + ". Calls that are not model calls (e.g. /v1/files) are not records: list_timeline shows them. traceId null means no trace was captured for the call (e.g. the native Anthropic lane): get_request then returns the record alone. Filters: routerId, modelIds, tokenIds, experimentIds, callType (routing, guardrail, judge, compaction, rewrite are Routerly's own calls; completion is the client's), requestType, outcome, status, sessionId, endUserId, and the window: period (default monthly) or from/to as ISO 8601 (a date-time without zone is UTC, a bare date covers the whole day, server-local). pageSize max 200; a page past the last one is empty. Only routers this token can reach are read. Requires the 'report:read' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      routerId: { type: 'string', description: 'Router id or name. Absent: every router this token can reach.' },
      modelIds: { type: 'array', items: { type: 'string' }, description: 'Models that served the calls.' },
      tokenIds: { type: 'array', items: { type: 'string' }, description: 'Router tokens the calls came in on.' },
      experimentIds: { type: 'array', items: { type: 'string' }, description: 'Experiments whose token the calls came in on (list_experiments gives the ids).' },
      callType: { type: 'string', enum: ['all', ...CALL_TYPES] },
      requestType: { type: 'string', enum: ['all', ...REQUEST_TYPES] },
      outcome: { type: 'string', enum: ['all', 'success', 'error', 'blocked', 'timeout', 'budget_exceeded'], description: "'error' is any outcome that is neither success nor blocked." },
      status: STATUS_PROPERTY,
      period: { type: 'string', enum: ['daily', 'weekly', 'monthly', 'all'], description: 'UTC calendar window. Default monthly; ignored when from or to is given.' },
      from: { type: 'string', description: 'Start of the window, ISO 8601 (e.g. 2026-12-01T10:00:00Z).' },
      to: { type: 'string', description: 'End of the window, ISO 8601.' },
      sessionId: { type: 'string' },
      endUserId: { type: 'string' },
      page: { type: 'integer', minimum: 1, description: 'Default 1.' },
      pageSize: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 100.' },
    },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'report:read',
  requires: USAGE_TRACKER,
  async handler(input, authCtx, api) {
    const a = (input ?? {}) as Record<string, unknown>
    let routerId: string | undefined
    if (a['routerId'] !== undefined) {
      const resolved = resolveRouter(authCtx, String(a['routerId']))
      if ('error' in resolved) return resolved.error
      routerId = resolved.router.id
    }
    const { from, to } = a
    const bad = (from !== undefined && badInstant('from', from)) || (to !== undefined && badInstant('to', to))
    if (bad) return errorResult(bad)
    if (typeof from === 'string' && typeof to === 'string' && Date.parse(from) > Date.parse(to)) return errorResult('from must not be after to.')
    const windowed = from !== undefined || to !== undefined
    const str = (k: string) => (a[k] === undefined ? undefined : String(a[k]))
    const res = await api.request('GET', '/api/usage', {
      query: {
        routerId, modelIds: csv(a['modelIds']), tokenIds: csv(a['tokenIds']), experimentIds: csv(a['experimentIds']),
        callType: str('callType'), requestType: str('requestType'), outcome: str('outcome'), status: csv(a['status']),
        period: windowed ? 'custom' : str('period'),
        from: str('from'), to: str('to'), sessionId: str('sessionId'), endUserId: str('endUserId'),
        page: str('page'), pageSize: str('pageSize'),
      },
    })
    if (res.status >= 400) return apiResult(res)
    const body = res.body as { records: Array<Record<string, unknown>>; pagination: { page: number; totalPages: number; totalRecords: number } }
    const asked = Number(a['page'] ?? 1)
    // The route clamps a page past the end to the last one: an empty page keeps a paging loop from reading it twice.
    const past = asked > body.pagination.totalPages
    return jsonResult({
      pagination: { ...body.pagination, page: past ? asked : body.pagination.page },
      records: past ? [] : body.records.map(requestView),
    })
  },
}

/**
 * list_errors: the failed calls with their HTTP status and the count by model and status. A view over
 * GET /api/usage?outcome=error: same scope, same filters, so it agrees with list_requests and the dashboard.
 */
export const listErrorsTool: McpToolEntry = {
  name: 'list_errors',
  description:
    "List the failed requests (outcome error or timeout, newest first) with the model, errorStatus (HTTP status of the attempt: the provider's, or the one Routerly answered when it refused itself, e.g. 503 no model available; absent = unknown, never guessed from the text) and errorMessage, plus errorsByModel: for each model the number of errors and their split by status ('unknown' counts the failed calls without a status). Each record also has " + FORWARDED_UNREAD_DOC + ". A request refused before any attempt (unauthenticated, unknown router, malformed body) writes no record and is not listed. Filters: routerId, modelIds, status (e.g. [429, 503] or ['unknown']), the window (period or from/to as in list_requests), page, pageSize (max 200). Only routers this token can reach are read. Requires the 'report:read' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      routerId: { type: 'string', description: 'Router id or name. Absent: every router this token can reach.' },
      modelIds: { type: 'array', items: { type: 'string' }, description: 'Models that served the calls.' },
      status: STATUS_PROPERTY,
      period: { type: 'string', enum: ['daily', 'weekly', 'monthly', 'all'], description: 'UTC calendar window. Default monthly; ignored when from or to is given.' },
      from: { type: 'string', description: 'Start of the window, ISO 8601.' },
      to: { type: 'string', description: 'End of the window, ISO 8601.' },
      page: { type: 'integer', minimum: 1, description: 'Default 1.' },
      pageSize: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 100.' },
    },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'report:read',
  requires: USAGE_TRACKER,
  async handler(input, authCtx, api) {
    const a = (input ?? {}) as Record<string, unknown>
    let routerId: string | undefined
    if (a['routerId'] !== undefined) {
      const resolved = resolveRouter(authCtx, String(a['routerId']))
      if ('error' in resolved) return resolved.error
      routerId = resolved.router.id
    }
    const { from, to } = a
    const bad = (from !== undefined && badInstant('from', from)) || (to !== undefined && badInstant('to', to))
    if (bad) return errorResult(bad)
    if (typeof from === 'string' && typeof to === 'string' && Date.parse(from) > Date.parse(to)) return errorResult('from must not be after to.')
    const str = (k: string) => (a[k] === undefined ? undefined : String(a[k]))
    const res = await api.request('GET', '/api/usage', {
      query: {
        routerId, modelIds: csv(a['modelIds']), outcome: 'error', status: csv(a['status']),
        period: from !== undefined || to !== undefined ? 'custom' : str('period'),
        from: str('from'), to: str('to'), page: str('page'), pageSize: str('pageSize'),
      },
    })
    if (res.status >= 400) return apiResult(res)
    const body = res.body as {
      records: Array<Record<string, unknown>>
      byModel: Record<string, { errors: number; errorsByStatus: Record<string, number> }>
      pagination: { page: number; totalPages: number; totalRecords: number }
    }
    const asked = Number(a['page'] ?? 1)
    const past = asked > body.pagination.totalPages
    return jsonResult({
      errorsByModel: Object.fromEntries(Object.entries(body.byModel).map(([id, m]) => [id, { errors: m.errors, errorsByStatus: m.errorsByStatus }])),
      pagination: { ...body.pagination, page: past ? asked : body.pagination.page },
      records: past ? [] : body.records.map(requestView),
    })
  },
}

/**
 * list_timeline (RLY-703): the Usage list as it is, the only MCP view that holds the calls with no usage record
 * (/v1/files and the other forwarded paths, MCP gateway calls). A view over GET /api/timeline: nothing is recomputed.
 */
export const listTimelineTool: McpToolEntry = {
  name: 'list_timeline',
  description:
    "List client requests as the Usage list shows them, newest first: one group per request with its events (model attempts, Routerly's own calls, MCP gateway calls and forwarded calls that are not model calls, e.g. POST /v1/files), totals and requests still in progress. Events carry kind, name, outcome, status, cost (null: unknown), recordId (absent on calls that are not model calls; correlated is then false), blockedBy and " + FORWARDED_UNREAD_DOC + ". No trace and no captured text: get_request with the group id returns them. Filters: routerId, kind, outcome and the window (period or from/to as in list_requests), page, pageSize (max 200). Only routers this token can reach are read. Requires the 'report:read' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      routerId: { type: 'string', description: 'Router id or name. Absent: every router this token can reach.' },
      kind: { type: 'string', enum: ['all', ...TIMELINE_EVENT_KINDS] },
      outcome: { type: 'string', enum: ['all', 'success', 'error', 'blocked', 'timeout', 'budget_exceeded'], description: "'error' is any outcome that is neither success nor blocked." },
      period: { type: 'string', enum: ['daily', 'weekly', 'monthly', 'all'], description: 'UTC calendar window. Default monthly; ignored when from or to is given.' },
      from: { type: 'string', description: 'Start of the window, ISO 8601.' },
      to: { type: 'string', description: 'End of the window, ISO 8601.' },
      page: { type: 'integer', minimum: 1, description: 'Default 1.' },
      pageSize: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50.' },
    },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'report:read',
  requires: USAGE_TRACKER,
  async handler(input, authCtx, api) {
    const a = (input ?? {}) as Record<string, unknown>
    let routerId: string | undefined
    if (a['routerId'] !== undefined) {
      const resolved = resolveRouter(authCtx, String(a['routerId']))
      if ('error' in resolved) return resolved.error
      routerId = resolved.router.id
    }
    const { from, to } = a
    const bad = (from !== undefined && badInstant('from', from)) || (to !== undefined && badInstant('to', to))
    if (bad) return errorResult(bad)
    if (typeof from === 'string' && typeof to === 'string' && Date.parse(from) > Date.parse(to)) return errorResult('from must not be after to.')
    const str = (k: string) => (a[k] === undefined ? undefined : String(a[k]))
    const res = await api.request('GET', '/api/timeline', {
      query: {
        routerId, kind: str('kind'), outcome: str('outcome'),
        period: from !== undefined || to !== undefined ? 'custom' : str('period'),
        from: str('from'), to: str('to'), page: str('page'), pageSize: str('pageSize'),
      },
    })
    if (res.status >= 400) return apiResult(res)
    const body = res.body as { groups: unknown[]; pagination: { page: number; totalPages: number } }
    const asked = Number(a['page'] ?? 1)
    // As list_requests: the route clamps a page past the end, the tool answers it empty.
    if (asked > body.pagination.totalPages) return jsonResult({ ...body, groups: [], pagination: { ...body.pagination, page: asked } })
    return jsonResult(body)
  },
}

export const getRequestTool: McpToolEntry = {
  name: 'get_request',
  description:
    "Get one request by record id or traceId: the record with its trace (the router's decision: per-model scores, routing calls, optimizer and compactor steps, attempts) and the timeline events of the whole request (every call sharing its traceId), with timeline.summary recapping the request: calls, succeeded/failed/blocked counts, models used, tokens (input, output, cached) and unpriced calls; timeline.cost and timeline.durationMs are its cost and duration. Routing calls carry routingMemory (see list_requests) on their record and timeline event. Record and events carry " + FORWARDED_UNREAD_DOC + ". The id of a call that is not a model call (from list_timeline) answers record null with its events and their trace. hasTrace false: no trace was captured for the call (e.g. the native Anthropic lane) and only the record is returned. Captured prompt and answer text is left out unless includeContent is true AND the token holds 'trace:read' (then each view is audited as trace:content-view); without that permission the trace comes back without text. Requires the 'report:read' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Record id or traceId.' },
      includeContent: { type: 'boolean', description: 'Also return the captured text. Default false. Needs trace:read.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'report:read',
  requires: USAGE_TRACKER,
  async handler(input, authCtx, api) {
    const { id, includeContent } = (input ?? {}) as { id?: unknown; includeContent?: unknown }
    // "." and ".." survive encodeURIComponent and would walk the path.
    if (typeof id !== 'string' || id === '' || id === '.' || id === '..') return errorResult(`404 Record not found: ${String(id)}`)
    const wantsContent = includeContent === true
    const found = await api.request('GET', `/api/usage/${encodeURIComponent(id)}`, { query: { includeContent: String(wantsContent) } })
    // An activity event (a call that is not a model call) has no usage record: the timeline holds it (RLY-703).
    if (found.status === 404) {
      const entry = await api.request('GET', `/api/timeline/${encodeURIComponent(id)}`)
      if (entry.status >= 400) return apiResult(found)
      const { events, ...group } = entry.body as { events: Array<{ trace?: unknown[] }> }
      return jsonResult({ record: null, hasTrace: events.some((e) => (e.trace?.length ?? 0) > 0), timeline: group, events })
    }
    if (found.status >= 400) return apiResult(found)
    const record = found.body as Record<string, unknown> & { trace?: Array<{ content?: unknown }> }
    const timeline = await api.request('GET', `/api/timeline/${encodeURIComponent(String(record['traceId'] ?? record['id']))}`)
    if (timeline.status >= 400) return apiResult(timeline)
    const { events, ...group } = timeline.body as { events: Array<{ recordId?: string; trace?: unknown }> }
    const hasTrace = (record.trace?.length ?? 0) > 0
    return jsonResult({
      record: { ...record, cost: record['cost'] ?? null, traceId: record['traceId'] ?? null },
      hasTrace,
      ...(hasTrace ? {} : { note: 'No trace was captured for this call (calls on the native Anthropic lane carry none): only the record is available.' }),
      includeContent: wantsContent,
      contentReturned: record.trace?.some((e) => e.content) ?? false,
      ...(wantsContent && !authCtx.permissions.includes('trace:read') ? { contentWithheld: "this token does not hold 'trace:read'" } : {}),
      timeline: group,
      // The record's own events repeat its trace: it is shown once, on the record.
      events: events.map((e) => (e.recordId === record['id'] ? (({ trace: _t, ...rest }) => rest)(e) : e)),
    })
  },
}
