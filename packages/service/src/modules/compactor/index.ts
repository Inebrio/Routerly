import { defineModule, type Processor, type RouterlyModule } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { hasLaterCandidate } from '../reverse-proxy/candidate-loop.js'
import { estimateInputTokens } from '../routing/policies/context.js'

const DEFAULT_TARGET_PERCENT = 80

/**
 * upstream.prepare processor, once per attempt. It sizes the request against the
 * model of THIS attempt (the router-level context policy only sizes against the
 * requested one). Context check only: it never rewrites the request.
 *
 * Decision order (frozen in ROUT-729 contract.md):
 *   check off -> disabled | no window -> unchecked | fits -> fits
 *   | does not fit and a later candidate exists -> skipped (the lane drops the attempt,
 *     the provider is not called)
 *   | does not fit on the last candidate -> unchecked/last-candidate (the provider is
 *     called, so the client sees the error it sees today).
 */
export const compactorApply: Processor<ProxyContext> = {
  id: 'compactor.apply',
  phase: 'upstream.prepare',
  after: ['budget.upstream', 'openai:inject', 'anthropic:inject'],
  run(ctx) {
    if (ctx.result) return
    // A router reached through an orchestrator is ctx.router here (forwardToRouter swaps it). Passthrough and the orchestrator's own level are untouched.
    if ((ctx.router.kind ?? 'router') !== 'router') return
    const attempt = ctx.attempt // budget.upstream drops it when the candidate is over budget
    if (!attempt) return

    const cfg = ctx.router.compactor
    const modelId = attempt.model.id
    const contextWindow = attempt.model.contextWindow || undefined
    const estimatedTokens = estimateInputTokens(ctx.request)
    const target = contextWindow ? Math.floor((contextWindow * (cfg?.targetPercent ?? DEFAULT_TARGET_PERCENT)) / 100) : undefined

    let outcome: 'fits' | 'skipped' | 'unchecked' | 'disabled'
    let reason: string | undefined
    if (cfg?.contextCheck === false) {
      outcome = 'disabled'
    } else if (!contextWindow) {
      outcome = 'unchecked'
      reason = 'no-context-window'
    } else if (estimatedTokens <= contextWindow) {
      outcome = 'fits'
    } else if (hasLaterCandidate(ctx)) {
      outcome = 'skipped'
      reason = 'exceeds-context-window'
      ctx.skipAttempt = reason
    } else {
      outcome = 'unchecked'
      reason = 'last-candidate'
    }

    ctx.emit?.({
      panel: 'request',
      message: 'compactor:check',
      details: {
        outcome,
        modelId,
        ...(contextWindow ? { contextWindow } : {}),
        estimatedTokens,
        ...(target !== undefined ? { target } : {}),
        ...(reason ? { reason } : {}),
      },
    })
  },
}

export const compactorModule: RouterlyModule = defineModule({
  manifest: {
    id: 'compactor',
    version: '0.6.0',
    dependsOn: { 'reverse-proxy': '^0.6.0' },
  },
  register({ container }) {
    container.resolve(PROXY_PIPELINE).contribute(compactorApply)
  },
})
