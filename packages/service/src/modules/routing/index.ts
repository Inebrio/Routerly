import { PASSTHROUGH_MODEL_ID, type PrivacyRequirements, type ResilienceStore } from '@routerly/shared'
import { defineModule, shortCircuit, type Processor, type RouterlyModule, type ShortCircuit } from '../../core/index.js'
import { ROUTER, PROXY_PIPELINE, RESILIENCE_STORE } from '../../core/tokens.js'
import type { ProxyContext, ProxyResult } from '../reverse-proxy/context.js'
import { recallUpstreamError } from '../reverse-proxy/last-upstream-error.js'
import { exhaustionOf } from '../reverse-proxy/exhaustion.js'
import { upstreamErrorBody } from '../../lib/protocol-errors.js'
import { routeRequest } from './router.js'
import { ProviderLimitPausedError, providerPauseAnswer } from '../resilience/provider-pause.js'
import { COSTLIER_EXCLUDED } from './promotion-guard.js'
import { RoutingExhaustedError } from './exhausted.js'
import { evaluatePrivacy, isActive, privacyRefusal, resolveOrchestratorPrivacy, resolvePrivacyRequirements } from './privacy.js'
import type { CallDecision } from './call-config.js'
import { migrateProfiles } from './profiles/migrate.js'
import { migrateClientModelOption } from './profiles/migrate-client-model.js'
import { migrateOrchestratorProfile } from './profiles/migrate-orchestrator-profile.js'
import { logInertiaWithoutMode } from './profiles/inertia-mode-report.js'
import { writeRoutingEntry, effortWriteFor, rememberToolLoopRound, toolLoopState, toolLoopTask, type RememberedCall, type ToolLoopState } from './routingMemoryStore.js'
import { beginConversationTurn, attachConversationTurn } from './conversationCache.js'
import { recordSentPrefix } from '../optimizers/cache-prefix.js'
import { auxiliaryIngress, auxiliaryRuleApplies } from './auxiliary-request.js'
import { describeLimitBlock, LimitsExceededError } from './limit-block.js'
import { forwardPassthroughRaw } from '../api-reverse-proxy/router-passthrough.js'
import { matchException } from './passthrough-exceptions.js'
import { migrateMemoryCacheTtl } from './memory-cache-ttl-migrate.js'
import { migrateExceptionIds } from './passthrough-exceptions-migrate.js'
import { extractRouterToken } from '../auth/auth.js'

// Message prefixes router.ts's scoreCandidates throws when a passthrough-kind
// router's real models are all ineligible (no resolvable model, limits exceeded,
// or every candidate excluded by policies) — matched by exact prefix so the
// fallback below fires instead of letting the request 5xx. Keep in sync with
// router.ts:121,177,317 — a reworded throw message silently breaks this match.
const NO_ELIGIBLE_CANDIDATE_PREFIXES = [
  'no_models_available',
  'all_models_limits_exceeded',
  'all_models_excluded_by_policies',
]

// The Routerly token authenticates the client to Routerly only: it must never reach the
// upstream. Drop EVERY credential header carrying it (the client may send the same token in
// both authorization and x-api-key); a header holding a different value (the client's own
// upstream key) is forwarded unchanged.
function withoutRouterlyToken(headers: Record<string, unknown>): Record<string, unknown> {
  const token = extractRouterToken(headers as Record<string, string | string[] | undefined>)
  if (!token) return headers
  const out = { ...headers }
  const auth = out['authorization']
  if (typeof auth === 'string' && auth.startsWith('Bearer ') && auth.slice(7).trim() === token) delete out['authorization']
  const key = out['x-api-key']
  const keys = Array.isArray(key) ? key : [key]
  if (keys.some((k) => typeof k === 'string' && k.trim() === token)) {
    const rest = keys.filter((k) => !(typeof k === 'string' && k.trim() === token))
    if (rest.length) out['x-api-key'] = Array.isArray(key) ? rest : rest[0]
    else delete out['x-api-key']
  }
  return out
}

async function forwardPassthroughFallback(ctx: ProxyContext): Promise<void> {
  const path = ctx.req.url.split('?')[0] ?? ctx.req.url
  await forwardPassthroughRaw(
    ctx.router,
    path,
    ctx.req.method,
    withoutRouterlyToken(ctx.req.headers),
    Buffer.from(JSON.stringify(ctx.original)),
    ctx.reply,
    ctx.log,
    ctx.token,
    ctx.emit ? { traceId: ctx.traceId, emit: ctx.emit, ...(ctx.taskId ? { taskId: ctx.taskId } : {}) } : undefined,
    // The block result below skips response.postprocess, and the answer is already relayed when the
    // forward returns: remember the sent prefix once the provider accepted, before it reaches the client.
    () => recordSentPrefix(ctx),
    // guardrail.request and pii.input already ran on this request.
    {
      ...(ctx.guardrailTriggered ? { guardrailTriggered: ctx.guardrailTriggered } : {}),
      // What is forwarded is `original`: a redaction made on a converted copy (/v1/responses) never
      // reaches the provider, so the record must not claim it.
      ...(ctx.piiRedacted && ctx.request === ctx.original ? { piiRedacted: ctx.piiRedacted } : {}),
    },
  )
  ctx.result = { kind: 'block' }
}

/**
 * Every candidate is paused by a limit its provider declared (ROUT-1089): a 429 in the client protocol with
 * `retry-after` until the first reset, nothing called upstream. The usage row records the code; the pauses go to
 * the exhaustion log so an orchestrator answers the same 429 when none of its routers can serve.
 */
function blockForProviderPause(ctx: ProxyContext, err: ProviderLimitPausedError): ShortCircuit<ProxyResult> {
  ctx.noModelsError = 'provider_limit_paused' // usage.finalize records it
  ctx.noModelsStatus = 429
  exhaustionOf(ctx).recordPauses(err.paused)
  ctx.result = providerPauseAnswer(ctx.protocol === 'anthropic' ? 'anthropic' : 'openai', err.paused)
  return shortCircuit(ctx.result)
}

// Remembered upstream statuses that describe the model or its credentials, not the request that got them (ROUT-1001).
const RECALLED_STATUS = [401, 403, 404]

/**
 * Why no model of the router can take the request, by category (ROUT-1001). Never model ids: the text goes to
 * the router token's client. `recoverable` says whether something ends with time ("currently available").
 */
function unavailableText(refused: RoutingExhaustedError | undefined, withinPrice: string, recoverable: boolean): string {
  const head = `No model of this router${withinPrice} ${recoverable ? 'is currently available' : 'can serve this request'}`
  if (!refused) return `${head}.`
  const byPolicy = Object.keys(refused.excludedBy)
  const timed = (reason: 'cooldown' | 'lockout') =>
    new Set(refused.resilienceExcluded.filter((e) => e.reason === reason && !(e.modelId in refused.excludedBy)).map((e) => e.modelId)).size
  const types = [...new Set(Object.values(refused.excludedBy).flat())].sort()
  const parts = [
    ...(timed('cooldown') > 0 ? [`${timed('cooldown')} in cooldown`] : []),
    ...(timed('lockout') > 0 ? [`${timed('lockout')} locked out after repeated errors`] : []),
    ...(byPolicy.length > 0 ? [`${byPolicy.length} excluded by the polic${types.length > 1 ? 'ies' : 'y'} ${types.join(', ')}`] : []),
  ]
  return parts.length > 0 ? `${head}: ${parts.join(', ')}.` : `${head}.`
}

/** No destination satisfies the privacy requirements: the lane's own 503 shape, never a substitution. */
function blockForPrivacy(ctx: ProxyContext): ShortCircuit<ProxyResult> {
  ctx.privacyBlocked = true
  ctx.result = { kind: 'block', ...privacyRefusal(ctx.protocol === 'anthropic' ? 'anthropic' : 'openai') }
  return shortCircuit(ctx.result)
}

// Store resolution is optional-safe: if the resilience module isn't registered in a given
// kernel/test composition, resilienceStore is undefined and routeRequest skips the filter
// entirely, unchanged from before this wiring.
// prepare re-runs per candidate router under an Orchestrator: a stale decision must not leak.
function setCallDecision(ctx: ProxyContext, decision: CallDecision | undefined): void {
  if (decision) ctx.callDecision = decision
  else delete ctx.callDecision
}

function setToolLoopPin(ctx: ProxyContext, pinned: string | undefined): void {
  if (pinned) ctx.toolLoopPinned = pinned
  else delete ctx.toolLoopPinned
}

function makePrepare(resilienceStore: ResilienceStore | undefined): Processor<ProxyContext> {
  return {
    id: 'routing.prepare',
    phase: 'routing.prepare',
    async run(ctx) {
      if (ctx.result) return
      // Accessory request under this router's rule (ROUT-1221): what the ingress computed for the orchestrator (the conversation's
      // cache turn, the tool-loop key) does not apply to it. prepare re-runs per candidate router, so a stale one is dropped here.
      if (auxiliaryRuleApplies(ctx)) { delete ctx.conversationTurn; delete ctx.toolLoop }
      // An Orchestrator has no models of its own (`scoreCandidates` would throw
      // no_models_available on its empty `models`) — its candidate Routers are scored
      // separately by `forwardToRouter` (RTR-02), never through this model-oriented path.
      if (ctx.router.kind === 'orchestrator') return
      // Requirements of the orchestrator this call is forwarded through, added to the router's own.
      const privacyExtra: PrivacyRequirements | undefined = ctx.orchestratorId
        ? await resolveOrchestratorPrivacy(ctx.orchestratorId)
        : undefined
      if (ctx.router.kind === 'passthrough') {
        // Exceptions live only here, on the token-authenticated lanes: /passthrough/:slug/*
        // never enters this pipeline (see router-passthrough.ts), so it can never divert.
        const hit = matchException(ctx.router, ctx.request.model, (rule, index) =>
          ctx.log.warn({ routerId: ctx.router.id, index, targetModelId: rule.targetModelId }, 'routing: passthrough exception skipped — target is not a model of this router'))
        if (hit) {
          const ref = ctx.router.models.find((m) => m.modelId === hit.rule.targetModelId)
          // A single candidate through the standard pipeline: no scoring, no raw-forward
          // fallback, no callConfig (passthrough ignores it).
          ctx.candidates = [{ model: hit.rule.targetModelId, weight: 1, ...(ref?.prompt ? { prompt: ref.prompt } : {}) }]
          ctx.routedBy = 'exception'
          setCallDecision(ctx, undefined)
          ctx.emit?.({
            panel: 'router-response',
            message: 'router:exception',
            details: { rule: hit.index, match: hit.rule.match, requestedModel: ctx.request.model, targetModelId: hit.rule.targetModelId },
          })
          return
        }
        const sentinelIdx = ctx.router.models.findIndex((m) => m.modelId === PASSTHROUGH_MODEL_ID)
        if (sentinelIdx === 0) {
          // The pass-through entry is ahead of every real model (AC10): raw-forward is
          // the default outcome, real models are never scored regardless of how many
          // are configured.
          await forwardPassthroughFallback(ctx)
          return
        }
        // Sentinel elsewhere (or, defensively, absent — should not happen for a valid
        // passthrough router per validate-passthrough.ts) — score real models normally,
        // falling back to raw-forward only when none turn out eligible (AC9).
        try {
          const { models, callDecision, fallbackStrategy, pinnedModel, resilienceExcluded } = await routeRequest(
            ctx.request,
            ctx.router,
            ctx.log,
            ctx.emit,
            ctx.token,
            ctx.traceId,
            ctx.conversationId,
            resilienceStore,
            privacyExtra,
            ctx.toolLoop,
          )
          ctx.candidates = models
          setToolLoopPin(ctx, pinnedModel)
          if (fallbackStrategy) ctx.fallbackStrategy = fallbackStrategy
          if (resilienceExcluded) exhaustionOf(ctx).recordCooldowns(resilienceExcluded)
          setCallDecision(ctx, callDecision)
        } catch (err) {
          // Like a privacy refusal, never a raw-forward fallback: the client gets the provider-limit 429 (ROUT-1089).
          if (err instanceof ProviderLimitPausedError) return blockForProviderPause(ctx, err)
          const message = err instanceof Error ? err.message : String(err)
          if (message.startsWith('no_privacy_eligible_models')) return blockForPrivacy(ctx)
          if (NO_ELIGIBLE_CANDIDATE_PREFIXES.some((prefix) => message.startsWith(prefix))) {
            await forwardPassthroughFallback(ctx)
            return
          }
          throw err
        }
        return
      }
      // The trace routeRequest returns is for callers without an event bus (the MCP
      // read tool): here every entry already went out through ctx.emit.
      try {
        const { models, callDecision, fallbackStrategy, pinnedModel, resilienceExcluded } = await routeRequest(
          ctx.request,
          ctx.router,
          ctx.log,
          ctx.emit,
          ctx.token,
          ctx.traceId,
          ctx.conversationId,
          resilienceStore,
          privacyExtra,
          ctx.toolLoop,
        )
        ctx.candidates = models
        setToolLoopPin(ctx, pinnedModel)
        if (fallbackStrategy) ctx.fallbackStrategy = fallbackStrategy
        if (resilienceExcluded) exhaustionOf(ctx).recordCooldowns(resilienceExcluded)
        setCallDecision(ctx, callDecision)
      } catch (err) {
        if (err instanceof ProviderLimitPausedError) return blockForProviderPause(ctx, err)
        const message = err instanceof Error ? err.message : String(err)
        if (message.startsWith('model_not_available')) {
          // The client named a model this router does not serve: the protocol's own not-found error.
          const text = `The model \`${ctx.request.model}\` is not available on this router.`
          ctx.result = ctx.protocol === 'anthropic'
            ? { kind: 'block', status: 404, body: { type: 'error', error: { type: 'not_found_error', message: text } } }
            : { kind: 'block', status: 404, body: { error: { message: text, type: 'invalid_request_error', code: 'model_not_found' } } }
          return shortCircuit(ctx.result)
        }
        if (message.startsWith('no_privacy_eligible_models')) return blockForPrivacy(ctx)
        // The refusals below say so when costlier models had been left out for this requested model (ROUT-1067).
        const withinPrice = message.includes(COSTLIER_EXCLUDED) ? ' that costs no more than the requested model' : ''
        const noModels = message.startsWith('no_models_available')
        if (noModels || message.startsWith('all_models_excluded_by_policies')) {
          ctx.noModelsError = noModels ? 'no_models_available' : 'all_models_excluded_by_policies' // usage.finalize records it (ROUT-794)
          const protocol = ctx.protocol === 'anthropic' ? 'anthropic' : 'openai'
          const refused = err instanceof RoutingExhaustedError ? err : undefined
          // A remembered provider error describes the model only when a model is locked out for it, and only an
          // auth or not-found status: a 400/413/422 was about another request's shape (ROUT-1001).
          const lastErr = refused?.resilienceExcluded.some((e) => e.reason === 'lockout') ? recallUpstreamError(ctx.router.id) : undefined
          if (lastErr && RECALLED_STATUS.includes(lastErr.status)) {
            ctx.noModelsStatus = lastErr.status
            ctx.result = { kind: 'block', status: lastErr.status, body: upstreamErrorBody(protocol, lastErr.status, lastErr.body), ...(lastErr.headers ? { headers: lastErr.headers } : {}) }
            return shortCircuit(ctx.result)
          }
          // The same decision as exhausted candidates (ROUT-1002): a cooldown or a time-bound exclusion gives 429 with
          // Retry-After; nothing that ends with time gives a 503 the client must not retry.
          const log = exhaustionOf(ctx)
          if (refused) {
            log.recordCooldowns(refused.resilienceExcluded)
            log.recordRecoveries(refused.recoverAt)
          }
          const recoverable = !!refused && (refused.recoverAt.length > 0 || refused.resilienceExcluded.some((e) => e.reason === 'cooldown'))
          if (!recoverable) log.markUnroutable()
          // An embedding-only router (see routing/router.ts) gets an actionable message instead of the generic one.
          const text = noModels && message.includes('only embedding models')
            ? 'This router has only embedding models: add a chat model to serve chat requests.'
            : unavailableText(refused, withinPrice, recoverable)
          const answer = log.decide(protocol, text)
          ctx.result = answer
          ctx.noModelsStatus = answer.status
          return shortCircuit(answer)
        }
        if (!message.startsWith('all_models_limits_exceeded')) throw err
        // Same 429 shapes as the guardrails over-limit block (guardrails/index.ts).
        const text = describeLimitBlock(err instanceof LimitsExceededError ? err.violations : [], withinPrice)
        ctx.blockedBy = 'budget' // usage.finalize records the rejected call (ROUT-532)
        ctx.result = ctx.protocol === 'anthropic'
          ? { kind: 'block', status: 429, body: { type: 'error', error: { type: 'rate_limit_error', message: text } } }
          : { kind: 'block', status: 429, body: { error: { message: text, type: 'insufficient_quota' } } }
        return shortCircuit(ctx.result)
      }
    },
  }
}

// Per-candidate eligibility, re-evaluated on the fresh model metadata at attempt time (it may have
// expired since routing) and on every branch of upstream.execute (direct-fetch oauth forwards included).
// Like budget.upstream it drops the candidate locally: no upstream call, no resilience fault.
const privacyUpstream: Processor<ProxyContext> = {
  id: 'privacy.upstream',
  phase: 'upstream.prepare',
  async run(ctx) {
    if (ctx.result) return
    const attempt = ctx.attempt
    if (!attempt) return
    const requirements = await resolvePrivacyRequirements(ctx.router, ctx.orchestratorId)
    if (!isActive(requirements)) return
    const { eligible, reasons } = evaluatePrivacy(attempt.model.effectivePrivacy, requirements)
    ctx.emit?.({ panel: 'request', message: 'privacy:checked', details: { model: attempt.model.id, eligible, reasons } })
    if (!eligible) delete (ctx as { attempt?: unknown }).attempt
  },
}

const memory: Processor<ProxyContext> = {
  id: 'routing.memory',
  phase: 'routing.prepare',
  after: ['routing.prepare'],
  run(ctx) {
    // Both lanes: the `llm` policy leaves the entry on the turn only when its memory is on and it decided (ROUT-1407).
    if (auxiliaryRuleApplies(ctx)) return // an accessory request under the rule leaves no routing memory (ROUT-1221)
    const pending = ctx.conversationTurn?.routingEntry
    const top = ctx.candidates?.[0]
    if (!ctx.conversationTurn || !pending || pending.written || !top) return
    // The turn keeps the decided model too: the usage tracker compares the answering model with it (ROUT-1408).
    pending.entry = { ...pending.entry, model: top.model }
    writeRoutingEntry(ctx.conversationTurn, pending.entry, pending.memoryCount)
    pending.written = true
  },
}

/**
 * Conversation cache (ROUT-1108): what the conversation had cached, read before the call so the record can flag a
 * model change. At ingress for the same reason as the tool-loop key below: the history as the client sent it.
 */
const conversationCacheIngress: Processor<ProxyContext> = {
  id: 'routing.conversation-cache.ingress',
  phase: 'ingress',
  run(ctx) {
    if (ctx.router.kind === 'passthrough') return
    if (auxiliaryRuleApplies(ctx)) return // an accessory request under the rule is not part of the conversation's cache (ROUT-1221)
    const turn = beginConversationTurn(ctx.router.id, ctx.token?.id, ctx.conversationId, ctx.request)
    if (turn) { ctx.conversationTurn = turn; attachConversationTurn(ctx.request, turn) }
  },
}

/**
 * keepModelInToolLoop and fixedEffortPerTask (ROUT-1132), the turn's key: computed at ingress, on the request as the
 * client sent it. The optimizers, PII and guardrails rewrite the messages of the same object later in
 * request.preprocess. Computed for every router of kind router or orchestrator: whether the call settings fix the
 * effort is known only once the routing profile is resolved (routeRequest reads the key only when an option is on).
 */
const toolLoopIngress: Processor<ProxyContext> = {
  id: 'routing.tool-loop.ingress',
  phase: 'ingress',
  run(ctx) {
    if (ctx.router.kind === 'passthrough') return
    if (auxiliaryRuleApplies(ctx)) return // an accessory request under the rule pins and remembers nothing (ROUT-1221)
    ctx.toolLoop = toolLoopState(ctx.request, ctx.router.id, ctx.token?.id)
  },
}

/**
 * After the round. keepModelInToolLoop: the model that answered is remembered for the turn, with the call
 * decision it ran with. fixedEffortPerTask (ROUT-1132): the effort the call settings decided for the round
 * (`desired`: not what a fallback model accepted, nor the effort a client kept), by the write rule of its reason.
 * A failed round is never remembered (ROUT-1074). A round that was pinned and answered by another model is
 * traced as a fallback.
 */
const toolLoopMemory: Processor<ProxyContext> = {
  id: 'routing.tool-loop.memory',
  phase: 'response.postprocess',
  // After the response-side guardrail and PII restore: a response they block is not remembered.
  after: ['pii.restore', 'guardrail.response'],
  async run(ctx) {
    const loop = ctx.toolLoop
    const keep = ctx.router.keepModelInToolLoop === true && ctx.router.kind !== 'passthrough'
    const d = ctx.callDecision
    const effortWrite = effortWriteFor(d?.effortReason)
    if (!loop || (!keep && !effortWrite)) return
    const served = ctx.result && ctx.result.kind !== 'block' ? ctx.attempt?.model.id : undefined
    if (!served) return
    const call: RememberedCall | null = d ? { tier: d.tier, source: d.source, desired: d.desired, ...(d.valuesCombined ? { valuesCombined: true as const } : {}) } : null
    const effort = d && effortWrite ? { value: d.desired.effort ?? null, write: effortWrite } : undefined
    if (loop.key && (keep || effort)) await rememberToolLoopRound(loop.key, { ...(keep ? { model: served, call } : {}), ...(effort ? { effort } : {}) })
    if (keep && ctx.toolLoopPinned && ctx.toolLoopPinned !== served) {
      ctx.emit?.({ panel: 'router-response', message: 'router:tool-loop', details: { note: 'fallback', pinned: ctx.toolLoopPinned, served, reason: 'error', ...taskDetail(loop) } })
    }
  },
}

const taskDetail = (loop: ToolLoopState | undefined): { task?: string } => (loop?.key ? { task: toolLoopTask(loop.key) } : {})

/**
 * A pinned round that no model answered ends in a block, and a block skips response.postprocess (runProxy):
 * it is traced in finalize, which always runs, before the trace is closed (ROUT-1075). A block by another
 * rule (guardrail) has its own trace entry and is not a failure of the model.
 */
const toolLoopFailed: Processor<ProxyContext> = {
  id: 'routing.tool-loop.failed',
  phase: 'finalize',
  before: ['trace.finalize'],
  run(ctx) {
    if (!ctx.toolLoopPinned || ctx.result?.kind !== 'block') return
    if (ctx.blockedBy && ctx.blockedBy !== 'budget') return
    ctx.emit?.({ panel: 'router-response', message: 'router:tool-loop', details: { note: 'pinned_failed', pinned: ctx.toolLoopPinned, reason: ctx.blockedBy === 'budget' ? 'budget' : 'error', ...taskDetail(ctx.toolLoop) } })
  },
}

export const routingModule: RouterlyModule = defineModule({
  manifest: { id: 'routing', version: '0.6.1', dependsOn: { 'reverse-proxy': '^0.6.1', resilience: '^0.6.1' } },
  async migrate() {
    const idsAssigned = await migrateExceptionIds()
    if (idsAssigned > 0) console.log(`[startup] assigned an id to ${idsAssigned} passthrough exception rule(s)`)
    const badTtl = await migrateMemoryCacheTtl()
    if (badTtl > 0) console.log(`[startup] removed an invalid memoryCacheTtl from ${badTtl} llm policy(ies)`)
    const migrated = await migrateProfiles()
    if (migrated > 0) {
       
      console.log(`[startup] migrated ${migrated} record(s) to the multi-kind profile shape`)
    }
    // After migrateProfiles: it reads routingProfileId.
    const clientModel = await migrateClientModelOption()
    if (clientModel > 0) console.log(`[startup] moved the client-model option of ${clientModel} router(s) to the model-preference policy`)
    // After migrateProfiles: it renames retired profile ids. Logs one line per orchestrator itself.
    await migrateOrchestratorProfile()
    await logInertiaWithoutMode()
  },
  register({ container }) {
    container.register(ROUTER, { routeRequest })
    const resilienceStore = container.tryResolve(RESILIENCE_STORE)
    const pipeline = container.resolve(PROXY_PIPELINE)
    pipeline.contribute(auxiliaryIngress)
    pipeline.contribute(makePrepare(resilienceStore))
    pipeline.contribute(memory)
    pipeline.contribute(conversationCacheIngress)
    pipeline.contribute(toolLoopIngress)
    pipeline.contribute(toolLoopMemory)
    pipeline.contribute(toolLoopFailed)
    pipeline.contribute(privacyUpstream)
  },
})
