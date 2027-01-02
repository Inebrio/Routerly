import { cacheTotals, effectiveReasoning, USAGE_GROUP_BY, currentPrice, isSubscriptionModel } from '@routerly/shared'
import { cacheSwitchSummary } from '../../usage/cacheSwitch.js'
import type { ChatCompletionRequest, ExperimentConfig, McpManagementApi } from '@routerly/shared'
import {
  CATALOG,
  ROUTER,
  USAGE_TRACKER,
  BUDGET,
  OBSERVABILITY,
  CONFIG_STORE,
} from '../../../core/tokens.js'
import { isModelRoutable, modelStatus, servingKind, SELECTABLE_KINDS, callConfigInactiveReason, activeCompactor, isDecisionModel, modelHasPromptCache, optimizerCacheMode, AUXILIARY_FILTERS, AUXILIARY_KINDS, isAuxiliaryFilter, matchesAuxiliary, countAuxiliary } from '@routerly/shared'
import type { PromotionGuardTrace } from '@routerly/shared'
import { COSTLIER_EXCLUDED } from '../../routing/promotion-guard.js'
import type { EffectiveModel, ModelCapabilities, ProviderConnection, RouterConfig } from '@routerly/shared'
import { listEffectiveModelsIncludingDisabled } from '../../provider/list-effective.js'
import { applyProfiles, resolveRoutingProfile } from '../../routing/profiles/store.js'
import { previewOptimizerCache } from '../../optimizers/prompt-cache.js'
import { routeRequest, type RouteResult } from '../../routing/router.js'
import { attachConversationTurn, beginConversationTurn } from '../../routing/conversationCache.js'
import { auxiliaryRuleOf } from '../../routing/auxiliary-request.js'
import { scoreOrchestratorCandidates } from '../../routing/orchestrate.js'
import { resolveRankingAlgorithm } from '../../routing/ranking/index.js'
import { readConfig } from '../../config/loader.js'
import { loadEffectiveModel } from '../../reverse-proxy/execute.js'
import { testModelConfig, classifyTestError } from '../../provider/model-test.js'
import { routerRevision } from '../../api/revision.js'
import { resolveQuotaPrice } from '../../routing/quota-price.js'
import { estimateInputTokens } from '../../routing/request-content.js'
import { previewCompactorDecision } from '../../compactor/preview.js'
import { readUsageRecords } from '../../usage/usageStore.js'
import { withBilling } from '../../usage/billing.js'
import { buildCallSummary } from '../../usage/call-summary.js'
import { computeModelHealth } from '../../resilience/model-health.js'
import { getLimitUsageSnapshot } from '../../budget/budget.js'
import { getMetricsSnapshot, percentile } from '../../observability/metrics-snapshot.js'
import type { McpToolEntry } from '../registry.js'
import type { ResilienceStore } from '@routerly/shared'
import { getResilienceStore } from '../../resilience/index.js'
import { ProviderLimitPausedError, providerPauseMessage, retryAfterSeconds } from '../../resilience/provider-pause.js'

/**
 * The live resilience state, read-only, for a preview (ROUT-1089): cooled-down models are left out as on a real
 * request, but no half-open probe is spent (a breaker in probe stays demoted) and nothing is recorded.
 * Undefined where the service store does not run (stdio): nothing is filtered.
 */
function previewResilienceStore(): ResilienceStore | undefined {
  const live = getResilienceStore()
  if (!live) return undefined
  return {
    snapshot: () => live.snapshot(),
    isAvailable: (key) => live.isAvailable(key),
    tryProbe: () => false,
    record: () => {},
    recordSuccess: () => {},
    reset: () => {},
    clearCooldown: () => false,
  }
}
import { apiResult, errorResult, jsonResult, resolveRouter, ROUTER_ID_PROPERTY } from './context.js'
import { badInstant, csv } from './requests.js'
import { knownCost, subscriptionFields, unknownCostCalls, unknownTokenCalls, unpricedCalls } from '../../usage/timeline.js'

/** Same status as the CLI (`unavailable` carries its reason): what an agent needs to know before picking a model. */
const statusText = (m: EffectiveModel): string => m.unavailable ? `unavailable (${m.unavailable})` : modelStatus(m)

// `stored` = the capabilities as saved (the effective model's are already clamped by the detection).
const publicModel = (m: EffectiveModel, connections: ProviderConnection[], stored: ModelCapabilities | undefined = m.capabilities) => {
  // Quota models only (ROUT-1061): why, and the price the `cheapest` and `decision` policies read for them.
  const quota = resolveQuotaPrice(m, connections.find((c) => c.id === m.connectionId))
  return {
    id: m.id,
    provider: m.provider,
    contextWindow: m.contextWindow,
    enabled: isModelRoutable(m),
    status: statusText(m),
    // Time-of-day price windows and the price a call pays now (ROUT-1041): same shape as GET /api/models.
    ...(m.cost?.pricingSchedule?.length ? { pricingSchedule: m.cost.pricingSchedule } : {}),
    ...(m.cost ? { currentPrice: currentPrice(m.cost, new Date()) } : {}),
    ...(quota ? { quota } : {}),
    // A subscription model says so (ROUT-1337); a pay-per-use model has no field.
    ...(isSubscriptionModel(m) ? { billing: 'subscription' as const } : {}),
    // What the model is served as (ROUT-1106): chat, embedding or decision.
    kind: servingKind({ id: m.upstreamModelId || m.id, capabilities: m.capabilities }),
    // Kept for older clients (ROUT-1105): same answer as kind === 'decision'.
    ...(isDecisionModel(m) ? { decision: true } : {}),
    // Reasoning (ROUT-1324): what the upstream declares, and the one reading of it with the default set by hand.
    ...(m.detectedDefaults ? { detected: m.detectedDefaults } : {}),
    effective: effectiveReasoning({
      stored,
      detectedDefaults: m.detectedDefaults,
      catalogCapabilities: m.catalogDefaults?.capabilities,
      capabilitiesPinned: m.fieldOverrides?.capabilities === true,
    }),
  }
}

const QUOTA_FIELD_TEXT =
  ' A quota model (subscription or quota-based connection) also has quota: reason, and either pricePerMillion (the average price the cheapest and decision routing policies read for it) with costFrom (quotaCost: set on the connection; model: public pay-per-use price, from priceProvider when taken from the pay-per-use twin) or priceUnknown.'

/**
 * list_models: enumerate the models configured on this gateway for MCP clients.
 * Gateway-wide (models are not router-owned), so no router resolution. The
 * output whitelists only id/provider/contextWindow/enabled/status, a strictly safer stance than
 * api.ts's `apiKey: undefined, cfClearance: undefined` blacklist, since a fresh
 * object cannot carry any provider credential fields.
 * // ponytail: gated on CATALOG (the models feature's DI token); the handler
 * // reads config directly like api.ts rather than resolving a DI token, as the
 * // McpTool.handler signature carries no container.
 */
export const listModelsTool: McpToolEntry = {
  name: 'list_models',
  description:
    'List the models configured on this Routerly gateway (id, provider, context window, enabled, status, kind: chat, embedding or decision; billing: subscription only on a model served by a subscription provider with no price above 0). Optional kind filters the list.' + QUOTA_FIELD_TEXT + ' No secrets are returned.',
  inputSchema: {
    type: 'object',
    properties: { kind: { type: 'string', enum: [...SELECTABLE_KINDS], description: 'Only models of this kind.' } },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'model:read',
  requires: CATALOG,
  async handler(input) {
    const { kind } = (input ?? {}) as { kind?: string }
    if (kind !== undefined && !(SELECTABLE_KINDS as readonly string[]).includes(kind)) return errorResult(`kind must be one of: ${SELECTABLE_KINDS.join(', ')}`)
    // read-only management listing: show disabled-connection models too
    const [models, connections, instances] = await Promise.all([listEffectiveModelsIncludingDisabled(), readConfig('connections'), readConfig('instances')])
    const stored = new Map(instances.map((i) => [i.id, i.capabilities]))
    const listed = models.map((m) => publicModel(m, connections, stored.get(m.id)))
    return jsonResult(kind === undefined ? listed : listed.filter((m) => m.kind === kind))
  },
}

/**
 * get_model: return one model's public config (same whitelist as list_models).
 * Gateway-wide. Not-found is reported as an isError McpToolResult, not a thrown
 * exception, keeping the tool contract.
 */
export const getModelInstanceTool: McpToolEntry = {
  name: 'get_model',
  description:
    'Get one configured model on this Routerly gateway by id (id, provider, context window, enabled, status, kind, billing: subscription when the model is a subscription model, pricingSchedule and currentPrice when the model has a price, and for reasoning detected and effective: supported, levels, default, defaultLevel, origin, defaultOrigin, storedIgnored).' + QUOTA_FIELD_TEXT + ' No secrets are returned.',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'model:read',
  requires: CATALOG,
  async handler(input) {
    const { id } = (input ?? {}) as { id?: string }
    // read-only management lookup: show disabled-connection models too
    const models = await listEffectiveModelsIncludingDisabled()
    const m = models.find((x) => x.id === id)
    if (!m) return errorResult(`Model not found: ${String(id)}`)
    const stored = (await readConfig('instances')).find((i) => i.id === m.id)?.capabilities
    return jsonResult(publicModel(m, await readConfig('connections'), stored))
  },
}

/**
 * test_model (ROUT-1019): the probe behind the Test button, as a read tool. It calls the same testModelConfig as
 * POST /api/models/:id/test (a chat ping, an embeddings call for an embedding model, a yes/no question for a decision
 * model), but never stores a verdict: a read tool sends no write, so marking a model unavailable stays with the
 * dashboard, `routerly model test` and the API (callers with model:write).
 */
export const testModelTool: McpToolEntry = {
  name: 'test_model',
  description:
    "Test one configured model with a real call to its provider and say whether it answers: a chat model gets a short ping, an embedding model an embeddings call, a decision model one yes/no question. Returns { ok, kind, latencyMs, code?, detail?, missing? } (code: model_not_offered, auth, rate limit, unreachable, not_testable, ...). The call is a real upstream request and the provider bills it. The result is only reported: unlike the dashboard Test, the model is never marked unavailable or disabled. Requires the 'model:read' permission.",
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', description: 'Model id (see list_models).' } },
    required: ['id'],
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'model:read',
  requires: CATALOG,
  async handler(input) {
    const { id } = (input ?? {}) as { id?: unknown }
    if (typeof id !== 'string' || id.trim() === '') return errorResult('id must be a model id')
    const t0 = Date.now()
    try {
      const model = await loadEffectiveModel(id)
      if (!model) return errorResult(`Model not found: ${id}`)
      return jsonResult(await testModelConfig(model))
    } catch (err) {
      // e.g. an oauth credential that cannot be resolved: a failed test, not a tool error (as the route reports it)
      const detail = err instanceof Error ? err.message : String(err)
      return jsonResult({ ok: false, latencyMs: Date.now() - t0, code: classifyTestError(err), detail })
    }
  },
}

/**
 * route_preview: run the router's scoring pipeline for one accessible router and
 * return the ordered candidate models (id + weight) plus the reasoning trace,
 * without forwarding anything upstream. routeRequest only scores and orders
 * candidates; it makes no provider call. The trace is already secret-free (router
 * redacts key/secret/token/password from policy config) and candidates carry only
 * ids/weights.
 */
export const routePreviewTool: McpToolEntry = {
  name: 'route_preview',
  description:
    'Preview which model(s) a router would route a request to (ordered candidates + reasoning trace). A router:recap with noScore true means no policy scored the candidates: its equal scores are placeholders. When model names a model of a router that inhibits costlier models (inhibitCostlierModels true), candidates with a higher average price are left out, as on a real request, and the trace has a router:promotion-guard entry (requested, matched, ceiling, excluded with price, priceUnknown), repeated as the promotionGuard field; when every candidate is excluded the result is models: [] with refused and promotionGuard. Models paused by a cooldown or lockout are left out as on a real request (the live state is only read: no breaker probe is spent); when every model is paused by a limit its provider declared (quota window or Retry-After), the result is models: [] with refused (the text of the 429 the client gets) and providerLimitPaused: { paused: [{ modelId, connection, until (epoch ms), window?, origin }], retryAfter (seconds) }. When the router has an enabled call configuration, also returns callConfig: the complexity tier and the effort / max output tokens / verbosity chosen for it, plus what each candidate would apply or skip (tools are not part of the preview input). callConfig.fixedEffortPerTask (true or false, false when unset) says whether the configuration in force (the linked routing profile\'s, else the router\'s) keeps the effort of the first step of a task on its later tool-loop steps; the preview neither reads nor writes that memory. For routers of kind router, each candidate also carries a dry compactor decision (fits, would-compact, would-skip, unchecked or disabled) from the estimated input size and the candidate context window; nothing is compacted. On a candidate with prompt cache of a router that inhibits cache rewrites (inhibitCacheRewrites true) the decision also carries cacheProtected and triggerTokens: modes always and over-threshold wait until the request is close to the context limit (90% of the window, or the target when higher). For routers of kind orchestrator, returns kind, rankingAlgorithm and candidates (rank, routerId, name, score, same order as the runtime orchestrator:recap) plus skipped candidates (deleted or not of kind router); the per-candidate budget gate is not evaluated. When the router has enabled optimizer steps, also returns optimizerCache: mode (none, no candidate with prompt cache; protected, the prefix already sent is kept and moves-prefix steps are skipped; rewrite, the router does not inhibit cache rewrites, the default) and each enabled step with cacheSafety and skipped. Does not call any provider, except the models the routing itself asks: the decision model of the decision-model ranking or of the decision routing policy, and the llm routing policy model (those calls are billed as routing). With auxiliary (classifier, title, summary or other) the preview simulates an accessory request: when the router (kind router) has auxiliaryRequests enabled the order is the one of that rule (dedicated or requested model first, no routing model called, no call configuration, compactor or optimizer), with the router:auxiliary trace entry (kind, mode, preferred, served or the reason it did not, and why each model was left out) and the auxiliary_request note on router:result; with the rule off it is routed as before. Ignored for an orchestrator. With tokenId (the id of a token of this router, never its secret; optional conversationId) the preview reads the conversation memory the real calls of that token wrote, so inertia mode always shows the held model (router:cache-affinity kept); the memory is only read, never written; a tokenId that is not a token of this router (or has expired) is an error and nothing is previewed. Without tokenId the memory looked up is the one of calls without a token. No secrets are returned.',
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      model: { type: 'string' },
      messages: { type: 'array', items: { type: 'object' } },
      auxiliary: { type: 'string', enum: [...AUXILIARY_KINDS], description: 'Simulate an accessory request of this kind.' },
      tokenId: { type: 'string', description: 'Id of a token of this router (not its secret): the preview reads the conversation memory of the calls made with it.' },
      conversationId: { type: 'string', description: 'Conversation id the client sends (session header), when it sends one.' },
    },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'router:read',
  requires: ROUTER,
  async handler(input, authCtx) {
    const inp = (input ?? {}) as {
      routerId?: string
      model?: string
      messages?: ChatCompletionRequest['messages']
      auxiliary?: string
      tokenId?: string
      conversationId?: string
    }
    if (inp.auxiliary !== undefined && !(AUXILIARY_KINDS as readonly string[]).includes(inp.auxiliary)) {
      return errorResult(`Invalid auxiliary. Expected one of: ${AUXILIARY_KINDS.join(', ')}`)
    }
    const auxiliary = inp.auxiliary as (typeof AUXILIARY_KINDS)[number] | undefined
    const resolved = resolveRouter(authCtx, inp.routerId)
    if ('error' in resolved) return resolved.error
    // An accessory request under the router's rule is sent as it is: no optimizer, no compactor, no call configuration (ROUT-1221).
    const rule = auxiliaryRuleOf(resolved.router, auxiliary)
    // The steps a request would run: the router's switch and bound profile decide, as in the pipeline.
    const optimizerCache = rule ? undefined : await previewOptimizerCache(await applyProfiles(resolved.router), inp.model)

    if (resolved.router.kind === 'orchestrator') {
      // Same ranking as forwardToRouter (single source of truth for the order); pure, no upstream call.
      const orch = resolved.router
      const liveRouters = await readConfig('routers')
      const byId = new Map(liveRouters.map((r) => [r.id, r]))
      const rankingAlgorithm = resolveRankingAlgorithm(orch.rankingAlgorithm)
      const refs = orch.candidates ?? []
      const scores = new Map<string, number>()
      const ordered = await scoreOrchestratorCandidates(orch.id, refs, liveRouters, orch.policies, rankingAlgorithm, (ranked) =>
        ranked.forEach((r) => scores.set(r.candidate.routerId, +r.quality.toFixed(4))),
        rankingAlgorithm === 'decision-model' && orch.rankingDecision
          ? { config: orch.rankingDecision, env: { request: { model: inp.model ?? '', messages: inp.messages ?? [] }, router: orch } }
          : undefined,
      )
      const kept = new Set(ordered.map((c) => c.routerId))
      return jsonResult({
        kind: 'orchestrator',
        rankingAlgorithm,
        candidates: ordered.map((c, i) => ({ rank: i + 1, routerId: c.routerId, name: byId.get(c.routerId)?.name ?? c.routerId, score: scores.get(c.routerId) ?? null })),
        skipped: refs
          .filter((c) => !kept.has(c.routerId))
          .map((c) => ({ routerId: c.routerId, reason: byId.has(c.routerId) ? 'not a router' : 'router not found' })),
        ...(optimizerCache ? { optimizerCache } : {}),
      })
    }

    const request: ChatCompletionRequest = { model: inp.model ?? '', messages: inp.messages ?? [] }
    // tokenId: read the conversation memory under the key of the real calls (ROUT-1267). Only the read: the token is not
    // handed to routeRequest, so routing-model calls, limits and the tool-loop memory are not charged to it.
    if (inp.tokenId !== undefined) {
      const token = resolved.router.tokens?.find((t) => t.id === inp.tokenId)
      if (!token || (token.expiresAt && Date.parse(token.expiresAt) <= Date.now())) return errorResult('tokenId is not a token of this router')
      const turn = rule ? undefined : beginConversationTurn(resolved.router.id, token.id, inp.conversationId, request)
      if (turn) attachConversationTurn(request, turn)
    }
    // The price ceiling is also a field of its own (ROUT-1070), kept when it leaves no candidate at all.
    let promotionGuard: PromotionGuardTrace | undefined
    let result: RouteResult
    try {
      result = await routeRequest(request, resolved.router, undefined, (entry) => {
        if (entry.message === 'router:promotion-guard') promotionGuard = entry.details as unknown as PromotionGuardTrace
      }, undefined, undefined, undefined, previewResilienceStore(), undefined, undefined, auxiliary)
    } catch (err) {
      // Every model paused by a limit its provider declared (ROUT-1089): the same refusal a real request gets, nothing called.
      if (err instanceof ProviderLimitPausedError) {
        return jsonResult({ models: [], refused: providerPauseMessage(err.paused), providerLimitPaused: { paused: err.paused, retryAfter: retryAfterSeconds(err.paused) }, ...(optimizerCache ? { optimizerCache } : {}) })
      }
      const message = err instanceof Error ? err.message : String(err)
      if (!promotionGuard || !message.includes(COSTLIER_EXCLUDED)) throw err
      return jsonResult({ models: [], refused: message, promotionGuard, ...(optimizerCache ? { optimizerCache } : {}) })
    }
    const call = result.callDecision
    // Config present but doing nothing (off, or on with no policy): say why. No config at all: field absent.
    const profileCallConfig = (await resolveRoutingProfile(resolved.router)).callConfig
    const inactiveReason = !call && !rule && profileCallConfig ? callConfigInactiveReason(profileCallConfig) : null
    const fixedEffortPerTask = profileCallConfig?.fixedEffortPerTask === true
    // Dry compactor decision per candidate (routers only; orchestrators and passthrough never compact).
    let models: unknown[] = result.models
    // The compactor does not act on an accessory request under the router's rule: nothing to decide per candidate.
    if ((resolved.router.kind ?? 'router') === 'router' && !rule) {
      const byId = new Map((await listEffectiveModelsIncludingDisabled()).map((m) => [m.id, m]))
      const estimated = estimateInputTokens(request)
      models = result.models.map((c, i) => {
        const model = byId.get(c.model)
        return {
          ...c,
          compactor: previewCompactorDecision(
            activeCompactor(resolved.router.compactor),
            estimated,
            model?.contextWindow || undefined,
            i === result.models.length - 1,
            !!model && optimizerCacheMode(modelHasPromptCache(model), resolved.router.inhibitCacheRewrites) === 'protected',
          ),
        }
      })
    }
    return jsonResult({
      models,
      trace: result.trace,
      ...(promotionGuard ? { promotionGuard } : {}),
      // fixedEffortPerTask: the configuration in force (the linked profile's, else the router's), as on a real request (ROUT-1251).
      ...(call
        ? { callConfig: { tier: call.tier, source: call.source, signals: call.signals, desired: call.desired, fixedEffortPerTask } }
        : inactiveReason
          ? { callConfig: { tier: null, reason: inactiveReason, fixedEffortPerTask } }
          : {}),
      ...(optimizerCache ? { optimizerCache } : {}),
    })
  },
}

/**
 * get_usage_summary: aggregate call count / cost / tokens over a trailing window (default 24h) or a from/to
 * window, for one router or for every router the token reaches. Without groupBy, tokenIds and compare it reads
 * the usage store directly (the USAGE_TRACKER token exposes only trackUsage); with them it is a thin view over
 * GET /api/usage/aggregate (ROUT-1100) with the identity and permissions of the token. Never reads a router the
 * token owner cannot reach. A cost that is unknown is null, never summed as 0.
 */
/**
 * The cacheQuota block of GET /api/usage?cacheQuota=1 for these routers and window (ROUT-1260): computed once in
 * modules/usage/cache-metrics.ts behind the route, so MCP, CLI and API give the same figures for the same records.
 */
async function readCacheQuota(api: McpManagementApi, routerIds: string[], from: string, to?: string, auxiliary?: string) {
  const res = await api.request('GET', '/api/usage', {
    query: {
      cacheQuota: '1', period: 'custom', from, to, auxiliary, pageSize: '1',
      routerId: routerIds.length === 1 ? routerIds[0] : undefined, routerIds: routerIds.length > 1 ? routerIds.join(',') : undefined,
    },
  })
  if (res.status >= 400) return { error: apiResult(res) }
  const body = res.body as { cacheQuota?: unknown; summary?: Record<string, number | null | undefined> }
  const s = body.summary ?? {}
  // The route's own figures (ROUT-1331): null without samples, never 0.
  const ttft = {
    ttftMedianMs: s['ttftMedianMs'] ?? null, ttftP95Ms: s['ttftP95Ms'] ?? null, ttftSamples: s['ttftSamples'] ?? 0,
    answerTtftMedianMs: s['answerTtftMedianMs'] ?? null, answerTtftP95Ms: s['answerTtftP95Ms'] ?? null, answerTtftSamples: s['answerTtftSamples'] ?? 0,
  }
  return { cacheQuota: body.cacheQuota ?? null, ttft }
}

export const usageSummaryTool: McpToolEntry = {
  name: 'get_usage_summary',
  description:
    "Summarize usage over a trailing window (default 24 hours, windowHours) or a from/to window (ISO 8601, a date-time without zone is UTC), for one router (routerId) or all the routers this token reaches: call count, cost in USD (null when no call has a known cost, never 0; unpricedCalls and unknownTokenCalls count the calls left out; a successful call included in a subscription costs a known 0, never unpriced), subscriptionCalls (successful calls included in a subscription: a subscription provider, no price above 0) and subscriptionOnly (there are successful calls and all are included in a subscription; false when there are none), input/output tokens, prompt-cache reads, writes and input outside the cache (null when no call reported them) with the number of calls without cache data, cacheSwitch (calls that moved a conversation to another model, tokens written again and their cost), ttft (median and p95 in ms and sample count of the time to the first token, reasoning included, and to the first token of the answer, over the client calls; null without samples), and byAuxiliary, the calls of accessory requests (classifier, title, summary, other) in the window, and cacheQuota: the cache and quota measures of GET /api/usage?cacheQuota=1 (total, byRouter, byModel: hit rate, cache writes per message, model changes per task, routing calls per request, quota tokens of the last hour, of the period and at the peak hour, share of the connection; null when there is nothing to measure, never 0, with the calls each measure leaves out; usageAlerts: per router, each saved consumption alert over the last 60 minutes whatever the window: enabled, threshold, value and exceeded, true, false or null when it cannot be measured). `auxiliary` narrows the totals. With groupBy (hour, day, model, token or router), tokenIds (router token ids, to tell clients apart), experimentIds (only the calls made with the token of these experiments) or compare ('previous': the window just before, as long as this one) the answer is the usage aggregate of GET /api/usage/aggregate: one row per group with calls, errors, tokens, cache, median and p95 latency, cost and, with compare, the previous figures and the difference. Requires the 'report:read' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      ...ROUTER_ID_PROPERTY,
      windowHours: { type: 'number' },
      from: { type: 'string', description: 'Start of the window, ISO 8601. Replaces windowHours.' },
      to: { type: 'string', description: 'End of the window, ISO 8601. Default now.' },
      auxiliary: { type: 'string', enum: [...AUXILIARY_FILTERS] },
      groupBy: { type: 'string', enum: [...USAGE_GROUP_BY], description: 'One row per UTC hour, UTC day, model, router token (calls without a token in a group of their own, key null) or router.' },
      tokenIds: { type: 'array', items: { type: 'string' }, description: 'Only the calls that came in on these router tokens.' },
      experimentIds: { type: 'array', items: { type: 'string' }, description: 'Only the calls made with the token of these experiments (list_experiments gives the ids).' },
      compare: { type: 'string', enum: ['previous'], description: 'Add the window just before this one (same length) and the difference per row.' },
    },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'report:read',
  requires: USAGE_TRACKER,
  async handler(input, authCtx, api) {
    const a = (input ?? {}) as Record<string, unknown>
    const { routerId, windowHours = 24, auxiliary, from, to } = a as { routerId?: string; windowHours?: number; auxiliary?: string; from?: string; to?: string }
    let routerIds: string[]
    if (routerId) {
      const resolved = resolveRouter(authCtx, routerId)
      if ('error' in resolved) return resolved.error
      routerIds = [resolved.router.id]
    } else {
      routerIds = authCtx.routers.map((r) => r.id)
      if (routerIds.length === 0) return errorResult('This token has access to no router.')
    }
    if (auxiliary !== undefined && !isAuxiliaryFilter(auxiliary)) {
      return errorResult(`Invalid auxiliary. Expected one of: ${AUXILIARY_FILTERS.join(', ')}`)
    }
    const bad = (from !== undefined && badInstant('from', from)) || (to !== undefined && badInstant('to', to))
    if (bad) return errorResult(bad)
    if (from !== undefined && to !== undefined && Date.parse(from) > Date.parse(to)) return errorResult('from must not be after to.')
    const owned = { routerId: routerIds.length === 1 ? { routerId: routerIds[0] } : { routerIds } }

    const tokenIds = csv(a['tokenIds'])
    const experimentIds = csv(a['experimentIds'])
    if (a['groupBy'] !== undefined || a['compare'] !== undefined || tokenIds !== undefined || experimentIds !== undefined) {
      const windowed = from !== undefined || to !== undefined
      const res = await api.request('GET', '/api/usage/aggregate', {
        query: {
          groupBy: String(a['groupBy'] ?? 'router'), compare: a['compare'] === undefined ? undefined : String(a['compare']),
          routerId: routerIds.length === 1 ? routerIds[0] : undefined, routerIds: routerIds.length > 1 ? routerIds.join(',') : undefined,
          tokenIds, experimentIds, auxiliary,
          period: 'custom', from: windowed ? from : new Date(Date.now() - windowHours * 3_600_000).toISOString(), to,
        },
      })
      return apiResult(res)
    }

    const since = from !== undefined ? Date.parse(from) : Date.now() - windowHours * 3_600_000
    const until = to !== undefined ? Date.parse(to) : Infinity
    const mine = new Set(routerIds)
    const cq = await readCacheQuota(api, routerIds, new Date(since).toISOString(), to, auxiliary)
    if ('error' in cq) return cq.error
    const records = await readUsageRecords({ sinceMs: since })
    const inWindow = withBilling(records.filter((r) => mine.has(r.routerId) && !(Date.parse(r.timestamp) > until)), {
      instances: await readConfig('instances'), connections: await readConfig('connections'),
    })
    const scoped = inWindow.filter((r) => matchesAuxiliary(r, auxiliary))
    // Cost and unpriced calls count the successful calls only, as GET /api/usage does (ROUT-1338).
    const answered = scoped.filter((r) => r.outcome === 'success')
    const cost = knownCost(answered)
    return jsonResult({
      ...(routerIds.length === 1 ? { routerId: routerIds[0] } : { routerIds }),
      ...(from !== undefined ? { from, ...(to !== undefined ? { to } : {}) } : { windowHours }),
      count: scoped.length,
      // Unknown stays unknown (ROUT-1100): a call without a price is counted in unpricedCalls, not summed as 0.
      cost: cost === null ? null : +cost.toFixed(6),
      unpricedCalls: unpricedCalls(answered),
      ...subscriptionFields(answered),
      unknownTokenCalls: unknownTokenCalls(scoped),
      inputTokens: scoped.reduce((s, r) => s + r.inputTokens, 0),
      outputTokens: scoped.reduce((s, r) => s + r.outputTokens, 0),
      ...cacheTotals(scoped),
      byAuxiliary: countAuxiliary(inWindow),
      // Prompt-cache cost of model changes, the same figures as GET /api/usage summary.cacheSwitch (ROUT-1108).
      cacheSwitch: cacheSwitchSummary(scoped),
      cacheQuota: cq.cacheQuota,
      ttft: cq.ttft,
    })
  },
}

/**
 * get_call (ROUT-1103): the summary of one call, by record id or trace id. The same CallSummary as GET /api/usage/:id,
 * with the essential record fields and no prompt, response or trace content. Limited to the token's routers: a call of
 * another router is reported as not found.
 */
export const getCallTool: McpToolEntry = {
  name: 'get_call',
  description:
    "Summarize one call by record id or trace id: what was asked (requested model, messages, tools, input tokens measured by the provider and Routerly's estimates before and after optimizers and compactor, effort, max output), for a call routed by an experiment, the experiment block (experiment id, variant id, routerId of the variant's router, pick = why the rotation drew the variant: only_variant, round_robin, weighted_draw, sticky_kept, sticky_first_draw or sticky_no_key, absent when not recorded; name and variantName only with 'experiments:read'; deleted and variantDeleted when they no longer exist), what was chosen and why (served model, changed, reason code of the router, decisive policy, tier, settings skipped, abstained = policy and reason code when the decision policy did not decide, effortReason under fixed effort per task: first_round, remembered, changed or not_remembered, absent when the option is off), how it went (outcome, output tokens, stop reason, tool calls, routing calls, reasoningPassback = earlier turns sent to the model with their reasoning (source client, gateway or both, and turns), reasoningRemoved = reasoning taken out of that history (reason model_not_thinking or upstream_refused), both absent when nothing happened, cacheSwitch when the call moved its conversation to another model: previous model, tokens rewritten, cost and pinReleased, why the cache affinity hold ended; totalMs = whole request from arrival to the end of the answer, null with totalUnavailable no_trace or own_call; providerMs; ttftMs = first output chunk of any kind (reasoning included), absent with ttftUnavailable not_streamed, not_measured or no_output; answerTtftMs = first chunk of the answer (text or tool call), absent with answerTtftUnavailable no_output, not_streamed, no_answer (only reasoning arrived) or not_measured (recorded before it existed); reasoningMs = answerTtftMs - ttftMs, absent with reasoningMsUnavailable (the answer's reason, or hidden when the provider did not stream its reasoning); reasoningTokens = a subset of outputTokens, with reasoningTokensSource provider (reported by the provider) or estimate (the output total split by the share of reasoning received), absent when not measured; tokensPerSec = output tokens over the time after the first output chunk, null with tokensPerSecUnavailable tokens_unknown, no_output, not_streamed, not_measured, single_chunk or not_recorded) and what it cost (cost or subscription tokens and quota, optimizer and compactor savings, comparison with the requested model, routing cost; requestTotalUsd = known costs of every call of the request summed once, with requestTotalExcludes subscription or cost_unknown and requestTotalCalls). request.estimate.partial is true when the estimate could not count images, documents or redacted thinking, null on older traces. response.forwardedUnread = why something of the call went out without the security checks reading it, because the router authorises it (path_not_supported, token_input, previous_response_id, response_content_type), absent otherwise, never false. Codes and numbers only, no prompt or response text. Unknown values are absent or null. Requires the 'report:read' permission.",
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', description: 'Usage record id or trace id.' } },
    required: ['id'],
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'report:read',
  requires: USAGE_TRACKER,
  async handler(input, authCtx) {
    const { id } = (input ?? {}) as { id?: string }
    if (typeof id !== 'string' || id === '') return errorResult('id is required')
    const reachable = new Set(authCtx.routers.map((r) => r.id))
    const records = withBilling((await readUsageRecords()).filter((r) => reachable.has(r.routerId)), {
      instances: await readConfig('instances'), connections: await readConfig('connections'),
    })
    const record = records.find((r) => r.id === id) ?? records.find((r) => r.traceId === id)
    if (!record) return errorResult(`Call not found: ${id}`)
    const { id: recordId, timestamp, routerId, modelId, callType, outcome, traceId } = record
    return jsonResult({
      record: { id: recordId, timestamp, routerId, modelId, callType: callType ?? 'completion', outcome, ...(traceId ? { traceId } : {}), ...(record.cacheSwitch ? { cacheSwitch: record.cacheSwitch } : {}) },
      summary: buildCallSummary(record, records, await listEffectiveModelsIncludingDisabled(), {
        experiments: await readConfig('experiments'), routers: await readConfig('routers'), names: authCtx.permissions.includes('experiments:read'),
      }),
    })
  },
}

/**
 * get_budget_status: per-model limit-usage snapshots for one accessible router.
 * Calls getLimitUsageSnapshot once per router model, resolving each ModelConfig
 * from the catalog by id. The snapshot echoes only limit metrics/windows/values,
 * never provider keys.
 */
export const budgetStatusTool: McpToolEntry = {
  name: 'get_budget_status',
  description:
    "Report current budget/limit usage for each of a router's models (metric, window, limit, current, remaining). No secrets are returned.",
  inputSchema: {
    type: 'object',
    properties: { ...ROUTER_ID_PROPERTY },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'report:read',
  requires: BUDGET,
  async handler(input, authCtx) {
    const { routerId } = (input ?? {}) as { routerId?: string }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error

    // budget/usage reporting: still account for disabled-connection models
    const models = await listEffectiveModelsIncludingDisabled()
    const perModel = await Promise.all(
      resolved.router.models.map(async (ref) => {
        const model = models.find((m) => m.id === ref.modelId)
        if (!model) return null
        const limits = await getLimitUsageSnapshot(model, resolved.router)
        return { modelId: ref.modelId, limits }
      }),
    )
    return jsonResult(perModel.filter((x): x is NonNullable<typeof x> => x !== null))
  },
}

/**
 * get_model_health: the operational status of each model (GET /api/health/providers, ROUT-1128), the same
 * computation as the route. Models are gateway-wide; usage is only what the token owner can reach, and
 * `routerId` narrows it to one router. `toolRequests` is the requests-with-tools class (null = no data).
 */
export const modelHealthTool: McpToolEntry = {
  name: 'get_model_health',
  description:
    "Operational status of each model over the last five minutes: status, error rate, p95 latency, requests last hour, circuit state, cooldownUntil, lockoutUntil, and the error rate of requests with tools (toolRequests, null when there were none). Returns { liveState, models, resilience }. liveState.available false (stdio transport: the gateway's in-memory state lives in another process) means circuitState, cooldownUntil and lockoutUntil are null, never 'closed'. resilience is the full breaker list of GET /api/resilience, returned only when the token holds 'resilience:read'; otherwise it says it is not permitted. Usage is limited to the routers the token reaches; routerId narrows it to one router. Requires the 'report:read' permission.",
  inputSchema: {
    type: 'object',
    properties: { ...ROUTER_ID_PROPERTY },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'report:read',
  requires: USAGE_TRACKER,
  async handler(input, authCtx, api) {
    const { routerId } = (input ?? {}) as { routerId?: string }
    let reachable: Set<string>
    if (routerId) {
      const resolved = resolveRouter(authCtx, routerId)
      if ('error' in resolved) return resolved.error
      reachable = new Set([resolved.router.id])
    } else {
      reachable = new Set(authCtx.routers.map((p) => p.id))
    }
    // health/observability: still account for disabled-connection models
    const [models, records] = await Promise.all([listEffectiveModelsIncludingDisabled(), readUsageRecords()])
    const scoped = records.filter((r) => reachable.has(r.routerId))
    const health = computeModelHealth(models, scoped)
    // The in-memory breaker state belongs to the gateway process: a stdio server holds an empty one, which must never read as "all closed" (ROUT-1098).
    if (authCtx.transport === 'stdio') {
      const reason = "stdio: separate process, the gateway's in-memory state (circuit, cooldown, lockout) is not reachable; use the HTTP transport"
      return jsonResult({
        liveState: { available: false, reason },
        models: health.map((h) => ({ ...h, circuitState: null, cooldownUntil: null, lockoutUntil: null })),
        resilience: { available: false, reason },
      })
    }
    let resilience: Record<string, unknown>
    if (!authCtx.permissions.includes('resilience:read')) {
      resilience = { available: false, reason: "this token does not hold 'resilience:read'" }
    } else {
      const res = await api.request('GET', '/api/resilience')
      resilience = res.status >= 400 ? { available: false, reason: `GET /api/resilience answered ${res.status}` } : { available: true, ...(res.body as object) }
    }
    return jsonResult({ liveState: { available: true }, models: health, resilience })
  },
}

/**
 * get_metrics_snapshot: aggregate request/token/cost/latency metrics for one
 * accessible router. getMetricsSnapshot() is global (every router's name + every
 * model), so the raw snapshot would be a cross-router leak. Filter every
 * aggregate to rows labelled with the resolved router's name and drop the
 * routers list and model catalog.
 */
export const metricsSnapshotTool: McpToolEntry = {
  name: 'get_metrics_snapshot',
  description:
    "Aggregate metrics for one router (requests by status, tokens, cost, latency percentiles since the service started) and cacheQuota: the cache and quota measures of the last 24 hours, the same as GET /api/usage?cacheQuota=1 for that router (null when there is nothing to measure, never 0, with the calls each measure leaves out), usageAlerts included: the state of the router's saved consumption alerts over the last 60 minutes. A cost row has value null when no call of the model has a known cost. Other routers' data is never returned. Requires the 'report:read' permission.",
  inputSchema: {
    type: 'object',
    properties: { ...ROUTER_ID_PROPERTY },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'report:read',
  requires: OBSERVABILITY,
  async handler(input, authCtx, api) {
    const { routerId } = (input ?? {}) as { routerId?: string }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    const cq = await readCacheQuota(api, [resolved.router.id], new Date(Date.now() - 24 * 3_600_000).toISOString())
    if ('error' in cq) return cq.error

    const snap = await getMetricsSnapshot()
    const pname = resolved.router.name
    const rows = (
      map: Map<string, { labels: Record<string, string>; value: number }>,
    ): Array<Record<string, unknown>> =>
      [...map.values()]
        .filter((e) => e.labels.router === pname)
        .map((e) => {
          const { router: _p, ...rest } = e.labels
          return { ...rest, value: e.value }
        })
    const latency = [...snap.agg.durations.values()]
      .filter((d) => d.labels.router === pname)
      .map((d) => {
        const sorted = [...d.latencies].sort((a, b) => a - b)
        return {
          model: d.labels.model,
          count: sorted.length,
          p50: percentile(sorted, 50),
          p95: percentile(sorted, 95),
        }
      })
    return jsonResult({
      router: { id: resolved.router.id, name: pname },
      requests: rows(snap.agg.requests),
      tokens: rows(snap.agg.tokens),
      // Unknown stays unknown (RLY-779): the counter behind these rows sums a missing price as 0.
      cost: rows(snap.agg.cost).map(({ model }) => {
        const ok = snap.records.filter((r) => r.routerId === resolved.router.id && r.modelId === model && r.outcome === 'success')
        return { model, value: knownCost(ok), unpricedCalls: unpricedCalls(ok), unknownTokenCalls: unknownTokenCalls(ok), unknownCostCalls: unknownCostCalls(ok) }
      }),
      // Requests answered by a fallback model since the service started (ROUT-1063).
      fallbacks: [...snap.agg.fallbacks.values()]
        .filter((e) => e.labels.router === pname)
        .map((e) => ({ model: e.labels.model, quota: e.labels.quota === 'true', value: e.value })),
      latency,
      cacheQuota: cq.cacheQuota,
    })
  },
}

/** What `keepModelInToolLoop` does, in the words every surface uses. */
const TOOL_LOOP_SENTENCE =
  'Keep the same model for every tool step of a task, on all protocols (Chat Completions, Messages, Responses). Off by default: every step is routed again.'

/**
 * The one MCP view of a router: a whitelist, so tokens, prompts and policy settings can never travel.
 * The switches are read-only here; they are changed with the API, the CLI or the dashboard.
 */
const publicRouter = (r: RouterConfig) => ({
  id: r.id,
  name: r.name,
  // The same revision as GET /api/routers (ROUT-1228): send it back to a write tool to refuse a stale change.
  revision: routerRevision(r),
  modelCount: r.models.length,
  quotaLastResort: r.quotaLastResort === true,
  forwardUnreadableRequests: r.forwardUnreadableRequests === true,
  // Null = no alert configured (ROUT-1062).
  quotaConsumptionAlert: r.quotaConsumptionAlert ?? null,
  usageAlerts: r.usageAlerts ?? null,
  keepModelInToolLoop: r.keepModelInToolLoop === true,
  // 'standard' or 'hide'; null = not set, the provider's answer goes out as is (ROUT-1340).
  reasoningOutput: r.reasoningOutput ?? null,
  // Null = off (ROUT-1220).
  auxiliaryRequests: r.auxiliaryRequests ?? null,
  inhibitCacheRewrites: r.inhibitCacheRewrites === true,
  inhibitCostlierModels: r.inhibitCostlierModels === true,
  // The router's own setting, as the write tools change it; a linked routing profile's call configuration applies instead (ROUT-1251).
  fixedEffortPerTask: r.callConfig?.fixedEffortPerTask === true,
})

/**
 * list_routers: return the routers this token's owner can reach (id, name,
 * model count, models in routing order, switches). Derived straight from
 * authCtx.routers, so a router outside the owner's scope can never appear in
 * the output.
 */
export const listRoutersTool: McpToolEntry = {
  name: 'list_routers',
  description:
    'List the routers this token can reach (id, name, model count, the target models in routing order, quotaLastResort: quota models go last, forwardUnreadableRequests: with security on, what it cannot read goes out unread, false when unset, quotaConsumptionAlert: the hourly token alert on quota models (tokensPerHour, enabled) or null, usageAlerts: the consumption alerts over the last 60 minutes (quotaRate: maxTokensPerHour, cacheWrites: maxTokensPerMessage, each with enabled) or null, their state is in cacheQuota.usageAlerts of get_usage_summary, auxiliaryRequests (which model serves the auxiliary requests: { enabled, serveWith, modelIds } or null when off), keepModelInToolLoop, reasoningOutput (standard, hide or null when not set), inhibitCacheRewrites and inhibitCostlierModels: true or false, false when unset, meaning nothing is inhibited, fixedEffortPerTask: true or false, false when unset, the router\'s own call-configuration setting (while a routing profile is linked, its call configuration applies instead: read it with get_profile), routingWarnings: advice about the routing set-up, [] when there is none, the same as GET /api/routers; absent on an orchestrator), revision: the router revision of GET /api/routers, to send back to a write tool so a stale change is refused. Routers outside the token owner\'s scope are never returned.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  scope: 'read',
  permission: 'router:read',
  requires: CONFIG_STORE,
  async handler(_input, authCtx, api) {
    // ROUT-1112: the warnings are derived by the service; the one derivation is behind the API, which also applies the token's permissions.
    const res = await api.request('GET', '/api/routers')
    if (res.status >= 400) return apiResult(res)
    const warnings = new Map((res.body as RouterConfig[]).map((r) => [r.id, r.routingWarnings]))
    // ROUT-1065: the switches are read-only here; they are changed with the API, the CLI or the dashboard.
    return jsonResult(
      authCtx.routers.map((p) => ({
        ...publicRouter(p),
        // Routing order of the target models (ROUT-1116): the list order is the weight.
        models: p.models.map((m) => ({ modelId: m.modelId, ...(m.prompt ? { prompt: m.prompt } : {}) })),
        ...(warnings.get(p.id) ? { routingWarnings: warnings.get(p.id) } : {}),
      })),
    )
  },
}

/** get_router: the same view of one reachable router, with its kind and model references. */
export const getRouterTool: McpToolEntry = {
  name: 'get_router',
  description:
    `Get one router this token can reach (id, name, kind, models with their enabled flag, quotaLastResort: quota models go last, forwardUnreadableRequests: with security on, what it cannot read goes out unread, false when unset, quotaConsumptionAlert: the hourly token alert on quota models (tokensPerHour, enabled) or null, usageAlerts: the consumption alerts over the last 60 minutes (quotaRate: maxTokensPerHour, cacheWrites: maxTokensPerMessage, each with enabled) or null, their state is in cacheQuota.usageAlerts of get_usage_summary, auxiliaryRequests ({ enabled, serveWith, modelIds } or null when off), keepModelInToolLoop, reasoningOutput ('standard', 'hide' or null when not set: 'standard' gives the reasoning back in each endpoint's standard field, 'hide' keeps it out of chat answers), inhibitCacheRewrites, inhibitCostlierModels: false when unset, meaning nothing is inhibited, fixedEffortPerTask: the router's own call-configuration setting, false when unset (while a routing profile is linked, its call configuration applies instead: read it with get_profile), revision: to send back to a write tool so a stale change is refused). keepModelInToolLoop: ${TOOL_LOOP_SENTENCE} Read-only: no tokens, prompts or policy settings are returned.`,
  inputSchema: { type: 'object', properties: { ...ROUTER_ID_PROPERTY }, additionalProperties: false },
  scope: 'read',
  permission: 'router:read',
  requires: CONFIG_STORE,
  async handler(input, authCtx) {
    const { routerId } = (input ?? {}) as { routerId?: string }
    const resolved = resolveRouter(authCtx, routerId)
    if ('error' in resolved) return resolved.error
    const router = resolved.router
    return jsonResult({
      ...publicRouter(router),
      kind: router.kind ?? 'router',
      // A reference without the legacy flag is enabled (nothing writes it since ROUT-1235).
      models: router.models.map((m) => ({ modelId: m.modelId, enabled: m.enabled ?? true })),
    })
  },
}

/**
 * list_experiments (ROUT-1224): the experiments the caller may read, through GET /api/experiments
 * so the route's permission check applies. Allow-list projection: never tokens (ids or values) nor judge.
 */
export const listExperimentsTool: McpToolEntry = {
  name: 'list_experiments',
  description:
    'List the A/B experiments (id, name, rotation, variants: [{ variantId, routerId, name?, weight? }]). Read-only: no tokens or judge settings are returned. Use get_experiment_metrics for the per-variant numbers.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  scope: 'read',
  permission: 'experiments:read',
  requires: CONFIG_STORE,
  async handler(_input, _authCtx, api) {
    const res = await api.request('GET', '/api/experiments')
    if (res.status >= 400) return apiResult(res)
    const experiments = res.body as ExperimentConfig[]
    return jsonResult(
      experiments.map((e) => ({
        id: e.id,
        name: e.name,
        rotation: e.rotation,
        variants: e.variants.map((v) => ({
          variantId: v.id,
          routerId: v.routerId,
          ...(v.name !== undefined ? { name: v.name } : {}),
          ...(v.weight !== undefined ? { weight: v.weight } : {}),
        })),
      })),
    )
  },
}

/** get_experiment_metrics (ROUT-1224): the same JSON as GET /api/experiments/:id/metrics. */
export const getExperimentMetricsTool: McpToolEntry = {
  name: 'get_experiment_metrics',
  description:
    'Per-variant metrics of one experiment, the same JSON as GET /api/experiments/:id/metrics (totalCalls, uncountedRecords, subscriptionCalls and subscriptionOnly for the experiment and each variant, variants, ready). Optional from/to (ISO 8601) bound the window.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Experiment id (see list_experiments).' },
      from: { type: 'string', description: 'Window start, ISO 8601.' },
      to: { type: 'string', description: 'Window end, ISO 8601.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'experiments:read',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { id, from, to } = (input ?? {}) as { id?: string; from?: string; to?: string }
    if (typeof id !== 'string' || id === '') return errorResult('id is required.')
    const bad = (from !== undefined && badInstant('from', from)) || (to !== undefined && badInstant('to', to))
    if (bad) return errorResult(`400 invalid_window: ${bad}`)
    const res = await api.request('GET', `/api/experiments/${encodeURIComponent(id)}/metrics`, { query: { from, to } })
    return apiResult(res)
  },
}
