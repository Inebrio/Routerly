import { THINKING_LEVELS, SELECTABLE_KINDS, ROUTING_POLICY_TYPES, INERTIA_MODES, inertiaPolicyIssues, policyConfigIssues, QUOTA_THROTTLE_DEFAULTS, QUOTA_THROTTLE_RANGES, WINDOW_PACING_KINDS, type LegacyRouterSwitches, type ProviderConnection, type RoutingPolicy, type RoutingProfile, type RouterConfig, type RouterToken } from '@routerly/shared'
import { CONFIG_STORE, RESILIENCE_STORE } from '../../../core/tokens.js'
import { readConfig, updateConfig } from '../../config/loader.js'
import type { McpToolEntry } from '../registry.js'
import type { McpToolResult } from '@routerly/shared'
import { llmRoutingModels, LLM_ROUTING_TIMEOUT_MAX_MS, LLM_ROUTING_TIMEOUT_MIN_MS } from '../../routing/llm-routing-models.js'
import { connectionView } from './connection-view.js'
import { effectiveQuotaWeights } from '../../routing/quota-price.js'
import { apiResult, errorResult, jsonResult, resolveRouter, revisionError, REVISION_PROPERTY, ROUTER_ID_PROPERTY } from './context.js'

/** The token value is never returned to an MCP client: only these fields of tokenInfo. */
function tokenCreated(res: { status: number; body: unknown }): McpToolResult {
  if (res.status >= 400) return apiResult(res)
  const info = (res.body as { tokenInfo: RouterToken }).tokenInfo
  return jsonResult({ id: info.id, tokenSnippet: info.tokenSnippet, createdAt: info.createdAt, scopes: info.scopes ?? [], ...(info.userId ? { userId: info.userId } : {}) })
}

const TOKEN_VALUE_PROPERTY = {
  token: { type: 'string', description: 'Value of your choice (same rule as the API: an sk-rt- prefix, length and characters). Pass it to get a usable token: when omitted a value is generated that cannot be retrieved from anywhere (create the token from the dashboard, CLI or API instead). 409 token_taken when another router or experiment already uses it.' },
}

const TOKEN_USER_PROPERTY = {
  userId: { type: 'string', description: 'User the calls of this token are attributed to (their spend limits apply). 404 user_not_found for an unknown id.' },
}

/**
 * create_router_token: a new token on an accessible router through POST
 * /api/routers/:id/tokens (ROUT-1314), so the value rule, the single token lock,
 * the audit and the error codes are the route's own. The raw token is NEVER
 * returned: the result carries only id/tokenSnippet/createdAt/scopes.
 */
export const createRouterTokenTool: McpToolEntry = {
  name: 'create_router_token',
  description:
    "Create a new API token on a router, with a generated value or the value given in `token`. Returns the token id, snippet, creation time, scopes and userId (when assigned) only; the raw token is never returned, and a generated value cannot be retrieved from anywhere: pass `token` to get a usable one, or create it from the dashboard, CLI or API. Errors carry the API status and code (400 with the rule code, 409 token_taken). Requires the 'token:write' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      ...TOKEN_VALUE_PROPERTY,
      ...TOKEN_USER_PROPERTY,
      scopes: { type: 'array', items: { type: 'string' } },
      labels: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'token:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, token, scopes, labels, userId } = (input ?? {}) as { routerId?: string; token?: string; scopes?: string[]; labels?: string[]; userId?: string }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    return tokenCreated(await api.request('POST', `/api/routers/${encodeURIComponent(resolved.router.id)}/tokens`, { body: { token, scopes, labels, userId } }))
  },
}

/**
 * clone_router (ROUT-1343): a copy of a router through POST /api/routers/:id/clone,
 * so the exclusions, the default name, the extra permissions (optimizers:manage,
 * trace:capture), the 409 and the audit are the route's own. issueToken is false:
 * the raw token is never returned to an MCP client.
 */
export const cloneRouterTool: McpToolEntry = {
  name: 'clone_router',
  description:
    "Copy a router (router, orchestrator or passthrough) into a new one. `name` is optional (default: the source name plus ' copy', numbered when taken). Spend groups and token limits are not copied, and no token is issued: create one with create_router_token (passing `token`), the dashboard, CLI or API. Returns the id, name and kind of the copy. Errors carry the API status and code (403 naming the permission, 409 router_name_taken). Requires the 'router:write' permission (plus 'optimizers:manage' or 'trace:capture' when the source uses them).",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      name: { type: 'string', description: 'Name of the copy. Omitted, a default name is generated.' },
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, name } = (input ?? {}) as { routerId?: string; name?: string }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    const res = await api.request('POST', `/api/routers/${encodeURIComponent(resolved.router.id)}/clone`, { body: { ...(name !== undefined ? { name } : {}), issueToken: false } })
    if (res.status >= 400) return apiResult(res)
    const created = res.body as { id: string; name: string; kind?: string }
    return jsonResult({ id: created.id, name: created.name, kind: created.kind ?? 'router', message: 'Spend groups and token limits are not copied and no token was issued: create one with create_router_token (passing `token`), the dashboard, CLI or API.' })
  },
}

/**
 * clone_experiment (ROUT-1307): a copy of an A/B experiment through POST /api/experiments/:id/clone,
 * so the copied fields, the default name, the router and judge checks, the 409 and the audit are the
 * route's own. issueToken is false: the raw token is never returned to an MCP client.
 */
export const cloneExperimentTool: McpToolEntry = {
  name: 'clone_experiment',
  description:
    "Copy an A/B experiment (list_experiments gives the ids) into a new one: description, rotation, sticky key, variants (routers and weights, with new variant ids), judge and minimum samples. `name` is optional (default: the source name plus ' copy', numbered when taken). Tokens, judge verdicts, metrics and usage are not copied, and no token is issued: create one with create_experiment_token (passing `token`), the dashboard, CLI or API. Returns the id and name of the copy. Errors carry the API status and code (404 experiment_not_found or router_not_found, 400 validation_failed or model_not_selectable, 409 experiment_name_taken). Requires the 'experiments:manage' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      experimentId: { type: 'string' },
      name: { type: 'string', description: 'Name of the copy. Omitted, a default name is generated.' },
    },
    required: ['experimentId'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'experiments:manage',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { experimentId, name } = (input ?? {}) as { experimentId?: unknown; name?: string }
    if (typeof experimentId !== 'string' || experimentId === '' || experimentId === '.' || experimentId === '..') return errorResult('experimentId is required')
    const res = await api.request('POST', `/api/experiments/${encodeURIComponent(experimentId)}/clone`, { body: { ...(name !== undefined ? { name } : {}), issueToken: false } })
    if (res.status >= 400) return apiResult(res)
    const created = res.body as { id: string; name: string }
    return jsonResult({ id: created.id, name: created.name, message: 'Tokens, judge verdicts, metrics and usage are not copied and no token was issued: create one with create_experiment_token (passing `token`), the dashboard, CLI or API.' })
  },
}

/** create_experiment_token (ROUT-1314): a token on an experiment through POST /api/experiments/:id/tokens. */
export const createExperimentTokenTool: McpToolEntry = {
  name: 'create_experiment_token',
  description:
    "Create a new token on an A/B experiment (list_experiments gives the ids), with a generated value or the value given in `token`. Returns the token id, snippet, creation time, scopes and userId (when assigned) only; the raw token is never returned, and a generated value cannot be retrieved from anywhere: pass `token` to get a usable one, or create it from the dashboard, CLI or API. Errors carry the API status and code (400 with the rule code, 404, 409 token_taken). Requires the 'experiments:manage' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      experimentId: { type: 'string' },
      ...TOKEN_VALUE_PROPERTY,
      ...TOKEN_USER_PROPERTY,
    },
    required: ['experimentId'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'experiments:manage',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { experimentId, token, userId } = (input ?? {}) as { experimentId?: unknown; token?: string; userId?: string }
    if (typeof experimentId !== 'string' || experimentId === '' || experimentId === '.' || experimentId === '..') return errorResult('experimentId is required')
    return tokenCreated(await api.request('POST', `/api/experiments/${encodeURIComponent(experimentId)}/tokens`, { body: { token, userId } }))
  },
}

/**
 * reorder_router_models: set the routing order of a router's target models
 * (ROUT-1116, the twin of `router model reorder` in the CLI). `modelIds` must be
 * an exact permutation of the router's models, the pass-through entry included;
 * anything else is refused with nothing written. The whole rows are kept (enabled,
 * limits, prompt), only their order changes.
 */
export const reorderRouterModelsTool: McpToolEntry = {
  name: 'reorder_router_models',
  description:
    "Set the routing order of a router's target models. modelIds must list every model of the router exactly once (the pass-through entry included); the order is kept as given. Each model keeps its prompt, enabled flag and limits. Requires the 'router:write' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      modelIds: { type: 'array', items: { type: 'string' } },
      ...REVISION_PROPERTY,
    },
    required: ['modelIds'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, modelIds, revision } = (input ?? {}) as { routerId?: string; modelIds?: unknown; revision?: unknown }
    if (!Array.isArray(modelIds) || !modelIds.every((id) => typeof id === 'string')) {
      return errorResult('modelIds must be an array of model ids')
    }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error

    // Fresh read (authCtx.routers is a copy taken when the call started), then the route's own write:
    // validation, permission, scope and audit (with before/after) are the route's.
    const router = (await readConfig('routers')).find((p) => p.id === resolved.router.id)
    if (!router) return errorResult('Router not found')
    const stale = revisionError(revision, router)
    if (stale) return stale
    const current = router.models ?? []
    const wanted = modelIds as string[]
    const unknown = wanted.filter((id) => !current.some((m) => m.modelId === id))
    const repeated = [...new Set(wanted.filter((id, i) => wanted.indexOf(id) !== i))]
    const missing = current.map((m) => m.modelId).filter((id) => !wanted.includes(id))
    if (unknown.length || repeated.length || missing.length) {
      const parts: string[] = []
      if (unknown.length) parts.push(`not in the router: ${unknown.join(', ')}`)
      if (repeated.length) parts.push(`repeated: ${repeated.join(', ')}`)
      if (missing.length) parts.push(`missing: ${missing.join(', ')}`)
      return errorResult(`modelIds must list every model of the router exactly once (${parts.join('; ')}). Nothing was changed.`)
    }
    // The route keeps enabled, limits and thresholds of each stored row; only order (and prompt) travel.
    const body = wanted.map((id) => {
      const row = current.find((m) => m.modelId === id)!
      return { modelId: id, ...(row.prompt ? { prompt: row.prompt } : {}) }
    })
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(router.id)}`, { body: { models: body, revision } })
    if (res.status >= 400) return apiResult(res)

    return jsonResult({ routerId: router.id, models: body, revision: (res.body as RouterConfig).revision })
  },
}

/**
 * set_router_quota_last_resort: sets the router's `quotaLastResort` flag (ROUT-1059), the write goes through
 * PUT /api/routers/:id (audit with before/after). Only kind `router` routes models, so other kinds are refused. Absent stays absent
 * until somebody writes it; this tool always writes a boolean.
 */
export const setRouterQuotaLastResortTool: McpToolEntry = {
  name: 'set_router_quota_last_resort',
  description:
    "Set whether a router sends quota-based models (subscriptions, declared quota windows) last. Only routers of kind router. Requires the 'router:write' permission.",
  inputSchema: {
    type: 'object',
    properties: { ...ROUTER_ID_PROPERTY, enabled: { type: 'boolean' }, ...REVISION_PROPERTY },
    required: ['enabled'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, enabled, revision } = (input ?? {}) as { routerId?: string; enabled?: unknown; revision?: unknown }
    if (typeof enabled !== 'boolean') return errorResult('enabled must be a boolean')
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error

    const router = (await readConfig('routers')).find((p) => p.id === resolved.router.id)
    if (!router) return errorResult('Router not found')
    const stale = revisionError(revision, router)
    if (stale) return stale
    if ((router.kind ?? 'router') !== 'router') return errorResult('quotaLastResort only applies to routers of kind router')
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(router.id)}`, { body: { quotaLastResort: enabled, revision } })
    if (res.status >= 400) return apiResult(res)

    return jsonResult({ routerId: router.id, quotaLastResort: enabled, revision: (res.body as RouterConfig).revision })
  },
}

/**
 * set_router_forward_unreadable (RLY-702): sets the router's `forwardUnreadableRequests` flag, the write goes through
 * PUT /api/routers/:id (audit with before/after). An orchestrator forwards nothing of its own, so it is refused.
 */
export const setRouterForwardUnreadableTool: McpToolEntry = {
  name: 'set_router_forward_unreadable',
  description:
    "Set whether a router with security checks on forwards unread what they cannot read: paths that are not another address of a readable format, inputs made only of token numbers, previous_response_id on a compaction and answers in an unreadable content type. Off by default; no effect while security is off. It does not change /passthrough/<slug>. Only routers of kind router and passthrough. Requires the 'router:write' permission.",
  inputSchema: {
    type: 'object',
    properties: { ...ROUTER_ID_PROPERTY, enabled: { type: 'boolean' }, ...REVISION_PROPERTY },
    required: ['enabled'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, enabled, revision } = (input ?? {}) as { routerId?: string; enabled?: unknown; revision?: unknown }
    if (typeof enabled !== 'boolean') return errorResult('enabled must be a boolean')
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error

    const router = (await readConfig('routers')).find((p) => p.id === resolved.router.id)
    if (!router) return errorResult('Router not found')
    const stale = revisionError(revision, router)
    if (stale) return stale
    if (router.kind === 'orchestrator') return errorResult('forwardUnreadableRequests only applies to routers of kind router and passthrough')
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(router.id)}`, { body: { forwardUnreadableRequests: enabled, revision } })
    if (res.status >= 400) return apiResult(res)

    return jsonResult({ routerId: router.id, forwardUnreadableRequests: enabled, revision: (res.body as RouterConfig).revision })
  },
}

/**
 * set_router_fixed_effort (ROUT-1253): turns `callConfig.fixedEffortPerTask` on or off on a router that has call settings,
 * through PUT /api/routers/:id (validation, revision 409, audit). It always writes the value given (no first-enable preselection).
 */
export const setRouterFixedEffortTool: McpToolEntry = {
  name: 'set_router_fixed_effort',
  description:
    "Turn 'fixed effort per task' on or off in a router's call settings: a task's tool steps keep the effort of its first round. Only the field changes; the router must already have call settings. Requires the 'router:write' permission.",
  inputSchema: {
    type: 'object',
    properties: { ...ROUTER_ID_PROPERTY, enabled: { type: 'boolean' }, ...REVISION_PROPERTY },
    required: ['enabled'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, enabled, revision } = (input ?? {}) as { routerId?: string; enabled?: unknown; revision?: unknown }
    if (typeof enabled !== 'boolean') return errorResult('enabled must be a boolean')
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error

    const router = (await readConfig('routers')).find((p) => p.id === resolved.router.id)
    if (!router) return errorResult('Router not found')
    const stale = revisionError(revision, router)
    if (stale) return stale
    if ((router.kind ?? 'router') !== 'router') return errorResult('fixedEffortPerTask only applies to routers of kind router')
    if (!router.callConfig) return errorResult('callConfig is not set on this router; set it with update_router_config. Nothing was changed.')
    const callConfig = { ...router.callConfig, fixedEffortPerTask: enabled }
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(router.id)}`, { body: { callConfig, revision } })
    if (res.status >= 400) return apiResult(res)

    const saved = res.body as RouterConfig
    return jsonResult({ routerId: router.id, fixedEffortPerTask: enabled, revision: saved.revision, notices: routerConfigNotices({ callConfig }, saved) })
  },
}

/**
 * set_connection_quota_cost: sets or clears a connection's `quotaCost` (ROUT-1061) through
 * PATCH /api/connections/:id, so validation, permission and audit are the route's own.
 */
export const setConnectionQuotaCostTool: McpToolEntry = {
  name: 'set_connection_quota_cost',
  description:
    "Set the equivalent price (USD per 1M tokens) the cheapest and decision routing policies read for the quota models of a provider connection, or remove it with clear: true (back to the public price of each model). Give both inputPerMillion and outputPerMillion; 0 and 0 makes the cheapest policy treat them as free. It never changes recorded costs or budgets. Requires the 'connections:manage' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      connection: { type: 'string', description: 'Connection id or label (see list_connections).' },
      inputPerMillion: { type: 'number', minimum: 0 },
      outputPerMillion: { type: 'number', minimum: 0 },
      clear: { type: 'boolean' },
    },
    required: ['connection'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'connections:manage',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { connection, inputPerMillion, outputPerMillion, clear } = (input ?? {}) as {
      connection?: unknown; inputPerMillion?: unknown; outputPerMillion?: unknown; clear?: unknown
    }
    if (typeof connection !== 'string' || connection.trim() === '') return errorResult('connection must be a connection id or label')
    const priced = inputPerMillion !== undefined || outputPerMillion !== undefined
    if (clear === true ? priced : !priced) {
      return errorResult('Give inputPerMillion and outputPerMillion, or clear: true to remove the equivalent price. Nothing was changed.')
    }
    // Resolved on the stored list, not through GET: a token scoped to connections:manage alone can still write.
    const connections = await readConfig('connections')
    const name = connection.trim().toLowerCase()
    const found = connections.find((c) => c.id === connection) ?? connections.find((c) => c.label.trim().toLowerCase() === name)
    if (!found) return errorResult(`Connection not found: ${connection}`)

    const res = await api.request('PATCH', `/api/connections/${encodeURIComponent(found.id)}`, {
      body: { quotaCost: clear === true ? null : { inputPerMillion, outputPerMillion } },
    })
    if (res.status >= 400) return apiResult(res)
    return jsonResult(connectionView(res.body as ProviderConnection))
  },
}

/** Ends the provider-limit pause of a connection and of its models (ROUT-1277), through POST /api/resilience/reset. */
export const resumeConnectionTool: McpToolEntry = {
  name: 'resume_connection',
  description:
    "Resume a connection paused by a provider limit now, before the provider's reset: resets the connection's resilience state (pause and breaker, as a connection reset) and ends only the limit pause of each of its models (a model lockout or breaker of another cause stays). Same as POST /api/resilience/reset { level: 'connection', id, includeModels: true }; returns { ok, modelIds } with the models whose pause ended. The next call may hit the provider limit again. Not available on the stdio transport (the pause lives in the gateway). Requires the 'resilience:manage' permission.",
  inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Connection id (see list_connections).' } }, required: ['id'], additionalProperties: false },
  scope: 'write',
  permission: 'resilience:manage',
  requires: RESILIENCE_STORE,
  async handler(input, authCtx, api) {
    const { id } = (input ?? {}) as { id?: unknown }
    // An empty stdio store would answer a false success: the pause belongs to the gateway process.
    if (authCtx.transport === 'stdio') return errorResult('resume_connection is not available on stdio: the pause lives in the gateway, use the HTTP transport. Nothing was changed.')
    if (typeof id !== 'string' || !(await readConfig('connections')).some((c) => c.id === id)) return errorResult(`Connection not found: ${String(id)}`)
    return apiResult(await api.request('POST', '/api/resilience/reset', { body: { level: 'connection', id, includeModels: true } }))
  },
}

/**
 * set_connection_quota_alerts: sets or clears the alert thresholds of a connection quota (ROUT-1295).
 * `quota` is replaced whole by the PATCH: the stored quota is sent back with only `alertAt` changed,
 * so validation, permission and audit are the route's own.
 */
export const setConnectionQuotaAlertsTool: McpToolEntry = {
  name: 'set_connection_quota_alerts',
  description:
    "Set the consumption thresholds (integer percentages 1-100 of the quota window) at which a provider connection raises an alert, or remove them with clear: true. The thresholds given replace the saved ones; declared windows, free window and weights are kept. Requires the 'connections:manage' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      connection: { type: 'string', description: 'Connection id or label (see list_connections).' },
      alertAt: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 100 }, description: 'Percentages, e.g. [50, 80].' },
      clear: { type: 'boolean' },
    },
    required: ['connection'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'connections:manage',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { connection, alertAt, clear } = (input ?? {}) as { connection?: unknown; alertAt?: unknown; clear?: unknown }
    if (typeof connection !== 'string' || connection.trim() === '') return errorResult('connection must be a connection id or label')
    const given = alertAt !== undefined
    if (clear === true ? given : !given) {
      return errorResult('Give alertAt, or clear: true to remove the alerts. Nothing was changed.')
    }
    // Resolved on the stored list, not through GET: a token scoped to connections:manage alone can still write.
    const connections = await readConfig('connections')
    const name = connection.trim().toLowerCase()
    const found = connections.find((c) => c.id === connection) ?? connections.find((c) => c.label.trim().toLowerCase() === name)
    if (!found) return errorResult(`Connection not found: ${connection}`)

    const { alertAt: _saved, ...rest } = found.quota ?? {}
    const quota = clear === true ? rest : { ...rest, alertAt }
    const res = await api.request('PATCH', `/api/connections/${encodeURIComponent(found.id)}`, {
      body: { quota: Object.keys(quota).length > 0 ? quota : null },
    })
    if (res.status >= 400) return apiResult(res)
    return jsonResult(connectionView(res.body as ProviderConnection))
  },
}

/** Reads the provider's quota of a connection now (ROUT-1369), through POST /api/connections/:id/quota/refresh. */
export const refreshConnectionQuotaTool: McpToolEntry = {
  name: 'refresh_connection_quota',
  description:
    "Read the provider's own quota of a connection now instead of waiting for the interval. Returns { read, providerRead, windows }: read false means the last attempt is less than 30 seconds old (or the provider rate limited the reads) and no call was made; a failed read is reported in providerRead.errorCategory. Errors quota_provider_disabled and quota_provider_unsupported. Not available on the stdio transport (the read lives in the gateway). Requires the 'connections:manage' permission.",
  inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Connection id (see list_connections).' } }, required: ['id'], additionalProperties: false },
  scope: 'write',
  permission: 'connections:manage',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { id } = (input ?? {}) as { id?: unknown }
    if (authCtx.transport === 'stdio') return errorResult('refresh_connection_quota is not available on stdio: the read lives in the gateway, use the HTTP transport. Nothing was read.')
    if (typeof id !== 'string' || !(await readConfig('connections')).some((c) => c.id === id)) return errorResult(`Connection not found: ${String(id)}`)
    return apiResult(await api.request('POST', `/api/connections/${encodeURIComponent(id)}/quota/refresh`))
  },
}

const PROVIDER_KEYS = ['enabled', 'intervalSec', 'maxAgeSec', 'historyHours'] as const

/**
 * set_quota_provider: changes the settings of the provider quota read (ROUT-1369). `quota` is replaced whole
 * by the PATCH: the stored quota is sent back with only `provider` changed, so validation, permission and
 * audit are the route's own.
 */
export const setQuotaProviderTool: McpToolEntry = {
  name: 'set_quota_provider',
  description:
    "Turn the read of the provider's own quota on or off for a connection (off by default) and set its timing: intervalSec (30-3600, default 60), maxAgeSec (how long a reading stays valid), historyHours (1-744). Fields not given keep their saved value; the rest of the quota is kept. Requires the 'connections:manage' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      connection: { type: 'string', description: 'Connection id or label (see list_connections).' },
      enabled: { type: 'boolean' },
      intervalSec: { type: 'integer', minimum: 30, maximum: 3600 },
      maxAgeSec: { type: 'integer', minimum: 1 },
      historyHours: { type: 'integer', minimum: 1, maximum: 744 },
    },
    required: ['connection'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'connections:manage',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const args = (input ?? {}) as Record<string, unknown>
    const { connection } = args
    if (typeof connection !== 'string' || connection.trim() === '') return errorResult('connection must be a connection id or label')
    const changes = Object.fromEntries(PROVIDER_KEYS.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]))
    if (Object.keys(changes).length === 0) return errorResult('Give at least one of enabled, intervalSec, maxAgeSec, historyHours. Nothing was changed.')
    // Resolved on the stored list, not through GET: a token scoped to connections:manage alone can still write.
    const connections = await readConfig('connections')
    const name = connection.trim().toLowerCase()
    const found = connections.find((c) => c.id === connection) ?? connections.find((c) => c.label.trim().toLowerCase() === name)
    if (!found) return errorResult(`Connection not found: ${connection}`)
    const res = await api.request('PATCH', `/api/connections/${encodeURIComponent(found.id)}`, {
      body: { quota: { ...found.quota, provider: { ...found.quota?.provider, ...changes } } },
    })
    if (res.status >= 400) return apiResult(res)
    return jsonResult(connectionView(res.body as ProviderConnection))
  },
}

const WEIGHT_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const

/**
 * set_quota_weights: sets or clears the quota weights of a connection (ROUT-1258) used by the resolved router.
 * The weights live inside `quota`, which the PATCH replaces whole: the stored quota is read and sent back with
 * only the weights changed, through PATCH /api/connections/:id so validation, permission and audit are the route's own.
 */
export const setQuotaWeightsTool: McpToolEntry = {
  name: 'set_quota_weights',
  description:
    "Set how much one token of each kind weighs on the quota of a provider connection, relative to an input token (input, output, cacheRead, cacheWrite; numbers >= 0, 0 included), or remove them with clear: true. The weights given replace the saved ones; a component not given comes from the model price. Declared windows and the free window are kept. Only connections that serve a model of the router. The result shows the effective weights of each model with their origin (set, price, unknown). Weights never make a connection quota-based. Requires the 'connections:manage' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      connection: { type: 'string', description: 'Connection id or label (see list_connections).' },
      input: { type: 'number', minimum: 0 },
      output: { type: 'number', minimum: 0 },
      cacheRead: { type: 'number', minimum: 0 },
      cacheWrite: { type: 'number', minimum: 0 },
      clear: { type: 'boolean' },
    },
    required: ['connection'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'connections:manage',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const args = (input ?? {}) as Record<string, unknown>
    const { routerId, connection, clear } = args as { routerId?: string; connection?: unknown; clear?: unknown }
    if (typeof connection !== 'string' || connection.trim() === '') return errorResult('connection must be a connection id or label')
    const weights = Object.fromEntries(WEIGHT_KEYS.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]))
    const given = Object.keys(weights).length > 0
    if (clear === true ? given : !given) {
      return errorResult('Give at least one of input, output, cacheRead, cacheWrite, or clear: true to remove the weights. Nothing was changed.')
    }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error

    // Resolved on the stored list, not through GET: a token scoped to connections:manage alone can still write.
    const connections = await readConfig('connections')
    const name = connection.trim().toLowerCase()
    const found = connections.find((c) => c.id === connection) ?? connections.find((c) => c.label.trim().toLowerCase() === name)
    if (!found) return errorResult(`Connection not found: ${connection}`)
    const instances = await readConfig('instances')
    const servedIds = new Set(instances.filter((m) => m.connectionId === found.id).map((m) => m.id))
    if (!resolved.router.models.some((m) => servedIds.has(m.modelId))) {
      return errorResult(`Connection ${found.label} is not used by router ${resolved.router.name}. Nothing was changed.`)
    }

    const { weights: _saved, ...rest } = found.quota ?? {}
    const quota = clear === true ? rest : { ...rest, weights }
    const res = await api.request('PATCH', `/api/connections/${encodeURIComponent(found.id)}`, {
      body: { quota: Object.keys(quota).length > 0 ? quota : null },
    })
    if (res.status >= 400) return apiResult(res)
    const saved = res.body as ProviderConnection
    const models = instances.filter((m) => m.connectionId === found.id)
    return jsonResult({ ...connectionView(saved), weights: models.map((m) => effectiveQuotaWeights(m, saved)) })
  },
}

/**
 * set_router_quota_consumption_alert: sets, switches or removes a router's `quotaConsumptionAlert`
 * (ROUT-1062) through PUT /api/routers/:id, so validation, permission and audit are the route's own.
 */
export const setRouterQuotaConsumptionAlertTool: McpToolEntry = {
  name: 'set_router_quota_consumption_alert',
  description:
    "Set the hourly token alert of a router on its quota models: enabled and tokensPerHour (input + output tokens of one UTC hour), or clear: true to remove it. A value not given keeps the saved one; enabling needs a threshold, given or saved. Only routers of kind router. Requires the 'router:write' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      enabled: { type: 'boolean' },
      tokensPerHour: { type: 'integer', minimum: 1 },
      clear: { type: 'boolean' },
      ...REVISION_PROPERTY,
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, enabled, tokensPerHour, clear, revision } = (input ?? {}) as {
      routerId?: string; enabled?: unknown; tokensPerHour?: unknown; clear?: unknown; revision?: unknown
    }
    const given = enabled !== undefined || tokensPerHour !== undefined
    if (clear === true ? given : !given) {
      return errorResult('Give enabled and/or tokensPerHour, or clear: true to remove the alert. Nothing was changed.')
    }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    // Read from the store, not through GET: a token scoped to router:write alone can still write.
    const router = (await readConfig('routers')).find((r) => r.id === resolved.router.id)
    if (!router) return errorResult('Router not found')
    const stale = revisionError(revision, router)
    if (stale) return stale
    if ((router.kind ?? 'router') !== 'router') return errorResult('quotaConsumptionAlert only applies to routers of kind router. Nothing was changed.')
    const saved = router.quotaConsumptionAlert
    const threshold = tokensPerHour ?? saved?.tokensPerHour
    if (clear !== true && threshold === undefined) {
      return errorResult('tokensPerHour is required: this router has no saved threshold. Nothing was changed.')
    }
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(router.id)}`, {
      body: { quotaConsumptionAlert: clear === true ? null : { tokensPerHour: threshold, enabled: enabled ?? saved?.enabled === true }, revision },
    })
    if (res.status >= 400) return apiResult(res)
    return jsonResult({ routerId: router.id, quotaConsumptionAlert: (res.body as RouterConfig).quotaConsumptionAlert ?? null, revision: (res.body as RouterConfig).revision })
  },
}

const USAGE_ALERT_THRESHOLDS = { quotaRate: 'maxTokensPerHour', cacheWrites: 'maxTokensPerMessage' } as const

/**
 * set_usage_alerts: sets, switches or removes the consumption alerts `usageAlerts` of a router (ROUT-1275) through
 * PUT /api/routers/:id, so validation, permission, audit and revision are the route's own.
 */
export const setUsageAlertsTool: McpToolEntry = {
  name: 'set_usage_alerts',
  description:
    "Set the consumption alerts of a router, judged every minute over the last 60 minutes: quotaRate { enabled, maxTokensPerHour } (weighted quota tokens) and cacheWrites { enabled, maxTokensPerMessage } (cache write tokens per client request, judged from 5 requests with cache writes). null removes an alert; an alert not given is kept; a field not given keeps the saved one, and enabling needs a threshold, given or saved. Turning an alert off keeps its threshold. Their state is in cacheQuota.usageAlerts of get_usage_summary. Only routers of kind router. Requires the 'router:write' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      quotaRate: {
        type: ['object', 'null'],
        properties: { enabled: { type: 'boolean' }, maxTokensPerHour: { type: 'integer', minimum: 1 } },
        additionalProperties: false,
      },
      cacheWrites: {
        type: ['object', 'null'],
        properties: { enabled: { type: 'boolean' }, maxTokensPerMessage: { type: 'integer', minimum: 1 } },
        additionalProperties: false,
      },
      ...REVISION_PROPERTY,
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, revision, ...given } = (input ?? {}) as { routerId?: string; revision?: unknown; quotaRate?: unknown; cacheWrites?: unknown }
    if (given.quotaRate === undefined && given.cacheWrites === undefined) {
      return errorResult('Give quotaRate and/or cacheWrites (null removes an alert). Nothing was changed.')
    }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    // Read from the store, not through GET: a token scoped to router:write alone can still write.
    const router = (await readConfig('routers')).find((r) => r.id === resolved.router.id)
    if (!router) return errorResult('Router not found')
    const stale = revisionError(revision, router)
    if (stale) return stale
    if ((router.kind ?? 'router') !== 'router') return errorResult('usageAlerts only applies to routers of kind router. Nothing was changed.')
    const next: Record<string, unknown> = {}
    for (const alert of ['quotaRate', 'cacheWrites'] as const) {
      const saved = router.usageAlerts?.[alert] as Record<string, unknown> | undefined
      const asked = given[alert]
      if (asked === null) continue
      if (asked === undefined) { if (saved) next[alert] = saved; continue }
      // Anything but an object goes to the route as it is, which answers the validation error.
      if (typeof asked !== 'object' || Array.isArray(asked)) { next[alert] = asked; continue }
      const key = USAGE_ALERT_THRESHOLDS[alert]
      const a = asked as Record<string, unknown>
      // An explicit null goes to the route, which refuses it with the field.
      const threshold = a[key] !== undefined ? a[key] : saved?.[key]
      const enabled = a.enabled ?? saved?.enabled === true
      if (threshold === undefined) {
        // Off with no threshold to keep: no alert, like `off` in the CLI.
        if (enabled === false) continue
        return errorResult(`${alert}.${key} is required: this router has no saved threshold. Nothing was changed.`)
      }
      next[alert] = { ...a, enabled, [key]: threshold }
    }
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(router.id)}`, { body: { usageAlerts: next, revision } })
    if (res.status >= 400) return apiResult(res)
    return jsonResult({ routerId: router.id, usageAlerts: (res.body as RouterConfig).usageAlerts ?? null, revision: (res.body as RouterConfig).revision })
  },
}

/** set_router_cache_settings: the two cache inhibitions of a router (ROUT-1070) through PUT /api/routers/:id. */
export const setRouterCacheSettingsTool: McpToolEntry = {
  name: 'set_router_cache_settings',
  description:
    "Inhibit or allow again two things on a router: inhibitCacheRewrites (optimizers and compactor keep the cached prefix as sent; rewriting a cached prefix makes the provider write the whole context again, at 1.25x the input price) and inhibitCostlierModels (the requested model is a price ceiling; it acts only on routers of kind router). A value not given is kept. Requires the 'router:write' permission; inhibitCacheRewrites also requires 'optimizers:manage', and without it nothing is written.",
  inputSchema: {
    type: 'object',
    properties: { ...ROUTER_ID_PROPERTY, inhibitCacheRewrites: { type: 'boolean' }, inhibitCostlierModels: { type: 'boolean' }, ...REVISION_PROPERTY },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, inhibitCacheRewrites, inhibitCostlierModels, revision } = (input ?? {}) as {
      routerId?: string; inhibitCacheRewrites?: unknown; inhibitCostlierModels?: unknown; revision?: unknown
    }
    if (inhibitCacheRewrites === undefined && inhibitCostlierModels === undefined) {
      return errorResult('Give inhibitCacheRewrites and/or inhibitCostlierModels. Nothing was changed.')
    }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    const stale = revisionError(revision, resolved.router)
    if (stale) return stale
    // No GET first: a token scoped to router:write alone can still write. Type and permission are the route's; the revision is checked again there, inside the lock.
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(resolved.router.id)}`, {
      body: { inhibitCacheRewrites, inhibitCostlierModels, revision },
    })
    if (res.status >= 400) return apiResult(res)
    const saved = res.body as RouterConfig
    return jsonResult({ routerId: saved.id, inhibitCacheRewrites: saved.inhibitCacheRewrites, inhibitCostlierModels: saved.inhibitCostlierModels, revision: saved.revision })
  },
}

/** set_auxiliary_requests (ROUT-1220): which model serves the auxiliary requests of a router, through PUT /api/routers/:id (its validation, permission and audit). */
export const setAuxiliaryRequestsTool: McpToolEntry = {
  name: 'set_auxiliary_requests',
  description:
    "Set how a router serves the auxiliary requests of a client (title, summary, topic detection and the like). auxiliaryRequests: { enabled, serveWith, modelIds }: serveWith 'client-model' serves them with the model the client asked for; 'models' serves them with modelIds, chat models in order (the rest are reserves) and at least one is required. Without enabled: true nothing is decided for them. null removes the setting (off, the default). Routers of kind router only. Same validation and errors as PUT /api/routers/:id. Requires the 'router:write' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      auxiliaryRequests: {
        type: ['object', 'null'],
        properties: {
          enabled: { type: 'boolean' },
          serveWith: { type: 'string', enum: ['client-model', 'models'] },
          modelIds: { type: 'array', items: { type: 'string' } },
        },
        required: ['enabled'],
        additionalProperties: false,
      },
      ...REVISION_PROPERTY,
    },
    required: ['auxiliaryRequests'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, auxiliaryRequests, revision } = (input ?? {}) as { routerId?: string; auxiliaryRequests?: unknown; revision?: unknown }
    if (auxiliaryRequests === undefined) return errorResult('Give auxiliaryRequests (an object, or null to remove it). Nothing was changed.')
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    const stale = revisionError(revision, resolved.router)
    if (stale) return stale
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(resolved.router.id)}`, { body: { auxiliaryRequests, revision } })
    if (res.status >= 400) return apiResult(res)
    return jsonResult({ routerId: resolved.router.id, auxiliaryRequests: (res.body as RouterConfig).auxiliaryRequests ?? null, revision: (res.body as RouterConfig).revision })
  },
}

/**
 * set_routing_models (ROUT-1119): model, reserves and time budget of the router's own `llm` routing policy through
 * PUT /api/routers/:id, so validation, permission and audit are the route's. It never creates or switches on a policy.
 */
export const setRoutingModelsTool: McpToolEntry = {
  name: 'set_routing_models',
  description:
    "Set the model, the reserve models and the time budget of the llm routing policy of a router: model (the main routing model), fallbackModelIds (reserves tried in order when the main one fails, times out or answers nothing usable; [] clears them), timeoutMs (the whole budget of the policy, 500-120000; null clears it). A value not given is kept. Works on the llm policy the router already has, on or off: it does not create or switch on a policy. Refused when the router is linked to a routing profile (the profile's policies apply; edit the profile) or has no llm policy. Requires the 'router:write' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      model: { type: 'string' },
      fallbackModelIds: { type: 'array', items: { type: 'string' } },
      timeoutMs: { type: ['integer', 'null'] },
      ...REVISION_PROPERTY,
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, model, fallbackModelIds, timeoutMs, revision } = (input ?? {}) as {
      routerId?: string; model?: unknown; fallbackModelIds?: unknown; timeoutMs?: unknown; revision?: unknown
    }
    if (model === undefined && fallbackModelIds === undefined && timeoutMs === undefined) {
      return errorResult('Give model, fallbackModelIds and/or timeoutMs. Nothing was changed.')
    }
    if (model !== undefined && (typeof model !== 'string' || model === '')) return errorResult('model must be a non-empty string')
    if (fallbackModelIds !== undefined && (!Array.isArray(fallbackModelIds) || fallbackModelIds.some((id) => typeof id !== 'string' || id === ''))) {
      return errorResult('fallbackModelIds must be a list of model ids')
    }
    if (timeoutMs !== undefined && timeoutMs !== null
      && (!Number.isInteger(timeoutMs) || (timeoutMs as number) < LLM_ROUTING_TIMEOUT_MIN_MS || (timeoutMs as number) > LLM_ROUTING_TIMEOUT_MAX_MS)) {
      return errorResult(`timeoutMs must be an integer between ${LLM_ROUTING_TIMEOUT_MIN_MS} and ${LLM_ROUTING_TIMEOUT_MAX_MS}, or null`)
    }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    const router = resolved.router
    // The policies below are built on this read: a stale revision is refused before them, and again by the route.
    const stale = revisionError(revision, router)
    if (stale) return stale
    const profileId = router.routingProfileId ?? router.profileId
    if (profileId) return errorResult(`The router is linked to routing profile ${profileId}: its policies apply, not the router's. Edit the profile. Nothing was changed.`)
    const policies = [...(router.policies ?? [])]
    const index = policies.findIndex((p) => p.type === 'llm')
    if (index === -1) return errorResult('The router has no llm routing policy, and this tool does not add one. Nothing was changed.')
    const policy = policies[index]!
    const config: Record<string, unknown> = { ...(policy.config as Record<string, unknown> | undefined) }
    if (model !== undefined) config.routingModelId = model
    if (fallbackModelIds !== undefined) config.fallbackModelIds = [...new Set(fallbackModelIds as string[])]
    if (timeoutMs === null) delete config.timeoutMs
    else if (timeoutMs !== undefined) config.timeoutMs = timeoutMs
    policies[index] = { ...policy, config } as typeof policy
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(router.id)}`, { body: { policies, revision } })
    if (res.status >= 400) return apiResult(res)
    const saved = res.body as RouterConfig
    const llm = llmRoutingModels((saved.policies ?? []).find((p) => p.type === 'llm')?.config, saved)
    return jsonResult({ routerId: saved.id, enabled: policy.enabled, model: llm.model, fallbackModelIds: llm.fallbackModelIds, timeoutMs: llm.timeoutMs, source: llm.source, revision: saved.revision })
  },
}

/**
 * The body shared by the router policy setters (`set_inertia_policy`, `set_quota_throttle_policy`): the router's own
 * policy of one type through PUT /api/routers/:id, so validation, permission, revision and audit are the route's.
 * A value not given is kept, `null` removes it (the default applies); the merged config is checked before any
 * write, as the entry will be written. Refused for an orchestrator and for a router linked to a routing profile.
 */
async function setRouterPolicy(
  spec: { type: 'inertia' | 'quota-throttle'; fields: readonly string[]; issues: (enabled: boolean, config: Record<string, unknown>) => { path: string; message: string }[] },
  input: unknown,
  authCtx: Parameters<McpToolEntry['handler']>[1],
  api: Parameters<McpToolEntry['handler']>[2],
) {
  const args = (input ?? {}) as Record<string, unknown>
  const { routerId, enabled, revision } = args as { routerId?: string; enabled?: unknown; revision?: unknown }
  if (enabled === undefined && spec.fields.every((f) => args[f] === undefined)) {
    return errorResult(`Give enabled, ${spec.fields.join(', ')} or some of them. Nothing was changed.`)
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') return errorResult('enabled must be true or false. Nothing was changed.')
  const resolved = resolveRouter(authCtx, routerId)
  if ('error' in resolved) return resolved.error
  const router = resolved.router
  // The policies below are built on this read: a stale revision is refused before them, and again by the route.
  const stale = revisionError(revision, router)
  if (stale) return stale
  if (router.kind === 'orchestrator') return errorResult('The router is an orchestrator: it has no routing policies. Nothing was changed.')
  const profileId = router.routingProfileId ?? router.profileId
  if (profileId) return errorResult(`The router is linked to routing profile ${profileId}: its policies apply, not the router's. Use set_profile_policy on the profile. Nothing was changed.`)
  const policies = [...(router.policies ?? [])]
  let index = policies.findIndex((p) => p.type === spec.type)
  if (index === -1) {
    if (enabled !== true) return errorResult(`The router has no ${spec.type} policy: give enabled true to add it. Nothing was changed.`)
    index = policies.push({ type: spec.type, enabled: true }) - 1
  }
  const policy = policies[index]!
  const config: Record<string, unknown> = { ...(policy.config as Record<string, unknown> | undefined) }
  for (const f of spec.fields) {
    if (args[f] === null) delete config[f]
    else if (args[f] !== undefined) config[f] = args[f]
  }
  const issues = spec.issues((enabled as boolean | undefined) ?? policy.enabled, config)
  if (issues.length > 0) {
    return errorResult(`Invalid ${spec.type} config: ${issues.map((i) => `${i.path ? `config.${i.path}` : 'config'}: ${i.message}`).join('; ')}. Nothing was changed.`)
  }
  const { config: _old, ...rest } = policy
  policies[index] = { ...rest, enabled: enabled ?? policy.enabled, ...(Object.keys(config).length ? { config } : {}) } as typeof policy
  const res = await api.request('PUT', `/api/routers/${encodeURIComponent(router.id)}`, { body: { policies, revision } })
  if (res.status >= 400) return apiResult(res)
  const saved = res.body as RouterConfig
  const written = (saved.policies ?? []).find((p) => p.type === spec.type)
  return jsonResult({ routerId: saved.id, enabled: written?.enabled ?? false, config: written?.config ?? {}, revision: saved.revision })
}

/** The inertia settings set_inertia_policy writes, each a whole number in INERTIA_RANGES. */
const INERTIA_NUMBER_FIELDS = ['ttlMinutes', 'fullStrengthTokens', 'expectedCalls'] as const

/**
 * set_inertia_policy (ROUT-1262): the router's own `inertia` routing policy. The merged config is checked with the
 * shared inertiaPolicyIssues (the entry as it will be written, mode required when enabled). Profiles have set_profile_policy.
 */
export const setInertiaPolicyTool: McpToolEntry = {
  name: 'set_inertia_policy',
  description:
    "Set the inertia routing policy of a router (keeps the model that served the conversation, so its prompt cache is reused): enabled (true switches it on, false off keeping its settings), mode (always: keep the model; savings: switch only when the saving pays the cache rewrite; required while the policy is enabled; null removes it, allowed only on a disabled policy), ttlMinutes (1-60), fullStrengthTokens (1000-1000000), expectedCalls (1-100); null removes a number (the default applies). A value not given is kept. A router without the policy gets it added only with enabled true. Refused for a router linked to a routing profile (use set_profile_policy on the profile) and for an orchestrator. Answers the policy and the new revision. Requires the 'router:write' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      enabled: { type: 'boolean' },
      mode: { type: ['string', 'null'], enum: [...INERTIA_MODES, null] },
      ttlMinutes: { type: ['integer', 'null'] },
      fullStrengthTokens: { type: ['integer', 'null'] },
      expectedCalls: { type: ['integer', 'null'] },
      ...REVISION_PROPERTY,
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  handler: (input, authCtx, api) => setRouterPolicy(
    // The entry as it will be written: an enabled policy needs its mode (ROUT-1270).
    { type: 'inertia', fields: ['mode', ...INERTIA_NUMBER_FIELDS], issues: (enabled, config) => inertiaPolicyIssues({ enabled, config }) },
    input, authCtx, api,
  ),
}

/** The settings of `quota-throttle` (ROUT-1373), in the order the tool lists them. */
const QUOTA_THROTTLE_FIELDS = Object.keys(QUOTA_THROTTLE_DEFAULTS)
const QUOTA_THROTTLE_PROPERTIES: Record<string, object> = Object.fromEntries(QUOTA_THROTTLE_FIELDS.map((key) => {
  const range = (QUOTA_THROTTLE_RANGES as Record<string, { min: number; max: number }>)[key]
  const def = (QUOTA_THROTTLE_DEFAULTS as Record<string, unknown>)[key]
  if (key === 'kinds') return [key, { type: ['array', 'null'], items: { type: 'string', enum: [...WINDOW_PACING_KINDS] } }]
  if (typeof def === 'boolean') return [key, { type: ['boolean', 'null'] }]
  if (typeof def === 'string') return [key, { type: ['string', 'null'] }]
  return [key, { type: [key === 'nightStart' || key === 'nightEnd' ? 'integer' : 'number', 'null'], ...(range ? { minimum: range.min, maximum: range.max } : {}) }]
}))

/**
 * set_quota_throttle_policy (ROUT-1374): the router's own `quota-throttle` routing policy, the twin of
 * set_inertia_policy. The merged config is checked with the shared `policyConfigIssues` (the validator of the API,
 * the CLI and the dashboard). Profiles have set_profile_policy.
 */
export const setQuotaThrottlePolicyTool: McpToolEntry = {
  name: 'set_quota_throttle_policy',
  description:
    "Set the quota-throttle routing policy of a router (slows the use of a provider quota down gradually: a model whose quota window gets close to its cap, or burns faster than it can sustain until the reset, moves later in the order; it is never removed): enabled (true switches it on, false off keeping its settings), dayCap, nightCap, weekendCap, weeklyCap (0-100, percent of the window the use may reach by day, by night, at the weekend, and in weekly or longer windows; 100 = no cap), soft (0-1, share of the cap where the slowdown starts, default 0.8) and hard (0-1, where it stops, default 0.95; soft must be lower), rateControl and rmax (1.1-10, also slow down when the pace would reach the cap before the reset), rateFloor and floorMargin (0-50, keep a floor under the quota), lookbackSession (0.1-5 hours), lookbackLong (0.5-72 hours), minSpan (0.05-5 hours), holdUp (0-7200 seconds before a model moves back up), nightStart and nightEnd (0-23, whole hours), timezone (IANA name, e.g. Europe/Rome), kinds (window kinds the policy looks at: session, daily, weekly, monthly, rolling); null removes a setting (the default applies). A value not given is kept. A router without the policy gets it added only with enabled true. While the router puts quota models last (quotaLastResort) it only reorders quota models of different connections; with a single quota connection it changes nothing and the router's routing warnings say so. Refused for a router linked to a routing profile (use set_profile_policy on the profile) and for an orchestrator. Answers the policy and the new revision. Requires the 'router:write' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      enabled: { type: 'boolean' },
      ...QUOTA_THROTTLE_PROPERTIES,
      ...REVISION_PROPERTY,
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  handler: (input, authCtx, api) => setRouterPolicy(
    { type: 'quota-throttle', fields: QUOTA_THROTTLE_FIELDS, issues: (_enabled, config) => policyConfigIssues('quota-throttle', config) ?? [] },
    input, authCtx, api,
  ),
}

/**
 * set_summary_fallback_models (ROUT-1042): the ordered reserves of the compactor's LLM summary through
 * PUT /api/routers/:id, so validation (known models, no repeats), permission and audit are the route's.
 * It never creates a compactor and never touches the summary model itself.
 */
export const setSummaryFallbackModelsTool: McpToolEntry = {
  name: 'set_summary_fallback_models',
  description:
    "Set the ordered reserve models of the compactor's LLM summary on a router: when the summary model fails, times out or answers nothing usable, the reserves are tried in order. summaryFallbackModelIds is the full ordered list ([] clears the reserves); the summary model itself is not changed and a value not given is kept by definition (the tool writes one field). revision (optional, from list_routers or get_router) refuses the write with revision_conflict when the router changed since. Works on the compactor the router already has; refused when the router has no compactor, and this tool does not add one. Requires both 'router:write' and 'optimizers:manage' (the compactor is an optimizer); without either nothing is written.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      summaryFallbackModelIds: { type: 'array', items: { type: 'string' } },
      ...REVISION_PROPERTY,
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, summaryFallbackModelIds, revision } = (input ?? {}) as { routerId?: string; summaryFallbackModelIds?: unknown; revision?: unknown }
    if (summaryFallbackModelIds === undefined) {
      return errorResult('Give summaryFallbackModelIds ([] clears the reserves). Nothing was changed.')
    }
    if (!Array.isArray(summaryFallbackModelIds) || summaryFallbackModelIds.some((id) => typeof id !== 'string' || id === '')) {
      return errorResult('summaryFallbackModelIds must be a list of model ids')
    }
    // The compactor is guarded by optimizers:manage on the route too: say so here, with the token scope that works, instead of a bare 403.
    if (!authCtx.permissions.includes('optimizers:manage')) {
      return errorResult(`Permission denied: optimizers:manage is also required to call ${setSummaryFallbackModelsTool.name} (the compactor is an optimizer). Nothing was changed. Create an MCP token that includes router:write and optimizers:manage (dashboard: Profile > Access tokens > New token; CLI: routerly token create <name> --for mcp --scope router:write,optimizers:manage)`)
    }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    const stale = revisionError(revision, resolved.router)
    if (stale) return stale
    const compactor = resolved.router.compactor
    if (!compactor) return errorResult('The router has no compactor configured, and this tool does not add one. Nothing was changed.')
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(resolved.router.id)}`, {
      body: { compactor: { ...compactor, summaryFallbackModelIds: [...new Set(summaryFallbackModelIds as string[])] }, revision },
    })
    if (res.status >= 400) return apiResult(res)
    const saved = res.body as RouterConfig
    return jsonResult({ routerId: resolved.router.id, summaryModelId: saved.compactor?.summaryModelId ?? null, summaryFallbackModelIds: saved.compactor?.summaryFallbackModelIds ?? [], revision: saved.revision })
  },
}

/**
 * set_model_kind: sets what a model is for (ROUT-1106) through PUT /api/models/:id with `kind`, so validation
 * (conflicts, decision providers), the catalog pin, the audit and the in-use warnings are the route's own.
 */
export const setModelKindTool: McpToolEntry = {
  name: 'set_model_kind',
  description:
    "Set the kind of a configured model: chat (serves chat requests), embedding (serves embedding requests, never chat) or decision (answers the routing decision questions). The catalog sync keeps the choice. A model in use by routers, profiles or experiments is still changed; warnings name them. A decision provider (TypeSafe) only accepts decision. Requires the 'model:write' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Model id (see list_models).' },
      kind: { type: 'string', enum: [...SELECTABLE_KINDS] },
    },
    required: ['id', 'kind'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'model:write',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { id, kind } = (input ?? {}) as { id?: unknown; kind?: unknown }
    if (typeof id !== 'string' || id.trim() === '') return errorResult('id must be a model id')
    const res = await api.request('PUT', `/api/models/${encodeURIComponent(id)}`, { body: { kind } })
    if (res.status >= 400) return apiResult(res)
    const body = res.body as { id: string; kind: string; warnings?: unknown[] }
    return jsonResult({ id: body.id, kind: body.kind, ...(body.warnings ? { warnings: body.warnings } : {}) })
  },
}

/**
 * set_model_thinking (ROUT-1324): the default reasoning of a model through PUT /api/models/:id, so the refusal of a value
 * the detection excludes (400 validation_failed), the catalog pin and the audit are the route's own. The existing
 * capabilities are kept: only the fields sent change; `null` clears one.
 */
export const setModelThinkingTool: McpToolEntry = {
  name: 'set_model_thinking',
  description:
    "Set the default reasoning of a model: thinking (on or off by default) and thinkingLevel (low, medium or high). Send only what changes; null clears a value. A model Ollama declares as not reasoning refuses thinking:true and any level; a level outside the detected ones is refused too (see detected and effective in get_model). The catalog sync keeps the choice. Requires the 'model:write' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Model id (see list_models).' },
      thinking: { type: ['boolean', 'null'], description: 'Reasoning on by default; null clears it.' },
      thinkingLevel: { type: ['string', 'null'], enum: [...THINKING_LEVELS, null], description: 'Default reasoning level; null clears it.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'model:write',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { id, thinking, thinkingLevel } = (input ?? {}) as { id?: unknown; thinking?: unknown; thinkingLevel?: unknown }
    if (typeof id !== 'string' || id.trim() === '') return errorResult('id must be a model id')
    if (thinking === undefined && thinkingLevel === undefined) return errorResult('send thinking, thinkingLevel or both')
    const path = `/api/models/${encodeURIComponent(id)}`
    // The stored values, not the clamped ones the API shows; a stored value the detection drops stays stored.
    const stored = ((await readConfig('instances')).find((i) => i.id === id)?.capabilities ?? {}) as Record<string, unknown>
    const next: Record<string, unknown> = { ...stored }
    for (const [k, v] of [['thinking', thinking], ['thinkingLevel', thinkingLevel]] as const) {
      if (v === undefined) continue
      if (v === null) delete next[k]
      else next[k] = v
    }
    const res = await api.request('PUT', path, { body: { capabilities: next } })
    if (res.status >= 400) return apiResult(res)
    const body = res.body as { id: string; effective: unknown; warnings?: unknown[] }
    return jsonResult({ id: body.id, effective: body.effective, ...(body.warnings ? { warnings: body.warnings } : {}) })
  },
}

/**
 * detect_model_reasoning (ROUT-1324): runs the Ollama reasoning probe again for one model (POST /api/models/:id/detect).
 * It stores what the server declares and never changes the model's own settings.
 */
export const detectModelReasoningTool: McpToolEntry = {
  name: 'detect_model_reasoning',
  description:
    "Ask Ollama again whether a model reasons (and its levels) and store the answer as detected. Only for models of an Ollama connection that is enabled. Never changes the default reasoning set with set_model_thinking. When Ollama does not answer, the reason is returned (offline, timeout, unauthorized, not_found, bad_response) and the previous detected value is kept. Requires the 'model:write' permission.",
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', description: 'Model id (see list_models).' } },
    required: ['id'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'model:write',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { id } = (input ?? {}) as { id?: unknown }
    if (typeof id !== 'string' || id.trim() === '') return errorResult('id must be a model id')
    const res = await api.request('POST', `/api/models/${encodeURIComponent(id)}/detect`)
    return res.status >= 400 ? apiResult(res) : jsonResult(res.body)
  },
}

/**
 * set_model_price_schedule (ROUT-1326): time-of-day price windows of a model through PUT /api/models/:id with
 * `pricingSchedule`, so validation (overlaps, timezone, tiers), the catalog pin and the audit are the route's.
 * null or [] removes the windows (the base price applies again).
 */
const WINDOW_TIER = {
  type: 'object',
  properties: {
    metric: { type: 'string', enum: ['context_tokens'] },
    above: { type: 'number' },
    inputPerMillion: { type: 'number' },
    outputPerMillion: { type: 'number' },
    cachePerMillion: { type: 'number' },
  },
  required: ['metric', 'above', 'inputPerMillion', 'outputPerMillion'],
} as const
export const setModelPriceScheduleTool: McpToolEntry = {
  name: 'set_model_price_schedule',
  description:
    "Set or remove the time-of-day price windows of a configured model (the price depends on the hour and the weekday). Each window: from/to as HH:MM ('24:00' allowed for to), IANA timezone, optional days (mon..sun, default every day), input/output prices per million tokens, optional cache prices and pricingTiers. Windows must not overlap. schedule null or [] removes them. The catalog sync keeps the choice. Requires the 'model:write' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Model id (see list_models).' },
      schedule: {
        type: ['array', 'null'],
        items: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            days: { type: 'array', items: { type: 'string', enum: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] } },
            from: { type: 'string', description: 'HH:MM' },
            to: { type: 'string', description: 'HH:MM or 24:00' },
            timezone: { type: 'string', description: 'IANA timezone, e.g. Europe/Rome' },
            inputPerMillion: { type: 'number' },
            outputPerMillion: { type: 'number' },
            cachePerMillion: { type: 'number' },
            cacheWritePerMillion: { type: 'number' },
            pricingTiers: { type: 'array', items: WINDOW_TIER },
          },
          required: ['from', 'to', 'timezone', 'inputPerMillion', 'outputPerMillion'],
        },
      },
    },
    required: ['id', 'schedule'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'model:write',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { id, schedule } = (input ?? {}) as { id?: unknown; schedule?: unknown }
    if (typeof id !== 'string' || id.trim() === '') return errorResult('id must be a model id')
    if (schedule !== null && !Array.isArray(schedule)) return errorResult('schedule must be an array of price windows, or null to remove them')
    const res = await api.request('PUT', `/api/models/${encodeURIComponent(id)}`, { body: { pricingSchedule: schedule ?? [] } })
    if (res.status >= 400) return apiResult(res)
    const body = res.body as { id: string; cost?: { pricingSchedule?: unknown }; currentPrice?: unknown; warnings?: unknown[] }
    return jsonResult({
      id: body.id,
      pricingSchedule: body.cost?.pricingSchedule ?? [],
      ...(body.currentPrice ? { currentPrice: body.currentPrice } : {}),
      ...(body.warnings ? { warnings: body.warnings } : {}),
    })
  },
}

/** The router fields update_router_config writes (ROUT-1235): nothing else reaches PUT /api/routers/:id. */
const ROUTER_CONFIG_FIELDS = [
  'models', 'routingModelId', 'fallbackRoutingModelIds', 'policies', 'keepModelInToolLoop', 'quotaPriority', 'reasoningOutput',
  'optimizersEnabled', 'optimizers', 'compactor', 'callConfig',
] as const

/** What the written router does not apply, because a profile or a switch takes precedence (the saved values stay). */
function routerConfigNotices(sent: Record<string, unknown>, router: RouterConfig): string[] {
  const notices: string[] = []
  const routingProfile = router.routingProfileId ?? router.profileId
  const routingFields = (['policies', 'callConfig'] as const).filter((f) => f in sent)
  if (routingProfile && routingFields.length) {
    notices.push(`${routingFields.join(', ')}: saved, but the router uses routing profile ${routingProfile}, whose policies and call settings apply. Unlink the profile (set_router_profiles, or the router page) to use the router's own.`)
  }
  if ('optimizers' in sent && router.optimizerProfileId !== undefined) {
    notices.push(router.optimizerProfileId === null
      ? 'optimizers: saved, but the router is set to no optimizer profile, so no optimizer step runs.'
      : `optimizers: saved, but the router uses optimizer profile ${router.optimizerProfileId}, whose steps apply.`)
  }
  if ('optimizers' in sent && router.optimizers && router.optimizersEnabled !== true) {
    notices.push('optimizers: saved, but optimizersEnabled is off, so no optimizer step runs.')
  }
  if ('compactor' in sent && router.compactor && router.compactor.enabled !== true) {
    notices.push('compactor: saved with enabled false, so it does not run.')
  }
  return notices
}

/**
 * update_router_config (ROUT-1235): the routing and optimization fields of a router through PUT /api/routers/:id, so
 * validation (errors with fields), permissions (optimizers:manage for optimizers, optimizersEnabled, compactor), the
 * revision check and the audit entry are the route's. Replaces toggle_model, whose flag routing never read.
 */
export const updateRouterConfigTool: McpToolEntry = {
  name: 'update_router_config',
  description:
    "Change the configuration of one router: models ([{ modelId, prompt? }] in routing order, the whole list; a row without prompt removes its saved prompt), routingModelId, fallbackRoutingModelIds, policies (the whole list, each { type, enabled, config } with the policy parameters in config), keepModelInToolLoop, quotaPriority, reasoningOutput ('standard' gives the model's reasoning back in each endpoint's standard field, 'hide' keeps it out of chat answers; absent leaves the provider's answer as is), optimizersEnabled, optimizers, compactor, callConfig. Only the fields given change; null removes optimizers, compactor, callConfig, routingModelId, fallbackRoutingModelIds, policies, keepModelInToolLoop, quotaPriority or reasoningOutput. Same validation and errors as PUT /api/routers/:id. Answers the router as get_router_config, warnings, changeId (the entry to pass to revert_config_change; null when nothing changed) and notices: fields saved but not applied because a routing or optimizer profile or a switch takes precedence. Requires the 'router:write' permission; optimizers, optimizersEnabled and compactor also require 'optimizers:manage', and without it nothing is written.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      models: {
        type: 'array',
        items: { type: 'object', properties: { modelId: { type: 'string' }, prompt: { type: 'string' } }, required: ['modelId'], additionalProperties: false },
      },
      routingModelId: { type: ['string', 'null'] },
      fallbackRoutingModelIds: { type: ['array', 'null'], items: { type: 'string' } },
      policies: {
        type: ['array', 'null'],
        items: { type: 'object', properties: { type: { type: 'string' }, enabled: { type: 'boolean' }, config: { type: 'object' } }, required: ['type', 'enabled'] },
      },
      keepModelInToolLoop: { type: ['boolean', 'null'] },
      reasoningOutput: { enum: ['standard', 'hide', null] },
      quotaPriority: { type: ['boolean', 'null'] },
      optimizersEnabled: { type: 'boolean' },
      optimizers: { type: ['object', 'null'] },
      compactor: { type: ['object', 'null'] },
      callConfig: { type: ['object', 'null'] },
      ...REVISION_PROPERTY,
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const args = (input ?? {}) as Record<string, unknown>
    const allowed: readonly string[] = [...ROUTER_CONFIG_FIELDS, 'routerId', 'revision']
    const unknown = Object.keys(args).filter((k) => !allowed.includes(k))
    if (unknown.length) return errorResult(`Unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Allowed: ${ROUTER_CONFIG_FIELDS.join(', ')}. Nothing was changed.`)
    const body: Record<string, unknown> = {}
    for (const f of ROUTER_CONFIG_FIELDS) if (args[f] !== undefined) body[f] = args[f]
    if (Object.keys(body).length === 0) return errorResult(`Give at least one of ${ROUTER_CONFIG_FIELDS.join(', ')}. Nothing was changed.`)
    if (args.routerId !== undefined && typeof args.routerId !== 'string') return errorResult('routerId must be a router id or name')
    const resolved = resolveRouter(authCtx, args.routerId as string | undefined)
    if ('error' in resolved) return resolved.error
    const stale = revisionError(args.revision, resolved.router)
    if (stale) return stale
    // The route checks the revision again inside its lock, on the fresh router.
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(resolved.router.id)}`, { body: { ...body, revision: args.revision } })
    if (res.status >= 400) return apiResult(res)
    // Same view as get_router_config: the deprecated allow* aliases stay on the API only (ROUT-1149).
    const { warnings, changeId, allowCacheRewrites: _cache, allowCostlierModels: _costlier, ...router } = res.body as RouterConfig & LegacyRouterSwitches & { warnings?: string[]; changeId?: string }
    return jsonResult({ router, warnings: warnings ?? [], changeId: changeId ?? null, notices: routerConfigNotices(body, router) })
  },
}

/**
 * set_profile_policy: the MCP twin of `routerly profiles policy enable|disable` (ROUT-1216).
 * Reads the profile through GET /api/profiles/:id, refuses built-ins and non-routing profiles
 * BEFORE writing (the API's 409 immutable_builtin_profile stays the authority for direct API
 * calls), then saves through PATCH /api/profiles/:id with the whole policies list, so the
 * route's own validation, version bump, audit and undo are the ones in force. The optional
 * config is checked with the same shared validators as the API and the CLI, per field, before
 * any write. Requires the 'profiles:manage' permission.
 */
export const setProfilePolicyTool: McpToolEntry = {
  name: 'set_profile_policy',
  description:
    "Enable or disable one routing policy of a routing profile: type (the policy), enabled (true switches it on, false off), config (optional settings, checked with the same validators as the API for inertia, window-pacing and quota-throttle; replaces the stored config when given). An enabled inertia policy needs config.mode (always or savings), checked on the entry as it will be written: enabling a stored inertia without mode needs a config with the mode. Enabling adds the policy when missing or turns it on keeping its config when no config is given; disabling keeps the stored config. Built-in profiles cannot be changed: clone one first (CLI: routerly profiles clone). Refused without changes for an unknown policy type, a profile that is not a routing profile, or a policy that is not configured (when disabling). Requires the 'profiles:manage' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      profileId: { type: 'string', description: 'Profile id (see list_profiles).' },
      type: { type: 'string', enum: [...ROUTING_POLICY_TYPES], description: 'Policy type.' },
      enabled: { type: 'boolean', description: 'true to enable the policy, false to disable it.' },
      config: { type: 'object', description: 'Optional policy settings (inertia: mode, required when enabled; window-pacing: gain, nearReset, nearResetBoost, minElapsed, kinds; quota-throttle: dayCap, nightCap, weekendCap, weeklyCap, soft, hard, rateControl, rmax, rateFloor, floorMargin, lookbackSession, lookbackLong, minSpan, holdUp, nightStart, nightEnd, timezone, kinds). Replaces the stored config when given.' },
    },
    required: ['profileId', 'type', 'enabled'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'profiles:manage',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { profileId, type, enabled, config } = (input ?? {}) as { profileId?: unknown; type?: unknown; enabled?: unknown; config?: unknown }
    if (typeof profileId !== 'string' || profileId.trim() === '') return errorResult('profileId must be a profile id')
    if (typeof type !== 'string' || !(ROUTING_POLICY_TYPES as readonly string[]).includes(type)) {
      return errorResult(`Unknown policy type "${String(type)}". Valid: ${ROUTING_POLICY_TYPES.join(', ')}. Nothing was changed.`)
    }
    if (typeof enabled !== 'boolean') return errorResult('enabled must be true or false. Nothing was changed.')
    if (config !== undefined && (config === null || typeof config !== 'object' || Array.isArray(config))) {
      return errorResult('config must be an object. Nothing was changed.')
    }
    const configError = (issues: { path: string; message: string }[]) =>
      errorResult(`Invalid policy config: ${issues.map(i => `${i.path ? `config.${i.path}` : 'config'}: ${i.message}`).join('; ')}. Nothing was changed.`)
    if (config !== undefined) {
      const issues = policyConfigIssues(type, config)
      if (issues && issues.length > 0) return configError(issues)
    }
    const got = await api.request('GET', `/api/profiles/${encodeURIComponent(profileId)}`)
    if (got.status === 404) return errorResult(`404 profile_not_found: Profile not found ("${profileId}"). Nothing was changed.`)
    if (got.status >= 400) return apiResult(got)
    const profile = got.body as RoutingProfile
    if (profile.kind !== 'routing') {
      return errorResult(`Policies apply to routing profiles only; "${profileId}" has kind ${profile.kind}. Nothing was changed.`)
    }
    if (profile.builtin) {
      return errorResult(`Profile "${profileId}" is a built-in profile and cannot be changed. Clone it first (CLI: routerly profiles clone ${profileId} --label "<name>"). Nothing was changed.`)
    }
    const policies = [...(profile.policies ?? [])]
    const index = policies.findIndex(p => p.type === type)
    if (!enabled) {
      if (index === -1) return errorResult(`Policy "${type}" is not configured for profile "${profileId}". Nothing was changed.`)
      policies[index] = { ...policies[index]!, enabled: false }
    } else if (index === -1) {
      policies.push({ type: type as RoutingPolicy['type'], enabled: true, ...(config !== undefined ? { config } : {}) })
    } else {
      policies[index] = { ...policies[index]!, enabled: true, ...(config !== undefined ? { config } : {}) }
    }
    // inertia: the entry as it will be written, after the merge with the stored one (ROUT-1270: mode required when enabled).
    const merged = policies.find(p => p.type === 'inertia')
    if (type === 'inertia' && merged) {
      const issues = inertiaPolicyIssues(merged)
      if (issues.length > 0) return configError(issues)
    }
    const res = await api.request('PATCH', `/api/profiles/${encodeURIComponent(profileId)}`, { body: { policies } })
    if (res.status >= 400) return apiResult(res)
    const saved = res.body as RoutingProfile
    return jsonResult({ profileId: saved.id, version: saved.version, policies: saved.policies })
  },
}

const PROFILE_KINDS = ['routing', 'optimizer', 'security'] as const
const CUSTOM_MODE = { type: 'object', properties: { mode: { type: 'string', enum: ['custom'] } }, required: ['mode'], additionalProperties: false } as const

/**
 * set_router_profiles (ROUT-1236): which routing, optimizer and security profile a router uses, through
 * PUT /api/routers/:id/profiles, so the profile check, permission, revision, audit and undo are the route's.
 */
export const setRouterProfilesTool: McpToolEntry = {
  name: 'set_router_profiles',
  description:
    "Choose the profiles of one router: routing, optimizer, security. Each takes a profile id (list_profiles) to use that profile, { mode: 'custom' } to go back to the router's own settings, or null (optimizer and security only) for no profile at all. Only the kinds given change; the router's own settings are kept either way. Answers the router as the API does, changeId (the entry to pass to revert_config_change; null when nothing changed) and notices: with a routing profile assigned, the router's own policies and call settings no longer apply. Same validation and errors as PUT /api/routers/:id/profiles. Requires the 'router:write' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      routing: { anyOf: [{ type: 'string' }, CUSTOM_MODE], description: "Routing profile id, or { mode: 'custom' } for the router's own policies." },
      optimizer: { anyOf: [{ type: 'string' }, { type: 'null' }, CUSTOM_MODE], description: "Optimizer profile id, null for none, or { mode: 'custom' }." },
      security: { anyOf: [{ type: 'string' }, { type: 'null' }, CUSTOM_MODE], description: "Security profile id, null for none, or { mode: 'custom' }." },
      ...REVISION_PROPERTY,
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const args = (input ?? {}) as Record<string, unknown>
    const unknown = Object.keys(args).filter((k) => ![...PROFILE_KINDS, 'routerId', 'revision'].includes(k))
    if (unknown.length) return errorResult(`Unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Allowed: ${PROFILE_KINDS.join(', ')}. Nothing was changed.`)
    const body: Record<string, unknown> = {}
    for (const k of PROFILE_KINDS) if (args[k] !== undefined) body[k] = args[k]
    if (Object.keys(body).length === 0) return errorResult(`Give at least one of ${PROFILE_KINDS.join(', ')}. Nothing was changed.`)
    if (args.routerId !== undefined && typeof args.routerId !== 'string') return errorResult('routerId must be a router id or name')
    const resolved = resolveRouter(authCtx, args.routerId as string | undefined)
    if ('error' in resolved) return resolved.error
    const stale = revisionError(args.revision, resolved.router)
    if (stale) return stale
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(resolved.router.id)}/profiles`, { body: { ...body, revision: args.revision } })
    const missing = res.body as { error?: string; kind?: string } | null
    if (res.status === 404 && missing?.error === 'profile_not_found') {
      return errorResult(`404 profile_not_found: Profile not found (${missing.kind}: no ${missing.kind} profile "${String(body[missing.kind!])}"). Nothing was changed.`)
    }
    if (res.status >= 400) return apiResult(res)
    const { changeId, allowCacheRewrites: _cache, allowCostlierModels: _costlier, ...router } = res.body as RouterConfig & LegacyRouterSwitches & { changeId?: string }
    const notices = typeof body.routing === 'string'
      ? [`The router uses routing profile ${body.routing}: its policies and call settings apply, not the router's own (kept, and in force again with routing: { mode: 'custom' }).`]
      : []
    return jsonResult({ router, changeId: changeId ?? null, notices })
  },
}

/** The profile fields update_profile writes (ROUT-1236), the union of the PATCH schemas of the three kinds. */
const PROFILE_FIELDS = [
  'label', 'policies', 'selector', 'fallbackStrategy', 'callConfig', 'privacyRequirements', 'rankingAlgorithm',
  'rankingDecision', 'traceContent', 'optimizers', 'guardrails', 'pii',
] as const

/**
 * update_profile (ROUT-1236): the fields of one profile through PATCH /api/profiles/:id, so the per-kind validation
 * (errors with fields), the built-in refusal, trace:capture for traceContent, the version bump, audit and undo are the route's.
 */
export const updateProfileTool: McpToolEntry = {
  name: 'update_profile',
  description:
    "Change the fields of one profile you created (built-in profiles cannot be changed: clone one first). Routing profiles: label, policies (the whole list, each { type, enabled, config }), selector, fallbackStrategy, callConfig, privacyRequirements, rankingAlgorithm, rankingDecision, traceContent. Optimizer profiles: label, optimizers. Security profiles: label, guardrails, pii. Only the fields given change; null removes fallbackStrategy, callConfig, privacyRequirements, rankingAlgorithm, rankingDecision or traceContent. A field of another kind is an error. Same validation and errors as PATCH /api/profiles/:id. Answers the saved profile as get_profile and changeId (the entry to pass to revert_config_change; null when nothing changed). Requires the 'profiles:manage' permission; changing traceContent also requires 'trace:capture', and without it nothing is written.",
  inputSchema: {
    type: 'object',
    properties: {
      profileId: { type: 'string', description: 'Profile id (see list_profiles).' },
      label: { type: 'string' },
      policies: { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, enabled: { type: 'boolean' }, config: { type: 'object' } }, required: ['type', 'enabled'] } },
      selector: { type: 'string' },
      fallbackStrategy: { type: ['string', 'null'], enum: ['next-best', 'retry-after-cooldown', 'abort', null] },
      callConfig: { type: ['object', 'null'] },
      privacyRequirements: { type: ['object', 'null'] },
      rankingAlgorithm: { type: ['string', 'null'] },
      rankingDecision: { type: ['object', 'null'] },
      traceContent: { type: ['boolean', 'null'] },
      optimizers: { type: 'object' },
      guardrails: { type: 'object' },
      pii: { type: 'object' },
    },
    required: ['profileId'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'profiles:manage',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const args = (input ?? {}) as Record<string, unknown>
    const unknown = Object.keys(args).filter((k) => !([...PROFILE_FIELDS, 'profileId'] as string[]).includes(k))
    if (unknown.length) return errorResult(`Unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Allowed: ${PROFILE_FIELDS.join(', ')}. Nothing was changed.`)
    const { profileId } = args
    if (typeof profileId !== 'string' || profileId.trim() === '') return errorResult('profileId must be a profile id (see list_profiles). Nothing was changed.')
    const body: Record<string, unknown> = {}
    for (const f of PROFILE_FIELDS) if (args[f] !== undefined) body[f] = args[f]
    if (Object.keys(body).length === 0) return errorResult(`Give at least one of ${PROFILE_FIELDS.join(', ')}. Nothing was changed.`)
    const res = await api.request('PATCH', `/api/profiles/${encodeURIComponent(profileId)}`, { body })
    if (res.status === 404) return errorResult(`404 profile_not_found: Profile not found ("${profileId}"). Nothing was changed.`)
    if (res.status === 409 && (res.body as { error?: string } | null)?.error === 'immutable_builtin_profile') {
      return errorResult(`409 immutable_builtin_profile: "${profileId}" is a built-in profile and cannot be changed. Clone it first (CLI: routerly profiles clone ${profileId} --label "<name>"). Nothing was changed.`)
    }
    if (res.status >= 400) return apiResult(res)
    const { changeId, ...profile } = res.body as RoutingProfile & { changeId?: string }
    return jsonResult({ profile, changeId: changeId ?? null })
  },
}
