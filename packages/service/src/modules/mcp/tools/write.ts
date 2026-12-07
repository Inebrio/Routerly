import { randomBytes } from 'node:crypto'
import { v4 as uuidv4 } from 'uuid'
import { SELECTABLE_KINDS, type ProviderConnection, type RouterConfig, type RouterToken } from '@routerly/shared'
import { CONFIG_STORE } from '../../../core/tokens.js'
import { readConfig, updateConfig } from '../../config/loader.js'
import type { McpToolEntry } from '../registry.js'
import { llmRoutingModels, LLM_ROUTING_TIMEOUT_MAX_MS, LLM_ROUTING_TIMEOUT_MIN_MS } from '../../routing/llm-routing-models.js'
import { connectionView } from './connection-view.js'
import { apiResult, errorResult, jsonResult, resolveRouter, ROUTER_ID_PROPERTY } from './context.js'

/**
 * create_router_token: mint a new router token on an accessible router and
 * persist it, reusing the exact shape of POST /api/routers/:id/tokens (plaintext
 * token in routers.json by design; file permissions protect it, this is NOT a
 * hashed bearer path). The raw token is NEVER returned: the result carries only
 * id/tokenSnippet/createdAt/scopes, so an MCP client cannot exfiltrate the secret.
 * The raw token remains retrievable through the existing CLI/dashboard token flow.
 */
export const createRouterTokenTool: McpToolEntry = {
  name: 'create_router_token',
  description:
    "Create a new API token on a router. Returns the token id, snippet, creation time, and scopes only; the raw token is never returned (retrieve it via the CLI or dashboard token flow). Requires the 'token:write' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      scopes: { type: 'array', items: { type: 'string' } },
      labels: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'token:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx) {
    const { routerId, scopes, labels } = (input ?? {}) as {
      routerId?: string
      scopes?: string[]
      labels?: string[]
    }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error

    const rawToken = `sk-rt-${randomBytes(32).toString('hex')}`
    const newToken: RouterToken = {
      id: uuidv4(),
      token: rawToken,
      tokenSnippet: rawToken.substring(0, 10),
      createdAt: new Date().toISOString(),
      ...(scopes ? { scopes } : {}),
      ...(labels ? { labels } : {}),
    }

    // updateConfig holds the file lock across read+mutate+write, so concurrent
    // calls cannot overwrite each other's addition.
    let notFound = false
    await updateConfig('routers', (routers) => {
      const index = routers.findIndex((p) => p.id === resolved.router.id)
      if (index === -1) {
        notFound = true
        return routers
      }
      const next = [...routers]
      next[index] = { ...routers[index]!, tokens: [...(routers[index]!.tokens ?? []), newToken] }
      return next
    })
    if (notFound) return errorResult('Router not found')

    // Build the result with ONLY the four allowed keys; the raw token is omitted
    // entirely (never set to undefined, which can round-trip through JSON).
    return jsonResult({
      id: newToken.id,
      tokenSnippet: newToken.tokenSnippet,
      createdAt: newToken.createdAt,
      scopes: scopes ?? [],
    })
  },
}

/**
 * toggle_model: flip the `enabled` flag on one of an accessible router's model
 * refs and persist it (read-modify-write on routers.json, same as
 * create_router_token). The flag is genuinely stored on RouterModelRef but is
 * NOT yet consumed by the routing engine, so toggling it is currently inert at
 * request time until a later plan wires routing to honor it. Absent flag is
 * treated as `true`, so the first toggle disables the model.
 */
export const toggleModelTool: McpToolEntry = {
  name: 'toggle_model',
  description:
    "Enable or disable one of a router's model refs (flips its `enabled` flag). The flag is persisted but not yet honored by the routing engine. Requires the 'router:write' permission.",
  inputSchema: {
    type: 'object',
    properties: { ...ROUTER_ID_PROPERTY, modelId: { type: 'string' } },
    required: ['modelId'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx) {
    const { routerId, modelId } = (input ?? {}) as { routerId?: string; modelId?: string }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error

    let error: string | undefined
    let enabled = false
    await updateConfig('routers', (routers) => {
      const index = routers.findIndex((p) => p.id === resolved.router.id)
      if (index === -1) {
        error = 'Router not found'
        return routers
      }
      const router = routers[index]!
      const ref = router.models.find((m) => m.modelId === modelId)
      if (!ref) {
        error = `Model not found in router: ${String(modelId)}`
        return routers
      }
      enabled = !(ref.enabled ?? true)
      const next = [...routers]
      next[index] = {
        ...router,
        models: router.models.map((m) => (m === ref ? { ...m, enabled } : m)),
      }
      return next
    })
    if (error) return errorResult(error)

    return jsonResult({ modelId, enabled })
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
    },
    required: ['modelIds'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx) {
    const { routerId, modelIds } = (input ?? {}) as { routerId?: string; modelIds?: unknown }
    if (!Array.isArray(modelIds) || !modelIds.every((id) => typeof id === 'string')) {
      return errorResult('modelIds must be an array of model ids')
    }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error

    let error: string | undefined
    let ordered: { modelId: string; prompt?: string }[] = []
    await updateConfig('routers', (routers) => {
      const index = routers.findIndex((p) => p.id === resolved.router.id)
      if (index === -1) {
        error = 'Router not found'
        return routers
      }
      const router = routers[index]!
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
        error = `modelIds must list every model of the router exactly once (${parts.join('; ')}). Nothing was changed.`
        return routers
      }
      // Whole rows move; only their order changes.
      const rows = wanted.map((id) => current.find((m) => m.modelId === id)!)
      ordered = rows.map((m) => ({ modelId: m.modelId, ...(m.prompt ? { prompt: m.prompt } : {}) }))
      const next = [...routers]
      next[index] = { ...router, models: rows }
      return next
    })
    if (error) return errorResult(error)

    return jsonResult({ routerId: resolved.router.id, models: ordered })
  },
}

/**
 * set_router_quota_last_resort: sets the router's `quotaLastResort` flag (ROUT-1059), the same write as
 * PUT /api/routers/:id. Only kind `router` routes models, so other kinds are refused. Absent stays absent
 * until somebody writes it; this tool always writes a boolean.
 */
export const setRouterQuotaLastResortTool: McpToolEntry = {
  name: 'set_router_quota_last_resort',
  description:
    "Set whether a router sends quota-based models (subscriptions, declared quota windows) last. Only routers of kind router. Requires the 'router:write' permission.",
  inputSchema: {
    type: 'object',
    properties: { ...ROUTER_ID_PROPERTY, enabled: { type: 'boolean' } },
    required: ['enabled'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx) {
    const { routerId, enabled } = (input ?? {}) as { routerId?: string; enabled?: unknown }
    if (typeof enabled !== 'boolean') return errorResult('enabled must be a boolean')
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error

    let error: string | undefined
    await updateConfig('routers', (routers) => {
      const index = routers.findIndex((p) => p.id === resolved.router.id)
      if (index === -1) {
        error = 'Router not found'
        return routers
      }
      const router = routers[index]!
      if ((router.kind ?? 'router') !== 'router') {
        error = 'quotaLastResort only applies to routers of kind router'
        return routers
      }
      const next = [...routers]
      next[index] = { ...router, quotaLastResort: enabled }
      return next
    })
    if (error) return errorResult(error)

    return jsonResult({ routerId: resolved.router.id, quotaLastResort: enabled })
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
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, enabled, tokensPerHour, clear } = (input ?? {}) as {
      routerId?: string; enabled?: unknown; tokensPerHour?: unknown; clear?: unknown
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
    if ((router.kind ?? 'router') !== 'router') return errorResult('quotaConsumptionAlert only applies to routers of kind router. Nothing was changed.')
    const saved = router.quotaConsumptionAlert
    const threshold = tokensPerHour ?? saved?.tokensPerHour
    if (clear !== true && threshold === undefined) {
      return errorResult('tokensPerHour is required: this router has no saved threshold. Nothing was changed.')
    }
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(router.id)}`, {
      body: { quotaConsumptionAlert: clear === true ? null : { tokensPerHour: threshold, enabled: enabled ?? saved?.enabled === true } },
    })
    if (res.status >= 400) return apiResult(res)
    return jsonResult({ routerId: router.id, quotaConsumptionAlert: (res.body as RouterConfig).quotaConsumptionAlert ?? null })
  },
}

/** set_router_cache_settings: the two cache inhibitions of a router (ROUT-1070) through PUT /api/routers/:id. */
export const setRouterCacheSettingsTool: McpToolEntry = {
  name: 'set_router_cache_settings',
  description:
    "Inhibit or allow again two things on a router: inhibitCacheRewrites (optimizers and compactor keep the cached prefix as sent; rewriting a cached prefix makes the provider write the whole context again, at 1.25x the input price) and inhibitCostlierModels (the requested model is a price ceiling; it acts only on routers of kind router). A value not given is kept. Requires the 'router:write' permission; inhibitCacheRewrites also requires 'optimizers:manage', and without it nothing is written.",
  inputSchema: {
    type: 'object',
    properties: { ...ROUTER_ID_PROPERTY, inhibitCacheRewrites: { type: 'boolean' }, inhibitCostlierModels: { type: 'boolean' } },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, inhibitCacheRewrites, inhibitCostlierModels } = (input ?? {}) as {
      routerId?: string; inhibitCacheRewrites?: unknown; inhibitCostlierModels?: unknown
    }
    if (inhibitCacheRewrites === undefined && inhibitCostlierModels === undefined) {
      return errorResult('Give inhibitCacheRewrites and/or inhibitCostlierModels. Nothing was changed.')
    }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    // No GET first: a token scoped to router:write alone can still write. Type and permission are the route's.
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(resolved.router.id)}`, {
      body: { inhibitCacheRewrites, inhibitCostlierModels },
    })
    if (res.status >= 400) return apiResult(res)
    const saved = res.body as RouterConfig
    return jsonResult({ routerId: saved.id, inhibitCacheRewrites: saved.inhibitCacheRewrites, inhibitCostlierModels: saved.inhibitCostlierModels })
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
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, model, fallbackModelIds, timeoutMs } = (input ?? {}) as {
      routerId?: string; model?: unknown; fallbackModelIds?: unknown; timeoutMs?: unknown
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
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(router.id)}`, { body: { policies } })
    if (res.status >= 400) return apiResult(res)
    const saved = res.body as RouterConfig
    const llm = llmRoutingModels((saved.policies ?? []).find((p) => p.type === 'llm')?.config, saved)
    return jsonResult({ routerId: saved.id, enabled: policy.enabled, model: llm.model, fallbackModelIds: llm.fallbackModelIds, timeoutMs: llm.timeoutMs, source: llm.source })
  },
}

/**
 * set_summary_fallback_models (ROUT-1042): the ordered reserves of the compactor's LLM summary through
 * PUT /api/routers/:id, so validation (known models, no repeats), permission and audit are the route's.
 * It never creates a compactor and never touches the summary model itself.
 */
export const setSummaryFallbackModelsTool: McpToolEntry = {
  name: 'set_summary_fallback_models',
  description:
    "Set the ordered reserve models of the compactor's LLM summary on a router: when the summary model fails, times out or answers nothing usable, the reserves are tried in order. summaryFallbackModelIds is the full ordered list ([] clears the reserves); the summary model itself is not changed and a value not given is kept by definition (the tool writes one field). Works on the compactor the router already has; refused when the router has no compactor, and this tool does not add one. Requires both 'router:write' and 'optimizers:manage' (the compactor is an optimizer); without either nothing is written.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      summaryFallbackModelIds: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'router:write',
  requires: CONFIG_STORE,
  async handler(input, authCtx, api) {
    const { routerId, summaryFallbackModelIds } = (input ?? {}) as { routerId?: string; summaryFallbackModelIds?: unknown }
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
    const compactor = resolved.router.compactor
    if (!compactor) return errorResult('The router has no compactor configured, and this tool does not add one. Nothing was changed.')
    const res = await api.request('PUT', `/api/routers/${encodeURIComponent(resolved.router.id)}`, {
      body: { compactor: { ...compactor, summaryFallbackModelIds: [...new Set(summaryFallbackModelIds as string[])] } },
    })
    if (res.status >= 400) return apiResult(res)
    const saved = (res.body as RouterConfig).compactor
    return jsonResult({ routerId: resolved.router.id, summaryModelId: saved?.summaryModelId ?? null, summaryFallbackModelIds: saved?.summaryFallbackModelIds ?? [] })
  },
}

/**
 * set_model_kind: sets what a model is for (ROUT-1106) through PUT /api/models/:id with `kind`, so validation
 * (conflicts, decision providers), the catalog pin, the audit and the in-use warnings are the route's own.
 */
export const setModelKindTool: McpToolEntry = {
  name: 'set_model_kind',
  description:
    "Set the kind of a configured model: chat (serves chat requests), embedding (serves /v1/embeddings) or decision (answers the routing decision questions). The catalog sync keeps the choice. A model in use by routers, profiles or experiments is still changed; warnings name them. A decision provider (TypeSafe) only accepts decision. Requires the 'model:write' permission.",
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
