// packages/service/src/modules/guardrails.ts
import { defineModule, shortCircuit, type Processor, type RouterlyModule } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { checkGuardrails, buildRequestInjection, injectingRules } from './guardrails.js'
import { requestPrefix } from './checked-memory.js'
import { requestSegments, responseSegments } from './request-text.js'
import { checkRequest } from './request-check.js'
import { applyJudgeBudget } from './budget-answer.js'
import { BudgetExceededError } from '../reverse-proxy/execute.js'
import {
  buildContentFilterBlock,
  writeOpenAIStreamingBlock,
  assembledResponseText,
  wrapWithResponseGuardrail,
} from '../reverse-proxy/helpers.js'

/**
 * The start of the conversation, for rules that judge once per tool-call turn. At ingress: PII, the optimizers
 * and the injection rewrite these messages later, on the same object.
 */
const ingress: Processor<ProxyContext> = {
  id: 'guardrail.ingress',
  phase: 'ingress',
  run(ctx) {
    // An orchestrator's candidates bring their own rules, unknown here.
    if (ctx.router.kind !== 'orchestrator' && !ctx.router.guardrails?.rules.some((r) => r.requestRounds === 'first')) return
    const prefix = requestPrefix(ctx.original, ctx.protocol === 'anthropic' ? 'messages' : ctx.responsesApi ? 'responses' : 'chat')
    if (prefix) ctx.requestPrefix = prefix
  },
}

const request: Processor<ProxyContext> = {
  id: 'guardrail.request',
  phase: 'request.preprocess',
  after: ['pii.input'],
  async run(ctx) {
    if (ctx.result) return
    const guardrails = ctx.router.guardrails
    if (!guardrails) return
    const pctx = { routerId: ctx.router.id, router: ctx.router, ...(ctx.token ? { token: ctx.token } : {}), ...(ctx.emit ? { emit: ctx.emit } : {}), ...(ctx.orchestratorId ? { orchestratorId: ctx.orchestratorId } : {}), ...(ctx.auxiliary ? { auxiliary: ctx.auxiliary } : {}), ...(ctx.traceId ? { traceId: ctx.traceId } : {}) }
    let result: Awaited<ReturnType<typeof checkRequest>>
    try {
      result = await checkRequest({
        // Responses: the client's body, as the Passthrough reads it. The chat view drops the items it cannot
        // express, which the Passthrough fallback still forwards. The mask covers what PII left unmasked.
        segments: requestSegments(ctx.responsesApi ? ctx.original : ctx.request),
        piiLayers: ctx.piiJudge,
        guardrails,
        pctx,
        log: ctx.log,
        // Passthrough never skips: what it forwards is not what was judged here.
        continuation: ctx.router.kind === 'passthrough' ? undefined : ctx.requestPrefix,
      })
    } catch (err: unknown) {
      if (!(err instanceof BudgetExceededError)) throw err
      // A candidate's request judge is not the last word: the orchestrator tries the next candidate.
      const final = !(ctx.orchestratorId && ctx.router.id !== ctx.orchestratorId)
      return shortCircuit(applyJudgeBudget(ctx, 'request', final))
    }
    if (result.triggered) {
      if (result.block) {
        ctx.blockedBy = result.triggered
        if (ctx.stream) {
          // buildContentFilterBlock is JSON-only; the streaming request-block has its
          // own wire form (hijack + SSE content_filter chunk + [DONE]).
          await writeOpenAIStreamingBlock(ctx)
        } else {
          // Plan 4 owns the wire-faithful content_filter payload shape; this reuses it unchanged.
          ctx.result = buildContentFilterBlock(ctx)
        }
        return shortCircuit(ctx.result)
        // ponytail: driver stops the pipeline on shortCircuit; usage.finalize still runs (finalize is "always").
      }
      // Matched but non-blocking (log-only): record the trigger for internal usage attribution.
      if (result.log) ctx.guardrailTriggered = result.triggered
    }
    // No block: steer the serving model via the opt-in injection (wire-payload change allowed as a guardrail feature).
    const injection = buildRequestInjection(guardrails)
    if (injection) {
      ctx.requestInjection = injection
      ctx.emit?.({
        panel: 'request',
        message: 'guardrail:injected',
        details: { target: 'request', rules: injectingRules(guardrails), chars: injection.length },
        content: { injection },
      })
    }
  },
}

const response: Processor<ProxyContext> = {
  id: 'guardrail.response',
  phase: 'response.postprocess',
  after: ['pii.output'], // wraps SECOND, so it sees already-PII-scrubbed text (matches today's inline order).
  async run(ctx) {
    // Asymmetry: response guardrails are an OpenAI-lane concern only (routes/anthropic.ts has none).
    if (ctx.protocol !== 'openai') return
    if (ctx.result?.kind === 'block') return
    const guardrails = ctx.router.guardrails
    if (!guardrails) return
    const pctx = { routerId: ctx.router.id, router: ctx.router, ...(ctx.token ? { token: ctx.token } : {}), ...(ctx.emit ? { emit: ctx.emit } : {}), ...(ctx.orchestratorId ? { orchestratorId: ctx.orchestratorId } : {}), ...(ctx.auxiliary ? { auxiliary: ctx.auxiliary } : {}), ...(ctx.traceId ? { traceId: ctx.traceId } : {}) }
    if (ctx.result?.kind === 'stream') {
      // Streaming: header already set by egress when the stream opened (unconditional,
      // block-or-not), no header call needed here. WRAP the (already-PII-wrapped)
      // iterator with the SSE-buffering guardrail transform.
      ctx.result.body = wrapWithResponseGuardrail(
        ctx.result.body as AsyncIterable<unknown>,
        ctx.router,
        pctx,
        ctx.log,
        ctx,
      )
      return
    }
    if (ctx.result?.kind !== 'json') return
    // Non-streaming JSON: check the assembled content in place.
    const content = assembledResponseText(ctx)
    if (!content) return
    let result: Awaited<ReturnType<typeof checkGuardrails>>
    try {
      result = await checkGuardrails('response', responseSegments(content), guardrails, pctx, ctx.log)
    } catch (err: unknown) {
      if (!(err instanceof BudgetExceededError)) throw err
      applyJudgeBudget(ctx, 'response', true)
      return
    }
    if (result.evaluated.length > 0) {
      ctx.emit?.({ panel: 'response', message: 'guardrail:evaluated', details: { target: 'response', rules: result.evaluated } })
    }
    if (result.triggered) {
      const blockMessage = result.blockMessage ?? 'Response blocked by content guardrails.'
      ctx.emit?.({ panel: 'response', message: 'guardrail:response-triggered', details: { rule: result.triggered, target: 'response', block: result.block, log: result.log, blockMessage } })
      if (result.block) {
        ctx.blockedBy = result.triggered
        ctx.result = buildContentFilterBlock(ctx)
      } else if (result.log) {
        ctx.guardrailTriggered = result.triggered
      }
    }
  },
}

export const guardrailsModule: RouterlyModule = defineModule({
  manifest: { id: 'guardrails', version: '0.6.1', dependsOn: { 'reverse-proxy': '^0.6.1' } },
  register({ container }) {
    const pipeline = container.resolve(PROXY_PIPELINE)
    pipeline.contribute(ingress)
    pipeline.contribute(request)
    pipeline.contribute(response)
  },
})
