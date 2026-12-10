import type { LegacyRouterSwitches, McpAuthContext, ProviderConnection, QuotaWindowStatus, RouterConfig } from '@routerly/shared'
import { CONFIG_STORE, USAGE_TRACKER } from '../../../core/tokens.js'
import { DEFAULT_TRACE_CONTENT_RETENTION_HOURS } from '../../usage/sweep-status.js'
import type { McpToolEntry } from '../registry.js'
import { llmRoutingModels } from '../../routing/llm-routing-models.js'
import { connectionView } from './connection-view.js'
import { apiResult, errorResult, jsonResult, resolveRouter, ROUTER_ID_PROPERTY } from './context.js'

/** Read tools on the stored configuration. All of them go through the management API (management-client.ts). */

export const getRouterConfigTool: McpToolEntry = {
  name: 'get_router_config',
  description:
    "Get the full configuration of one router: models, routing policies (effectiveRouting shows the ones actually applied), keepModelInToolLoop, reasoningOutput ('standard' or 'hide'; absent = the provider's answer as is), inhibitCacheRewrites, inhibitCostlierModels, quotaPriority, optimizers and optimizersEnabled, compactor, callConfig, routingModelId. Absent fields are not set. When a profile is linked (effectiveRouting, optimizerProfileId), read its settings with get_profile. Change the inertia policy with set_inertia_policy and the quota-throttle policy with set_quota_throttle_policy; an enabled inertia entry without mode predates the rule: it scores only until a mode is chosen. Token values are never returned. Requires the 'router:read' permission.",
  inputSchema: { type: 'object', properties: { ...ROUTER_ID_PROPERTY }, additionalProperties: false },
  scope: 'read',
  permission: 'router:read',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId } = (input ?? {}) as { routerId?: string }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    const res = await api.request('GET', `/api/routers/${encodeURIComponent(resolved.router.id)}`)
    if (res.status >= 400) return apiResult(res)
    // ROUT-1149: MCP states each switch once; the deprecated allow* aliases stay on the API only.
    const { allowCacheRewrites: _cache, allowCostlierModels: _costlier, ...router } = res.body as RouterConfig & LegacyRouterSwitches
    return jsonResult(router)
  },
}

export const listProfilesTool: McpToolEntry = {
  name: 'list_profiles',
  description:
    "List the routing, optimizer and security profiles (id, kind, label, version, builtin, baseId). Use get_profile for the settings of one. Requires the 'profiles:read' permission.",
  inputSchema: {
    type: 'object',
    properties: { kind: { type: 'string', enum: ['routing', 'optimizer', 'security'] } },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'profiles:read',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { kind } = (input ?? {}) as { kind?: string }
    const res = await api.request('GET', '/api/profiles', { query: { kind: kind === undefined ? undefined : String(kind) } })
    if (res.status >= 400 || !Array.isArray(res.body)) return apiResult(res)
    return jsonResult((res.body as Array<Record<string, unknown>>).map((p) => ({
      id: p['id'], kind: p['kind'], label: p['label'], version: p['version'], builtin: p['builtin'] === true,
      ...(p['baseId'] !== undefined ? { baseId: p['baseId'] } : {}),
    })))
  },
}

export const getProfileTool: McpToolEntry = {
  name: 'get_profile',
  description: "Get one profile by id with all its settings. Requires the 'profiles:read' permission.",
  inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  scope: 'read',
  permission: 'profiles:read',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { id } = (input ?? {}) as { id?: unknown }
    // "." and ".." survive encodeURIComponent and would walk the path.
    if (typeof id !== 'string' || id === '' || id === '.' || id === '..') return errorResult(`Profile not found: ${String(id)}`)
    return apiResult(await api.request('GET', `/api/profiles/${encodeURIComponent(id)}`))
  },
}

// The pause lives in the gateway's in-memory resilience store: a stdio server holds its own empty one, which must
// never read as "no pause" (same rule as get_model_health, ROUT-1098).
const STDIO_PAUSE_REASON = "stdio: separate process, the gateway's in-memory state (pause, header quota readings, provider read state) is not reachable; use the HTTP transport"

/** `pause` and `liveState` of one connection read (ROUT-1277): the API's pause on HTTP, nothing on stdio or without the resilience module. */
function pauseView(authCtx: McpAuthContext, body: { pause?: unknown }) {
  if (authCtx.transport === 'stdio') return { liveState: { available: false, reason: STDIO_PAUSE_REASON } }
  if (!('pause' in body)) return { liveState: { available: false, reason: 'the resilience module is off: the pause state is unknown' } }
  return { pause: body.pause, liveState: { available: true } }
}

/** `routerId` of the quota reads: not `ROUTER_ID_PROPERTY`, it is never filled in when the token reaches one router. */
const QUOTA_ROUTER_PROPERTY = {
  routerId: { type: 'string', description: "Router id or name. Narrows the read to that router; also requires the 'router:read' permission and access to the router." },
} as const

/** `?routerId=` of a quota read. A name the token cannot list goes as given: the API resolves it among all routers and answers 403 or 404. */
function quotaRouterQuery(authCtx: McpAuthContext, routerId: unknown) {
  if (routerId === undefined) return []
  const found = authCtx.routers.find(p => p.id === routerId || p.name === routerId)
  return [{ query: { routerId: found?.id ?? String(routerId) } }] as const
}

/** The stdio process holds neither the gateway's readings nor the policy memory: only the cap of a throttle is true there. */
function stdioWindows(windows: QuotaWindowStatus[]): QuotaWindowStatus[] {
  return windows.map(w => (w.throttle ? { ...w, throttle: { cap: w.throttle.cap } } : w))
}

export const listConnectionsTool: McpToolEntry = {
  name: 'list_connections',
  description:
    "List the provider connections (id, label, providerId, enabled, quotaModel: whether its models draw on a quota, quotaBased: the explicit flag, quotaCost: the equivalent price in USD per 1M tokens read by the cheapest and decision policies; absent = the public price of each model; pause: null when the connection is not paused by a provider limit, otherwise { until ISO UTC, window?, source: provider | retry-after | backoff, scope: connection | models, modelIds? }; liveState.available false means the pause is unknown and is omitted, never null: stdio transport or resilience module off). With routerId, only the connections that router can call (the models it routes to and its dedicated accessory models; for an orchestrator, those of its candidates). No credentials or endpoints are returned. Requires the 'connections:read' permission, plus 'router:read' with routerId.",
  inputSchema: { type: 'object', properties: { ...QUOTA_ROUTER_PROPERTY }, additionalProperties: false },
  scope: 'read',
  permission: 'connections:read',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId } = (input ?? {}) as { routerId?: unknown }
    const res = await api.request('GET', '/api/connections', ...quotaRouterQuery(authCtx, routerId))
    if (res.status >= 400 || !Array.isArray(res.body)) return apiResult(res)
    return jsonResult((res.body as (ProviderConnection & { pause?: unknown })[]).map((c) => ({ ...connectionView(c), ...pauseView(authCtx, c) })))
  },
}

export const getConnectionQuotaTool: McpToolEntry = {
  name: 'get_connection_quota',
  description:
    "Quota of one provider connection, the body of GET /api/connections/:id/quota: windows (each with window, unit, used/limit/remaining or percent, resetsAt ISO UTC and origin: provider, header, declared or measured; an empty list means no reading, never 0%), weights of its models, providerRead (the read of the provider's own quota: state ok | stale | unavailable | disabled | unsupported, supported, lastReadAt, nextReadAt, errorCategory), alertAt (the quota alert thresholds in percent; [] when none), and pause (null, or { until, window?, source, scope: connection | models, modelIds? }). liveState.available false (stdio transport or resilience module off) means pause is omitted and, on stdio, providerRead is omitted too and provider and header readings are missing. Read it again now with refresh_connection_quota. Resume a paused connection with resume_connection. With routerId, each window the router's quota-throttle policy considers carries throttle { cap (percent of the window), pacePerHour (percent per hour that reaches the cap at the reset), paceMark (percent reached in one hour at that pace), grant (share of requests let through, 0..1) }; pacePerHour and paceMark only while the policy judges by pace, cap alone on a window it cannot judge (stale, just opened), nothing on a connection outside the router or without the policy. On the stdio transport only cap is returned. Reading it changes nothing in the policy. Requires the 'connections:read' permission, plus 'router:read' with routerId.",
  inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Connection id (see list_connections).' }, ...QUOTA_ROUTER_PROPERTY }, required: ['id'], additionalProperties: false },
  scope: 'read',
  permission: 'connections:read',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { id, routerId } = (input ?? {}) as { id?: unknown; routerId?: unknown }
    if (typeof id !== 'string' || id === '' || id === '.' || id === '..') return errorResult(`Connection not found: ${String(id)}`)
    const res = await api.request('GET', `/api/connections/${encodeURIComponent(id)}/quota`, ...quotaRouterQuery(authCtx, routerId))
    if (res.status >= 400) return apiResult(res)
    const { pause: _pause, ...body } = res.body as { pause?: unknown; providerRead?: unknown; windows: QuotaWindowStatus[] }
    // The stdio process holds no poll state of the gateway: omitted rather than read as "never read".
    if (authCtx.transport === 'stdio') {
      delete body.providerRead
      body.windows = stdioWindows(body.windows)
    }
    return jsonResult({ ...body, ...pauseView(authCtx, res.body as { pause?: unknown }) })
  },
}

/** Token consumption on quota models (ROUT-1062): the body of GET /api/usage/quota-consumption. */
export const getQuotaConsumptionTool: McpToolEntry = {
  name: 'get_quota_consumption',
  description:
    "Tokens consumed on quota models (subscriptions, quota-based connections) per UTC hour, router and router token (input, cache read, cache write, output), totals, the same tokens over time in UTC hours or days (series: empty buckets are zero, buckets where nothing was measured are null), calls that cannot be classified, and the state of each router's hourly token alert in the current hour: off, ok, high or unknown (missing data, never read as zero). Requires the 'report:read' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      routerId: { type: 'string', description: 'Router id or name. Absent: every router this token can reach.' },
      period: { type: 'string', enum: ['daily', 'weekly', 'monthly', 'all'], description: 'UTC calendar window of the rows. Default daily.' },
    },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'report:read',
  requires: USAGE_TRACKER,
  async handler(input, authCtx, api) {
    const { routerId, period } = (input ?? {}) as { routerId?: string; period?: string }
    let id: string | undefined
    if (routerId !== undefined) {
      const resolved = resolveRouter(authCtx, routerId)
      if ('error' in resolved) return resolved.error
      id = resolved.router.id
    }
    return apiResult(await api.request('GET', '/api/usage/quota-consumption', {
      query: { routerId: id, period: period === undefined ? undefined : String(period) },
    }))
  },
}

export const getRouterCacheSettingsTool: McpToolEntry = {
  name: 'get_router_cache_settings',
  description:
    "Get the prompt cache settings of one router: inhibitCacheRewrites and inhibitCostlierModels, hasPromptCache for each of its models (null: the model is not configured; empty list on an orchestrator), the enabled optimizer steps with skipped: true on those held back to keep the cache, and the compactor with waitsForLimit and triggerPercent when it waits. Absent optimizers or compactor: none runs. Requires the 'router:read' permission.",
  inputSchema: { type: 'object', properties: { ...ROUTER_ID_PROPERTY }, additionalProperties: false },
  scope: 'read',
  permission: 'router:read',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId } = (input ?? {}) as { routerId?: string }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    return apiResult(await api.request('GET', `/api/routers/${encodeURIComponent(resolved.router.id)}/cache-settings`))
  },
}

/**
 * get_router_routing (ROUT-1119): what the routing of a router really applies, with the models and time budget of the
 * `llm` policy and where each comes from. Same answer as `router routing show --json` (GET /api/routers/:id).
 */
export const getRouterRoutingTool: McpToolEntry = {
  name: 'get_router_routing',
  description:
    "Get the routing a router really applies: the routing profile (null when the router uses its own policies), rankingAlgorithm, the effective policies (type, enabled, config) and llmRouting: the model, reserve models (tried in order when the main one gives no usable answer) and timeoutMs of the llm routing policy, with source (policy: the policy's own setting, router: the router default). llmRouting is absent when no llm policy is enabled; llmPolicy then shows what a disabled llm policy of the router holds. Change them with set_routing_models, the inertia policy with set_inertia_policy and the quota-throttle policy with set_quota_throttle_policy. Requires the 'router:read' permission.",
  inputSchema: { type: 'object', properties: { ...ROUTER_ID_PROPERTY }, additionalProperties: false },
  scope: 'read',
  permission: 'router:read',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId } = (input ?? {}) as { routerId?: string }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    const res = await api.request('GET', `/api/routers/${encodeURIComponent(resolved.router.id)}`)
    if (res.status >= 400) return apiResult(res)
    const router = res.body as RouterConfig
    const eff = router.effectiveRouting
    const own = (router.policies ?? []).find((p) => p.type === 'llm')
    const llmPolicy = own && !eff?.llmRouting ? { enabled: own.enabled, ...llmRoutingModels(own.config, router) } : undefined
    return jsonResult({
      routerId: router.id,
      routingProfile: eff?.routingProfile ?? null,
      policiesSource: eff?.policiesSource,
      rankingAlgorithm: eff?.rankingAlgorithm,
      policies: eff?.policies,
      ...(eff?.llmRouting ? { llmRouting: eff.llmRouting } : {}),
      ...(llmPolicy ? { llmPolicy } : {}),
    })
  },
}

/**
 * list_config_changes (ROUT-1206): the audit entries that carry a configuration change (who, what, before and after, via
 * which surface), through GET /api/audit with `withChanges`. Same answer as `GET /api/audit`; one entry by id is GET /api/audit/:id.
 */
export const listConfigChangesTool: McpToolEntry = {
  name: 'list_config_changes',
  description:
    "List the configuration changes recorded in the audit log, newest first: who (userId, email), what (action, details.changes with the before and after of each field, secrets masked), via (session, token or mcp, with tokenId) and result. Filters: routerId (the changes of that router), userId (id or part of the email), action, result, from, to (ISO 8601; a bare date `to` covers the whole day, UTC), page, pageSize (max 200). With id, returns that one entry instead. Changes to a router the caller is not assigned to are not listed. Use an entry's id with revert_config_change. Requires the 'audit:read' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Audit entry id: returns that entry only.' },
      routerId: { type: 'string', description: 'Router id: only the changes made to that router.' },
      userId: { type: 'string' },
      action: { type: 'string' },
      result: { type: 'string', description: 'success, failure, forbidden or all.' },
      from: { type: 'string' },
      to: { type: 'string' },
      page: { type: 'integer', minimum: 1 },
      pageSize: { type: 'integer', minimum: 1, maximum: 200 },
    },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'audit:read',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const q = (input ?? {}) as Record<string, unknown>
    if (q.id !== undefined) {
      if (typeof q.id !== 'string' || q.id === '') return errorResult('id must be an audit entry id')
      return apiResult(await api.request('GET', `/api/audit/${encodeURIComponent(q.id)}`))
    }
    const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)
    const num = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? String(v) : undefined)
    return apiResult(await api.request('GET', '/api/audit', {
      query: {
        withChanges: 'true',
        routerId: text(q.routerId), userId: text(q.userId), action: text(q.action), result: text(q.result),
        from: text(q.from), to: text(q.to), page: num(q.page), pageSize: num(q.pageSize),
      },
    }))
  },
}

/**
 * revert_config_change (ROUT-1206): undoes one configuration change through POST /api/audit/:id/revert. The route goes back
 * through the write route that made the change, as the caller, so permission, router scope, validation, conflict check (409) and the
 * new audit entry (`revertOf`) are the API's.
 */
export const revertConfigChangeTool: McpToolEntry = {
  name: 'revert_config_change',
  description:
    "Undo one configuration change listed by list_config_changes: id is the audit entry id. The fields go back to the values before the change, through the same write route, with the caller's own permissions, and a new audit entry (revertOf) records it. Refused with 409 config_change_conflict when the configuration changed after that entry (nothing is written; undo from the current state instead), and with 400 when the entry is not a change that can be undone. confirmDisableSecurity: true is needed only when the undo switches a router's security off; confirmDataLoss: true only when the undo makes the usage or captured-text retention stricter (otherwise 422 data_loss_unconfirmed, nothing written). Requires the 'router:write' permission (or 'settings:write' or 'profiles:manage' for settings and profile changes).",
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Audit entry id (see list_config_changes).' },
      confirmDisableSecurity: { type: 'boolean' },
      confirmDataLoss: { type: 'boolean', description: 'true confirms an undo that makes the usage or captured-text retention stricter (records are deleted).' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  alsoAllowed: ['settings:write', 'profiles:manage'],
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { id, confirmDisableSecurity, confirmDataLoss } = (input ?? {}) as { id?: unknown; confirmDisableSecurity?: unknown; confirmDataLoss?: unknown }
    if (typeof id !== 'string' || id.trim() === '') return errorResult('id must be an audit entry id')
    if (confirmDisableSecurity !== undefined && typeof confirmDisableSecurity !== 'boolean') return errorResult('confirmDisableSecurity must be a boolean')
    if (confirmDataLoss !== undefined && typeof confirmDataLoss !== 'boolean') return errorResult('confirmDataLoss must be a boolean')
    return apiResult(await api.request('POST', `/api/audit/${encodeURIComponent(id)}/revert`, {
      body: { ...(confirmDisableSecurity === true ? { confirmDisableSecurity: true } : {}), ...(confirmDataLoss === true ? { confirmDataLoss: true } : {}) },
    }))
  },
}

/** Fields update_settings writes: the two retention settings (ROUT-1244). Every other setting stays on the API, CLI and dashboard. */
const RETENTION_FIELDS = ['usageRetention', 'traceContentRetentionHours'] as const

/** Retention view shared by get_settings and update_settings: absent means no usage limit and the default captured-text time. */
const retentionView = (s: { usageRetention?: unknown; traceContentRetentionHours?: unknown }) => ({
  usageRetention: s.usageRetention ?? null,
  traceContentRetentionHours: s.traceContentRetentionHours ?? DEFAULT_TRACE_CONTENT_RETENTION_HOURS,
})

/**
 * get_settings (ROUT-1244): the history retention in force and what the history weighs, from GET /api/usage/storage.
 * The sweep state lives in the service process: a stdio server is another process, so it says so instead of answering null.
 */
export const getSettingsTool: McpToolEntry = {
  name: 'get_settings',
  description:
    "Read the gateway address and the history retention in force with the storage it governs. Returns { publicUrl, detectedUrl, usageRetention, traceContentRetentionHours, storage }: publicUrl is the configured address clients use (null when not set: clients then get the address they used to reach Routerly); detectedUrl is the address this MCP request reached Routerly on, honouring a reverse proxy's x-forwarded-proto/host (null on the stdio transport); usageRetention is { maxAgeDays?, maxSizeMb? } or null (no limit, records are kept forever); traceContentRetentionHours is how long captured prompt/response text is kept (0 = never stored, 24 when not set). storage has usage and activity ({ bytes, records, oldestAt }) and sweep, the last retention sweep of the service (null before the first round since start; { status: 'unavailable', reason } on the stdio transport, which runs in another process). Change the retention with update_settings. Requires the 'settings:read' permission.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  scope: 'read',
  permission: 'settings:read',
  requires: CONFIG_STORE,
  async handler(_input, authCtx, api) {
    const res = await api.request('GET', '/api/usage/storage')
    if (res.status >= 400) return apiResult(res)
    const settings = await api.request('GET', '/api/settings')
    if (settings.status >= 400) return apiResult(settings)
    const { usage, activity, retention, sweep } = res.body as { usage: unknown; activity: unknown; retention: Record<string, unknown>; sweep: unknown }
    const { publicUrl, detectedUrl } = settings.body as { publicUrl?: string; detectedUrl: string }
    const stdio = authCtx.transport === 'stdio'
    const stdioSweep = { status: 'unavailable', reason: 'stdio: separate process, the retention sweep runs in the Routerly service; use the HTTP transport or routerly service status' }
    // stdio has no network request, so there is no address to detect.
    return jsonResult({ publicUrl: publicUrl ?? null, detectedUrl: stdio ? null : detectedUrl, ...retentionView(retention), storage: { usage, activity, sweep: stdio ? stdioSweep : sweep } })
  },
}

/**
 * update_settings (ROUT-1244): writes only the two retention settings through PUT /api/settings, so validation, the
 * trace:capture check, the data-loss confirmation (422 data_loss_unconfirmed), audit and undo are the API's.
 */
export const updateSettingsTool: McpToolEntry = {
  name: 'update_settings',
  description:
    "Change the history retention: usageRetention ({ maxAgeDays?, maxSizeMb? }, positive integers; {} or null removes both limits) and traceContentRetentionHours (integer 0-8760, 0 = captured text is never stored; null goes back to 24). Only these two fields are accepted, at least one; any other field is refused and nothing is sent. A stricter retention deletes records at the next sweep, so it is refused with 422 data_loss_unconfirmed (naming the fields, nothing written) unless confirmDataLoss is true. Returns { usageRetention, traceContentRetentionHours, changeId }: changeId is the audit entry to pass to revert_config_change (null when nothing changed). Requires the 'settings:write' permission, plus 'trace:capture' to change traceContentRetentionHours.",
  inputSchema: {
    type: 'object',
    properties: {
      usageRetention: {
        type: ['object', 'null'],
        properties: { maxAgeDays: { type: 'integer', minimum: 1 }, maxSizeMb: { type: 'integer', minimum: 1 } },
        additionalProperties: false,
      },
      traceContentRetentionHours: { type: ['integer', 'null'], minimum: 0, maximum: 8760 },
      confirmDataLoss: { type: 'boolean', description: 'true confirms a stricter retention that deletes records.' },
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'settings:write',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const args = (input ?? {}) as Record<string, unknown>
    const unknown = Object.keys(args).filter((k) => k !== 'confirmDataLoss' && !(RETENTION_FIELDS as readonly string[]).includes(k))
    if (unknown.length) return errorResult(`Unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Allowed: ${RETENTION_FIELDS.join(', ')}, confirmDataLoss. Nothing was changed.`)
    if (args.confirmDataLoss !== undefined && typeof args.confirmDataLoss !== 'boolean') return errorResult('confirmDataLoss must be a boolean. Nothing was changed.')
    const body: Record<string, unknown> = {}
    for (const f of RETENTION_FIELDS) if (args[f] !== undefined) body[f] = args[f]
    if (Object.keys(body).length === 0) return errorResult(`Give at least one of ${RETENTION_FIELDS.join(', ')}. Nothing was changed.`)
    if (args.confirmDataLoss === true) body.confirmDataLoss = true
    const res = await api.request('PUT', '/api/settings', { body })
    if (res.status >= 400) return apiResult(res)
    const saved = res.body as Record<string, unknown>
    return jsonResult({ ...retentionView(saved), changeId: saved.changeId ?? null })
  },
}
