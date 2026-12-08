import {
  activeCompactor,
  compactorTriggerTokens,
  COMPACTOR_DEFAULT_TARGET_PERCENT,
  modelHasPromptCache,
  optimizerCacheMode,
  type CompactorCallStat,
  type CompactorConfig,
  type Message,
} from '@routerly/shared'
import { defineModule, type Processor, type RouterlyModule } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { hasLaterCandidate } from '../reverse-proxy/candidate-loop.js'
import { auxiliaryRuleApplies } from '../routing/auxiliary-request.js'
import { estimateInputTokens } from '../routing/request-content.js'
import { dropRestoredPrefix, restoreSentPrefix } from '../optimizers/cache-prefix.js'
import { POLICIES } from './policies/index.js'
import type { PolicyReport } from './policies/types.js'
import { stripThinking } from './policies/thinking.js'

type StepStat = CompactorCallStat['steps'][number]

/**
 * Run the enabled policies in list order on `ctx.request.messages` until the estimate is
 * at or under `target` (`always`: every one, no early stop). Rewrites messages in place on
 * the request object, which on the OpenAI chat and Anthropic lanes is the same object the
 * provider call serialises (ctx.request === ctx.original); on /v1/responses it is the chat
 * view, the only thing that lane sends. Fail open: a throwing or growing policy changes nothing.
 */
async function runPolicies(
  ctx: ProxyContext,
  cfg: CompactorConfig,
  start: number,
  target: number | undefined,
): Promise<{ after: number; steps: StepStat[]; applied: boolean; summary?: CompactorCallStat['summary'] }> {
  const overhead = estimateInputTokens({ ...ctx.request, messages: [] })
  const budget = target === undefined ? Infinity : target - overhead
  const steps: StepStat[] = []
  let after = start
  let applied = false
  let summary: CompactorCallStat['summary']

  const report = (step: StepStat, extra: { reason?: string } = {}): void => {
    steps.push(step)
    ctx.emit?.({ panel: 'request', message: 'compactor:step', details: { ...step, ...extra } })
  }

  for (const step of cfg.policies) {
    if (!step.enabled) {
      ctx.emit?.({ panel: 'request', message: 'compactor:step', details: { id: step.id, outcome: 'skipped', tokensBefore: after, tokensAfter: after, reason: 'disabled' } })
      continue
    }
    if (cfg.mode !== 'always' && target !== undefined && after <= target) break
    const stat = (outcome: StepStat['outcome'], tokensAfter = after): StepStat => ({ id: step.id, outcome, tokensBefore: after, tokensAfter })

    const run = POLICIES[step.id]
    if (!run) {
      report(stat('noop'), { reason: 'not-implemented' })
      continue
    }

    // First rewrite of this request: keep the pristine messages for the next attempt.
    ctx.compactorSnapshot ??= { messages: structuredClone(ctx.request.messages as Message[]) }
    const before = ctx.request.messages as Message[]
    const extra: PolicyReport = {}
    // `cached` only means something for a step that called (or reused) a summary.
    const cachedFlag = (): { cached?: boolean } => (extra.cached === undefined ? {} : { cached: extra.cached })
    try {
      const next = await run({ ctx, messages: before, keep: step.keep, budget, report: extra })
      summary = extra.summary ?? summary
      if (next === before) {
        report({ ...stat('noop'), ...cachedFlag() })
        continue
      }
      ctx.request.messages = next
      const est = estimateInputTokens(ctx.request)
      if (est >= after) {
        ctx.request.messages = before // a policy must shrink the request; one that does not is dropped
        report({ ...stat('noop'), ...cachedFlag() }, { reason: 'no-gain' })
        continue
      }
      report({ ...stat('applied', est), ...cachedFlag() })
      after = est
      applied = true
    } catch (err) {
      summary = extra.summary ?? summary
      ctx.request.messages = before
      ctx.log.warn?.({ err, policy: step.id }, 'compactor policy threw, skipping (fail-open)')
      report(stat('failed'), { reason: err instanceof Error ? err.message : String(err) })
    }
  }
  return { after, steps, applied, ...(summary ? { summary } : {}) }
}

/**
 * upstream.prepare processor, once per attempt. It sizes the request against the
 * model of THIS attempt (the router-level context policy only sizes against the
 * requested one), compacts it when the router's compactor asks for it, and skips the
 * attempt when it cannot fit.
 *
 * Every attempt starts from the pristine request: the first rewrite clones `messages`
 * into ctx.compactorSnapshot and each later attempt restores it before evaluating.
 *
 * Prompt cache (ROUT-1069): when the model of the attempt has one and the router inhibits cache
 * rewrites, the prefix already sent is put back first, so an earlier compaction stays, and
 * `always` / `over-threshold` wait until the request is close to the context limit. A compaction
 * on a provider with prompt cache is a cache rewrite and is recorded as one.
 *
 * Outcome, in order:
 *   compaction triggered -> ran the policies: compacted | target-missed (over target but
 *     within the window, or over the window with the check off) | over the window with the
 *     check on -> skipped (later candidate) / unchecked last-candidate (provider called)
 *   not triggered -> check off -> disabled | no window -> unchecked | fits -> fits
 *     | does not fit -> skipped (later candidate) / unchecked last-candidate.
 */
export const compactorApply: Processor<ProxyContext> = {
  id: 'compactor.apply',
  phase: 'upstream.prepare',
  after: ['budget.upstream', 'openai:inject', 'anthropic:inject'],
  async run(ctx) {
    if (ctx.result) return
    // A router reached through an orchestrator is ctx.router here (forwardToRouter swaps it). Passthrough and the orchestrator's own level are untouched.
    if ((ctx.router.kind ?? 'router') !== 'router') return
    if (auxiliaryRuleApplies(ctx)) return // an accessory request under the router's rule is sent as it is (ROUT-1221)
    const attempt = ctx.attempt // budget.upstream drops it when the candidate is over budget
    if (!attempt) return

    ctx.compactor = undefined
    if (ctx.compactorSnapshot) ctx.request.messages = structuredClone(ctx.compactorSnapshot.messages)
    dropRestoredPrefix(ctx)

    // ROUT-926: a switched-off compactor (saved block, enabled false) acts as if the router had none.
    const cfg = activeCompactor(ctx.router.compactor)
    const modelId = attempt.model.id
    const contextWindow = attempt.model.contextWindow || undefined
    const mode = cfg?.mode ?? 'never'
    const canCompact = !!cfg && mode !== 'never' && Array.isArray(ctx.request.messages) && cfg.policies.some((p) => p.enabled)
    const hasPromptCache = modelHasPromptCache(attempt.model)
    const cacheMode = optimizerCacheMode(hasPromptCache, ctx.router.inhibitCacheRewrites)
    const cacheProtected = cacheMode === 'protected'
    const reusedMessages = canCompact && cacheProtected ? restoreSentPrefix(ctx) : undefined

    const estimatedTokens = estimateInputTokens(ctx.request)
    const target = contextWindow ? Math.floor((contextWindow * (cfg?.targetPercent ?? COMPACTOR_DEFAULT_TARGET_PERCENT)) / 100) : undefined
    const triggerTokens = canCompact ? compactorTriggerTokens(cfg, contextWindow, cacheProtected) : undefined
    const trigger = triggerTokens !== undefined && estimatedTokens > triggerTokens

    let after = estimatedTokens
    let steps: StepStat[] = []
    let applied = false
    let thinkingStripped = 0
    let summary: CompactorCallStat['summary']
    if (trigger) {
      ;({ after, steps, applied, summary } = await runPolicies(ctx, cfg!, estimatedTokens, target))
      if (applied && (attempt.model.provider === 'anthropic' || attempt.model.provider === 'anthropic-oauth')) {
        const stripped = stripThinking(ctx.request.messages as Message[])
        ctx.request.messages = stripped.messages
        thinkingStripped = stripped.removed
      }
    }

    const skip = async (): Promise<{ outcome: 'skipped' | 'unchecked'; reason: string }> => {
      if (!(await hasLaterCandidate(ctx))) return { outcome: 'unchecked', reason: 'last-candidate' }
      ctx.skipAttempt = 'exceeds-context-window'
      return { outcome: 'skipped', reason: 'exceeds-context-window' }
    }

    let outcome: CompactorCallStat['outcome']
    let reason: string | undefined
    if (trigger) {
      if (!contextWindow) {
        outcome = applied ? 'compacted' : 'unchecked'
        if (!applied) reason = 'no-context-window'
      } else if (after > contextWindow) {
        if (cfg?.contextCheck === false) {
          outcome = 'target-missed'
          reason = 'over-window'
        } else ({ outcome, reason } = await skip())
      } else if (after > target!) {
        outcome = 'target-missed'
      } else {
        outcome = applied ? 'compacted' : 'fits'
      }
    } else if (cfg?.contextCheck === false) {
      outcome = 'disabled'
    } else if (!contextWindow) {
      outcome = 'unchecked'
      reason = 'no-context-window'
    } else if (estimatedTokens <= contextWindow) {
      outcome = 'fits'
    } else ({ outcome, reason } = await skip())

    // A skipped attempt sends nothing: no provider cache is rewritten.
    const cacheRewrite = applied && hasPromptCache && outcome !== 'skipped'
    const promptCache = cacheMode === 'none' ? undefined : cacheMode

    if (trigger) {
      ctx.compactor = {
        modelId,
        contextWindow: contextWindow ?? 0,
        target: target ?? 0,
        tokensBefore: estimatedTokens,
        tokensAfter: after,
        outcome,
        steps,
        ...(summary ? { summary } : {}),
        ...(promptCache ? { promptCache } : {}),
        ...(cacheRewrite ? { cacheRewrite: true as const } : {}),
      }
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
        ...(trigger ? { tokensBefore: estimatedTokens, tokensAfter: after } : {}),
        ...(thinkingStripped ? { thinkingStripped } : {}),
        ...(summary ? { summary } : {}),
        ...(canCompact && promptCache ? { promptCache } : {}),
        ...(cacheProtected && triggerTokens !== undefined ? { triggerTokens } : {}),
        ...(reusedMessages ? { reusedMessages } : {}),
        ...(cacheRewrite ? { cacheRewrite: true } : {}),
      },
    })
  },
}

export const compactorModule: RouterlyModule = defineModule({
  manifest: {
    id: 'compactor',
    version: '0.6.1',
    dependsOn: { 'reverse-proxy': '^0.6.1' },
  },
  register({ container }) {
    container.resolve(PROXY_PIPELINE).contribute(compactorApply)
  },
})
