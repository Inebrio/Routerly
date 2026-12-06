import {
  optimizerCacheMode,
  optimizerSkippedByCache,
  type ChatCompletionRequest,
  type Message,
  type OptimizerCacheMode,
  type OptimizerId,
  type OptimizerResult,
  type OptimizerStep,
  type RouterConfig,
} from '@routerly/shared'
import type { ProxyContext } from '../reverse-proxy/context.js'
import type { OptimizerRegistry } from './registry.js'
import { restoreInPlace } from './core.js'
import { passesSafetyGate } from './gate.js'
import { tokensOf } from './messages.js'
import { CACHE_SKIP_REASON, requestHasPromptCache } from './prompt-cache.js'

/** Per-step token delta produced by a dry-run preview. */
export interface PreviewStepResult {
  id: OptimizerId
  before: number
  after: number
  /**
   * The prompt as this step left it. Always present, including when the step
   * changed nothing, so a caller can diff consecutive states without tracking
   * which step was the last one to touch the prompt (T63).
   */
  messages: Message[]
  /**
   * Set when the step produced a change that was then rejected — by the lossy
   * safety gate or by its own `validate` — and rolled back. `before === after`
   * on its own cannot tell that apart from a step that simply had nothing to do,
   * and the difference is exactly what a threshold needs tuning for.
   */
  rolledBack?: boolean
  /**
   * Why the step did nothing, from the optimizer's own `explain()`. Present only
   * when the step was configured, enabled, and declined to run. A step that ran
   * and changed nothing has no reason to give: `before === after` says it all.
   */
  skipReason?: string
  /** Set when the step is skipped to keep a provider's prompt cache (ROUT-1068); surfaces translate it. */
  skipCode?: 'prompt-cache'
}

/** Result of a dry-run optimizer preview over sample messages. */
export interface PreviewResult {
  estimatedTokensBefore: number
  estimatedTokensAfter: number
  perStep: PreviewStepResult[]
  /** The prompt the whole pipeline would forward. Diff it against the sample to see the net effect. */
  messages: Message[]
  /** How prompt cache affects this pipeline for the named model, or the router's candidates (ROUT-1068). */
  cacheMode: OptimizerCacheMode
}

export interface PreviewInput {
  registry: OptimizerRegistry | undefined
  sampleMessages: Message[]
  steps: OptimizerStep[]
  /** Optional router the preview runs "as" — only its config is read; nothing is written. */
  router?: RouterConfig
  /**
   * Model id the sample is addressed to. `headroom` sizes its budget on the
   * requested model's context window, so without one it has nothing to compare
   * against and reports why instead.
   */
  model?: string
}

// A no-op logger: the pure runner never touches the network or a real request,
// but optimizers/core's decision path reads ctx.log on some branches.
const NOOP_LOG = {
  warn() {},
  error() {},
  info() {},
  debug() {},
  fatal() {},
  trace() {},
  child() {
    return NOOP_LOG
  },
} as unknown as ProxyContext['log']

/**
 * Build a minimal ProxyContext sufficient for an optimizer's supports/optimize/
 * validate/recover to run against sample messages. It carries no reply, no route,
 * and no upstream: optimizers only read ctx.request and ctx.router.optimizers.
 *
 * The model name is what `headroom` sizes its budget against. When the caller
 * names one of the configured models, the step fires here exactly as it does
 * live. Naming none leaves the field empty, so headroom finds no window and
 * says the sample is addressed to no model rather than inventing a budget or
 * naming a placeholder the reader would go looking for in the model list.
 */
function buildPreviewContext(messages: Message[], router: RouterConfig, model: string): ProxyContext {
  // Same object for request and original — the in-place mutation contract in core.ts
  // assumes ctx.request === ctx.original for the Anthropic lane. Cloning keeps the
  // caller's sampleMessages untouched.
  const request = { model, messages: structuredClone(messages) } as ChatCompletionRequest
  return {
    protocol: 'openai',
    log: NOOP_LOG,
    router,
    routerId: router.id,
    traceId: 'preview',
    original: request,
    request,
    stream: false,
    passthrough: false,
  } as unknown as ProxyContext
}

/**
 * Dry-run the given optimizer steps over sample messages and report per-step and
 * total token deltas. Pure: no upstream call, no config write, no reply. Mirrors
 * core.ts's applyProcessor decision logic exactly — snapshot → optimize → (lossy)
 * safety gate → validate → rollback-on-failure — so a lossy step that would fail
 * the gate is reported unchanged (before === after), just as it would be dropped live.
 */
export async function runPreview(input: PreviewInput): Promise<PreviewResult> {
  const { registry, sampleMessages, steps } = input
  // The fake router's optimizers.steps drives per-optimizer threshold lookup
  // (ccr/headroom/relevance read ctx.router.optimizers.steps.find(...)).
  const base = input.router ?? ({ id: 'preview' } as RouterConfig)
  const router = { ...base, optimizers: { steps } }
  const ctx = buildPreviewContext(sampleMessages, router, input.model ?? '')
  const req = ctx.request

  const estimatedTokensBefore = tokensOf(req.messages ?? [])
  const perStep: PreviewStepResult[] = []
  // The sample is a conversation never sent before: all of it is new, so only the gate applies.
  const cacheMode = optimizerCacheMode(await requestHasPromptCache(router, undefined, input.model), router.inhibitCacheRewrites)

  for (const step of steps) {
    const before = tokensOf(req.messages ?? [])
    let after = before
    let rolledBack = false

    const optimizer = step.enabled ? registry?.get(step.id) : undefined
    let skipReason: string | undefined
    const keepsCache = !!optimizer && optimizerSkippedByCache(step.id, cacheMode)
    if (keepsCache) {
      skipReason = CACHE_SKIP_REASON
    } else if (optimizer && !optimizer.supports(ctx)) {
      skipReason = optimizer.explain?.(ctx)
    } else if (optimizer) {
      const snapshot = structuredClone(req)
      let result: OptimizerResult | undefined
      try {
        result = await optimizer.optimize(ctx)
      } catch {
        restoreInPlace(req, snapshot)
      }
      if (result) {
        const rejected =
          (optimizer.klass === 'lossy' && !passesSafetyGate(result)) ||
          !optimizer.validate(ctx, result)
        if (rejected) {
          restoreInPlace(req, snapshot)
          optimizer.recover?.(ctx, result)
          rolledBack = result.changed
        } else {
          after = tokensOf(req.messages ?? [])
        }
      }
    }

    perStep.push({
      id: step.id,
      before,
      after,
      messages: structuredClone(req.messages ?? []),
      ...(rolledBack ? { rolledBack: true } : {}),
      ...(skipReason ? { skipReason } : {}),
      ...(keepsCache ? { skipCode: 'prompt-cache' as const } : {}),
    })
  }

  return {
    estimatedTokensBefore,
    estimatedTokensAfter: tokensOf(req.messages ?? []),
    perStep,
    messages: structuredClone(req.messages ?? []),
    cacheMode,
  }
}
