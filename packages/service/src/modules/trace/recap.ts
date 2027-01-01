/**
 * The synthetic level of the trace: one entry that answers "what happened to
 * this request" without reading the other N.
 *
 * Purely derived — every number comes from an entry already in the buffer, so
 * the recap can never disagree with the detail below it. It is built here, once,
 * rather than in each consumer: the dashboard summary, the console print and any
 * exporter read the same aggregate.
 */
import type { TraceEntry } from '@routerly/shared'

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

/** Sums the per-entity counters `pii:evaluated` carries. */
function redactedCount(entry: TraceEntry | undefined): number {
  const counts = entry?.details.counts
  if (!counts || typeof counts !== 'object') return 0
  return Object.values(counts as Record<string, unknown>).reduce<number>((t, v) => t + num(v), 0)
}

/**
 * The candidate router that answered or blocked the request, when an orchestrator forwarded it (ROUT-943): its
 * entries count with the orchestrator's own, the entries of candidates that failed do not.
 */
function servingRouterId(entries: TraceEntry[]): string | undefined {
  const serving = entries.filter((e) => e.router && (
    e.message === 'model:success'
    || ((e.message === 'guardrail:triggered' || e.message === 'guardrail:response-triggered') && e.details.block === true)
  ));
  return serving.at(-1)?.router?.id;
}

export function buildRecap(entries: TraceEntry[], durationMs: number): TraceEntry {
  const of = (message: string, panel?: string): TraceEntry[] =>
    entries.filter((e) => e.message === message && (panel === undefined || e.panel === panel))
  const servingId = servingRouterId(entries)
  const counted = (e: TraceEntry): boolean => e.router === undefined || e.router.id === servingId
  const sum = (list: TraceEntry[], key: string): number =>
    list.reduce((total, e) => total + num(e.details[key]), 0)

  // Panels split the client's completion from Routerly's own LLM calls (routing,
  // guardrail judge): mixing them would report the router's spend as the user's.
  const attempts = of('model:request', 'request')
  const served = of('model:success', 'response')
  const failed = of('model:error', 'response')
  // Routerly's own calls: llm models and decision models (a failed decision call counts, at cost 0).
  const overhead = [
    ...of('model:success', 'router-response'),
    ...of('decision:ok', 'router-response'),
    ...of('decision:error', 'router-response'),
  ]
  // One call without a known price makes the total unknown, never a partial sum (ROUT-547, ROUT-663).
  // A subscription call counts 0 in the cost, whatever its price (ROUT-1339): it never makes the total unknown.
  const isSub = (e: TraceEntry): boolean => e.details.billing === 'subscription'
  const overheadUnknown = overhead.some((e) => !isSub(e) && (e.details.totalCostUsd === null || e.details.tokensUnknown === true))
  // Subscription billing (ROUT-1339): only when every call of the panel, served or failed, is on a subscription
  // model; a paid attempt, even a failed one, removes it. Mixed calls keep the sum of the known costs.
  const allSubscription = (list: TraceEntry[]): boolean => list.length > 0 && list.every(isSub)
  const subscription = served.length > 0 && allSubscription([...served, ...failed])
  const overheadSubscription = allSubscription(overhead)
  const last = served[served.length - 1]
  const tokensUnknown = served.some((e) => e.details.tokensUnknown === true)
  // A served call without a known price makes the total unknown, never a partial sum of the priced ones:
  // calculateCost returns null for a model with no price, and num(null) would turn it into 0 (ROUT-986).
  const costUnknown = served.some((e) => !isSub(e) && typeof e.details.totalCostUsd !== 'number')

  const rules = [...of('guardrail:evaluated', 'request'), ...of('guardrail:evaluated', 'response')]
    .flatMap((e) => (Array.isArray(e.details.rules) ? (e.details.rules as Array<Record<string, unknown>>) : []))
  const triggered = [...of('guardrail:triggered', 'request'), ...of('guardrail:response-triggered', 'response')]
  const blockedBy = triggered.find((e) => e.details.block === true)
  const injected = of('guardrail:injected').length

  const steps = of('optimizer:step').filter(counted)
  const applied = steps.filter((e) => e.details.outcome === 'applied')

  const checks = of('compactor:check')
  const lastCheck = checks[checks.length - 1]
  const compactorSteps = of('compactor:step')
  const compactorBefore = lastCheck ? num(lastCheck.details.tokensBefore ?? lastCheck.details.estimatedTokens) : 0
  const compactorAfter = lastCheck ? num(lastCheck.details.tokensAfter ?? lastCheck.details.estimatedTokens) : 0

  // Every PII evaluation of the counted routers (an orchestrator's own and its serving candidate's), not only the first.
  const piiRequest = of('pii:evaluated', 'request').filter(counted)
  const piiResponse = of('pii:evaluated', 'response').filter(counted)
  const redactedTotal = (list: TraceEntry[]): number => list.reduce((t, e) => t + redactedCount(e), 0)

  // The raw passthrough lane has no model:* entries: its verdict is the usage
  // outcome it records (success | error | blocked), mirrored in passthrough:outcome.
  const passthrough = of('passthrough:outcome').at(-1)
  const passthroughOutcome = passthrough
    ? passthrough.details.outcome === 'success' ? 'ok' : text(passthrough.details.outcome) ?? 'error'
    : undefined

  const outcome = blockedBy ? 'blocked' : served.length > 0 ? 'ok' : failed.length > 0 ? 'error' : passthroughOutcome ?? 'incomplete'

  // Without any completion call the usage is either measured as zero (the call failed or was blocked) or
  // not measured at all (the passthrough lane, or an incomplete request): the recap says which, never 0 for the latter.
  const unmeasured = served.length === 0 && (passthrough !== undefined || outcome === 'incomplete')

  return {
    panel: 'router-response',
    message: 'trace:recap',
    details: {
      outcome,
      durationMs,
      ...(text(last?.details.modelId ?? passthrough?.details.modelId)
        ? { model: text(last?.details.modelId ?? passthrough?.details.modelId) }
        : {}),
      ...(text(attempts[attempts.length - 1]?.details.provider)
        ? { provider: text(attempts[attempts.length - 1]?.details.provider) }
        : {}),
      attempts: attempts.length,
      // A served call without usage (web providers) makes the totals unmeasured:
      // the recap says so instead of summing it as 0 (ROUT-663).
      ...(tokensUnknown
        ? { tokensUnknown: true, costUsd: null }
        : unmeasured
          ? { costUsd: null }
          : {
              tokens: {
                input: sum(served, 'inputTokens'),
                // Only when a served attempt reported cache reads (ROUT-1135).
                ...(served.some((e) => e.details.cachedInputTokens !== undefined) ? { cachedInput: sum(served, 'cachedInputTokens') } : {}),
                output: sum(served, 'outputTokens'),
              },
              costUsd: costUnknown ? null : sum(served, 'totalCostUsd'),
              ...(subscription ? { billing: 'subscription' } : {}),
              ...(last?.details.tokensPerSec != null ? { tokensPerSec: num(last.details.tokensPerSec) } : {}),
            }),
      ...(served.length > 0 ? { latencyMs: sum(served, 'latencyMs') } : {}),
      ...(last?.details.ttftMs != null ? { ttftMs: num(last.details.ttftMs) } : {}),
      // Routerly's own calls, kept apart so "what did this request cost me" stays
      // the client-facing number and the router's overhead is still visible.
      ...(overhead.length > 0
        ? { overhead: { calls: overhead.length, costUsd: overheadUnknown ? null : sum(overhead, 'totalCostUsd'), ...(overheadSubscription ? { billing: 'subscription' } : {}) } }
        : {}),
      ...(rules.length > 0 || injected > 0 || blockedBy
        ? {
            guardrails: {
              // Counted only when something was evaluated or injected: a judge over budget blocks with
              // nothing measured, which is not zero (RLY-739).
              ...(rules.length > 0 || injected > 0
                ? {
                    rules: rules.length,
                    triggered: rules.filter((r) => r.outcome === 'triggered').length,
                    skipped: rules.filter((r) => r.outcome === 'skipped').length,
                    injected,
                  }
                : {}),
              ...(blockedBy ? { blockedBy: text(blockedBy.details.rule) ?? true } : {}),
            },
          }
        : {}),
      ...(piiRequest.length > 0 || piiResponse.length > 0
        ? { pii: { request: redactedTotal(piiRequest), response: redactedTotal(piiResponse) } }
        : {}),
      ...(steps.length > 0
        ? {
            optimizers: {
              steps: steps.length,
              applied: applied.length,
              rolledBack: steps.filter((e) => e.details.outcome === 'rolled-back').length,
              savedTokens: sum(applied, 'saved'),
            },
          }
        : {}),
      ...(lastCheck
        ? {
            compactor: {
              checks: checks.length,
              skipped: checks.filter((e) => e.details.outcome === 'skipped').length,
              outcome: text(lastCheck.details.outcome) ?? 'unknown',
              modelId: text(lastCheck.details.modelId) ?? 'unknown',
              tokensBefore: compactorBefore,
              tokensAfter: compactorAfter,
              steps: compactorSteps.length,
              applied: compactorSteps.filter((e) => e.details.outcome === 'applied').length,
              savedTokens: Math.max(0, compactorBefore - compactorAfter),
              ...(lastCheck.details.cacheRewrite === true ? { cacheRewrite: true } : {}),
            },
          }
        : {}),
      ...(failed.length > 0
        ? {
            errors: failed.map((e) => ({
              model: text(e.details.modelId) ?? 'unknown',
              error: text(e.details.error) ?? 'unknown',
            })),
          }
        : {}),
    },
  }
}
