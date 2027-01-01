import { describe, it, expect } from 'vitest'
import type { TraceEntry } from '@routerly/shared'
import { buildRecap } from './recap.js'

const e = (panel: string, message: string, details: Record<string, unknown> = {}): TraceEntry =>
  ({ panel, message, details })

describe('buildRecap', () => {
  it('is a router-response entry named trace:recap', () => {
    const recap = buildRecap([], 5)
    expect(recap.panel).toBe('router-response')
    expect(recap.message).toBe('trace:recap')
    expect(recap.details).toMatchObject({ outcome: 'incomplete', durationMs: 5, attempts: 0 })
  })

  it('takes the outcome of the raw passthrough lane from passthrough:outcome (ROUT-667)', () => {
    const recap = (outcome: string) => buildRecap([
      e('passthrough', 'passthrough:request', { method: 'POST' }),
      e('passthrough', 'passthrough:upstream', { status: 401, modelId: 'gpt-4.1-nano' }),
      e('passthrough', 'passthrough:outcome', { outcome, modelId: 'gpt-4.1-nano' }),
    ], 3).details
    expect(recap('error')).toMatchObject({ outcome: 'error', model: 'gpt-4.1-nano' })
    expect(recap('success')).toMatchObject({ outcome: 'ok', model: 'gpt-4.1-nano' })
    expect(recap('blocked')).toMatchObject({ outcome: 'blocked' })
  })

  it('marks tokens, cost and speed as unknown when a served call had no usage (ROUT-663)', () => {
    const d = buildRecap([
      e('request', 'model:request', { modelId: 'claude-web', provider: 'anthropic-web' }),
      e('response', 'model:success', { modelId: 'claude-web', tokensUnknown: true, latencyMs: 400, ttftMs: 120 }),
    ], 500).details
    expect(d).toMatchObject({ outcome: 'ok', tokensUnknown: true, costUsd: null, latencyMs: 400, ttftMs: 120 })
    expect(d.tokens).toBeUndefined()
    expect(d.tokensPerSec).toBeUndefined()
  })

  it('sums the completion calls and keeps the router overhead apart', () => {
    const recap = buildRecap(
      [
        e('router-request', 'model:request', { modelId: 'router-m', provider: 'ollama' }),
        e('router-response', 'model:success', { modelId: 'router-m', inputTokens: 500, outputTokens: 5, totalCostUsd: 0.0001 }),
        e('request', 'model:request', { modelId: 'gpt-4o', provider: 'openai' }),
        e('response', 'model:error', { modelId: 'gpt-4o', error: 'upstream 500' }),
        e('request', 'model:request', { modelId: 'claude', provider: 'anthropic' }),
        e('response', 'model:success', {
          modelId: 'claude', inputTokens: 100, cachedInputTokens: 40, outputTokens: 20,
          totalCostUsd: 0.003, latencyMs: 900, ttftMs: 300, tokensPerSec: 133,
        }),
      ],
      1_200,
    )
    expect(recap.details).toMatchObject({
      outcome: 'ok',
      model: 'claude',
      provider: 'anthropic',
      attempts: 2,
      tokens: { input: 100, cachedInput: 40, output: 20 },
      costUsd: 0.003,
      latencyMs: 900,
      ttftMs: 300,
      tokensPerSec: 133,
      overhead: { calls: 1, costUsd: 0.0001 },
      errors: [{ model: 'gpt-4o', error: 'upstream 500' }],
    })
  })

  it('reports error when every attempt failed', () => {
    const recap = buildRecap(
      [e('request', 'model:request', { modelId: 'm' }), e('response', 'model:error', { modelId: 'm', error: 'timeout' })],
      10,
    )
    expect(recap.details.outcome).toBe('error')
  })

  it('reports blocked, and by which rule, whichever side blocked', () => {
    const request = buildRecap(
      [e('request', 'guardrail:triggered', { rule: 'topic:legal', block: true })],
      10,
    )
    expect(request.details).toMatchObject({ outcome: 'blocked', guardrails: { blockedBy: 'topic:legal' } })

    const response = buildRecap(
      [
        e('response', 'model:success', { modelId: 'm' }),
        e('response', 'guardrail:response-triggered', { rule: 'moderation', block: true }),
      ],
      10,
    )
    expect(response.details).toMatchObject({ outcome: 'blocked', guardrails: { blockedBy: 'moderation' } })
  })

  it('counts guardrail rules by outcome, and a log-only trigger does not block', () => {
    const recap = buildRecap(
      [
        e('request', 'guardrail:evaluated', {
          rules: [
            { rule: 'regex', outcome: 'passed' },
            { rule: 'topic:a', outcome: 'triggered' },
            { rule: 'topic:b', outcome: 'skipped' },
          ],
        }),
        e('request', 'guardrail:triggered', { rule: 'topic:a', block: false, log: true }),
        e('request', 'guardrail:injected', { chars: 42 }),
      ],
      10,
    )
    expect(recap.details).toMatchObject({
      outcome: 'incomplete',
      guardrails: { rules: 3, triggered: 1, skipped: 1, injected: 1 },
    })
    expect((recap.details.guardrails as Record<string, unknown>).blockedBy).toBeUndefined()
  })

  // RLY-739: a judge over budget evaluated nothing, so there is nothing to count.
  it('a judge over budget blocks without inventing rule counters', () => {
    const recap = buildRecap([e('request', 'guardrail:triggered', { rule: 'budget', block: true })], 10)
    expect(recap.details.outcome).toBe('blocked')
    expect(recap.details.guardrails).toEqual({ blockedBy: 'budget' })
  })

  it('a candidate skipped for its judge budget adds no guardrail section', () => {
    const recap = buildRecap(
      [e('request', 'guardrail:triggered', { rule: 'budget', block: false }), e('response', 'model:success', { modelId: 'm' })],
      10,
    )
    expect(recap.details.outcome).toBe('ok')
    expect(recap.details.guardrails).toBeUndefined()
  })

  it('adds up the PII redactions per side', () => {
    const recap = buildRecap(
      [
        e('request', 'pii:evaluated', { counts: { EMAIL: 2, PHONE: 1 } }),
        e('response', 'pii:evaluated', { counts: {} }),
      ],
      10,
    )
    expect(recap.details.pii).toEqual({ request: 3, response: 0 })
  })

  it('counts optimizer steps and only credits the applied ones with the saving', () => {
    const recap = buildRecap(
      [
        e('request', 'optimizer:step', { id: 'a', outcome: 'applied', saved: 120 }),
        e('request', 'optimizer:step', { id: 'b', outcome: 'rolled-back', saved: 0 }),
        e('request', 'optimizer:step', { id: 'c', outcome: 'skipped' }),
      ],
      10,
    )
    expect(recap.details.optimizers).toEqual({ steps: 3, applied: 1, rolledBack: 1, savedTokens: 120 })
  })

  it('summarizes compactor checks: last check wins, steps counted, saving never negative', () => {
    const recap = buildRecap(
      [
        e('request', 'compactor:check', { outcome: 'skipped', modelId: 'small', estimatedTokens: 9000, reason: 'exceeds-context-window' }),
        e('request', 'compactor:check', { outcome: 'compacted', modelId: 'big', estimatedTokens: 9000, tokensBefore: 9000, tokensAfter: 4000 }),
        e('request', 'compactor:step', { id: 'clear-tool-results', outcome: 'applied', tokensBefore: 9000, tokensAfter: 4000 }),
        e('request', 'compactor:step', { id: 'condense', outcome: 'noop', tokensBefore: 4000, tokensAfter: 4000 }),
      ],
      10,
    )
    expect(recap.details.compactor).toEqual({
      checks: 2, skipped: 1, outcome: 'compacted', modelId: 'big',
      tokensBefore: 9000, tokensAfter: 4000, steps: 2, applied: 1, savedTokens: 5000,
    })
  })

  it('says when the last check rewrote a provider prompt cache (ROUT-1069)', () => {
    const recap = buildRecap([e('request', 'compactor:check', { outcome: 'compacted', modelId: 'm', estimatedTokens: 900, cacheRewrite: true })], 10)
    expect(recap.details.compactor).toMatchObject({ cacheRewrite: true })
  })

  it('falls back to the estimate when the check carries no before/after (nothing compacted)', () => {
    const recap = buildRecap([e('request', 'compactor:check', { outcome: 'fits', modelId: 'm', estimatedTokens: 300 })], 10)
    expect(recap.details.compactor).toMatchObject({ outcome: 'fits', tokensBefore: 300, tokensAfter: 300, savedTokens: 0, steps: 0 })
  })

  it('omits the sections a request never went through', () => {
    const details = buildRecap([e('response', 'model:success', { modelId: 'm' })], 10).details
    expect(details.guardrails).toBeUndefined()
    expect(details.pii).toBeUndefined()
    expect(details.optimizers).toBeUndefined()
    expect(details.compactor).toBeUndefined()
    expect(details.overhead).toBeUndefined()
    expect(details.errors).toBeUndefined()
  })
})

describe('buildRecap router overhead with decision models (ROUT-893)', () => {
  const overhead = (...list: TraceEntry[]) => buildRecap(list, 1).details.overhead
  const llm = e('router-response', 'model:success', { totalCostUsd: 0.001 })

  it('adds decision calls to the llm ones, failures at cost 0', () => {
    expect(overhead(llm, e('router-response', 'decision:ok', { totalCostUsd: 0.002 }), e('router-response', 'decision:error', { totalCostUsd: 0 })))
      .toEqual({ calls: 3, costUsd: 0.003 })
  })

  it('is unknown when a call has no known price or no measured tokens', () => {
    expect(overhead(llm, e('router-response', 'decision:ok', { totalCostUsd: null }))).toEqual({ calls: 2, costUsd: null })
    expect(overhead(e('router-response', 'model:success', { tokensUnknown: true }))).toEqual({ calls: 1, costUsd: null })
  })

  it('is absent with no routing call', () => {
    expect(overhead()).toBeUndefined()
  })

  // ROUT-943: an orchestrator's candidates. Only the orchestrator's own entries and those of the candidate that served
  // (or blocked) the request count for PII and optimizer steps; guardrail entries count for every candidate.
  it('counts PII and optimizer steps of the serving candidate, not of the candidates that failed', () => {
    const tagged = (id: string, entry: TraceEntry): TraceEntry => ({ ...entry, router: { id, name: id } })
    const d = buildRecap([
      e('request', 'pii:evaluated', { counts: { EMAIL: 1 } }),
      tagged('A', e('request', 'pii:evaluated', { counts: { EMAIL: 2 } })),
      tagged('A', e('optimizer', 'optimizer:step', { outcome: 'applied', saved: 10 })),
      tagged('B', e('request', 'pii:evaluated', { counts: { PHONE: 5 } })),
      tagged('B', e('optimizer', 'optimizer:step', { outcome: 'applied', saved: 99 })),
      tagged('A', e('response', 'model:success', { modelId: 'm', latencyMs: 1 })),
      tagged('A', e('request', 'guardrail:evaluated', { rules: [{ outcome: 'skipped' }] })),
    ], 1).details
    expect(d.pii).toEqual({ request: 3, response: 0 })
    expect(d.optimizers).toMatchObject({ steps: 1, applied: 1, savedTokens: 10 })
  })

  it('a candidate that blocked the request counts as the serving one', () => {
    const d = buildRecap([
      { panel: 'request', message: 'pii:evaluated', details: { counts: { EMAIL: 1 } }, router: { id: 'A', name: 'A' } },
      { panel: 'request', message: 'guardrail:triggered', details: { rule: 'x', block: true }, router: { id: 'A', name: 'A' } },
      { panel: 'request', message: 'pii:evaluated', details: { counts: { PHONE: 9 } }, router: { id: 'B', name: 'B' } },
    ], 1).details
    expect(d).toMatchObject({ outcome: 'blocked', pii: { request: 1, response: 0 } })
  })
})

describe('buildRecap cost and usage when the price or the usage is not known (ROUT-986)', () => {
  const served = (modelId: string, details: Record<string, unknown> = {}) =>
    e('response', 'model:success', { modelId, inputTokens: 10, outputTokens: 5, latencyMs: 100, ...details })

  it('reports cost null, not 0, when the only served call has no price', () => {
    const d = buildRecap([served('haiku', { totalCostUsd: null })], 200).details
    expect(d).toMatchObject({ outcome: 'ok', costUsd: null, tokens: { input: 10, output: 5 }, latencyMs: 100 })
  })

  it('reports cost null when one served call of a fallback chain has no price, never a partial sum', () => {
    const d = buildRecap([
      e('request', 'model:request', { modelId: 'a' }),
      e('response', 'model:error', { modelId: 'a', error: 'upstream 500' }),
      e('request', 'model:request', { modelId: 'b' }),
      served('b', { totalCostUsd: 0.002 }),
      e('request', 'model:request', { modelId: 'c' }),
      served('c', { totalCostUsd: null }),
    ], 900).details
    expect(d.costUsd).toBeNull()
  })

  it('keeps a real total when every served call is priced, and 0 for a model priced at zero', () => {
    expect(buildRecap([served('m', { totalCostUsd: 0.003 })], 1).details.costUsd).toBe(0.003)
    expect(buildRecap([served('free', { totalCostUsd: 0 })], 1).details.costUsd).toBe(0)
  })

  it('reports no measurement for a passthrough request without a completion: no tokens, no cost, no latency', () => {
    const d = buildRecap([
      e('passthrough', 'passthrough:request', { method: 'POST' }),
      e('passthrough', 'passthrough:outcome', { outcome: 'success', modelId: 'raw' }),
    ], 40).details
    expect(d).toMatchObject({ outcome: 'ok', model: 'raw', costUsd: null })
    expect(d.tokens).toBeUndefined()
    expect(d.latencyMs).toBeUndefined()
  })

  it('reports no measurement for an incomplete request', () => {
    const d = buildRecap([e('request', 'model:request', { modelId: 'm' })], 12).details
    expect(d).toMatchObject({ outcome: 'incomplete', costUsd: null })
    expect(d.tokens).toBeUndefined()
    expect(d.latencyMs).toBeUndefined()
  })

  it('keeps zero for a failed completion: the call was made and nothing was served', () => {
    const d = buildRecap([
      e('request', 'model:request', { modelId: 'm' }),
      e('response', 'model:error', { modelId: 'm', error: 'upstream 500' }),
    ], 30).details
    expect(d).toMatchObject({ outcome: 'error', costUsd: 0, tokens: { input: 0, output: 0 } })
    expect(d.latencyMs).toBeUndefined()
  })

  it('leaves the router overhead cost as it was: unknown when a decision call has no price', () => {
    const d = buildRecap([
      e('router-response', 'decision:ok', { model: 'dm', totalCostUsd: null }),
      served('m', { totalCostUsd: 0.001 }),
    ], 50).details
    expect(d.overhead).toMatchObject({ calls: 1, costUsd: null })
    expect(d.costUsd).toBe(0.001)
  })
})

describe('buildRecap billing (ROUT-1339)', () => {
  const sub = { billing: 'subscription' }
  const ok = (extra: Record<string, unknown> = {}) => e('response', 'model:success', { modelId: 'm', totalCostUsd: 0, inputTokens: 1, outputTokens: 1, latencyMs: 1, ...extra })
  it('marks the request when every call is a subscription call, also without a price', () => {
    const d = buildRecap([ok(sub), ok({ ...sub, totalCostUsd: null })], 1).details as any
    expect(d.billing).toBe('subscription')
    expect(d.costUsd).toBe(0)
  })
  it('does not mark a free-priced or paid call', () => {
    expect((buildRecap([ok()], 1).details as any).billing).toBeUndefined()
    expect((buildRecap([ok(sub), ok({ totalCostUsd: 0.5 })], 1).details as any)).toMatchObject({ costUsd: 0.5 })
    expect((buildRecap([ok(sub), ok({ totalCostUsd: 0.5 })], 1).details as any).billing).toBeUndefined()
  })
  it('a paid attempt that failed removes the billing', () => {
    const d = buildRecap([e('response', 'model:error', { modelId: 'paid', error: 'x' }), ok(sub)], 1).details as any
    expect(d.billing).toBeUndefined()
    expect(d.costUsd).toBe(0)
  })
  it('a subscription call without a price counts 0, whether the request is mixed or a paid attempt failed', () => {
    const subNull = ok({ ...sub, totalCostUsd: null })
    const failedPaid = buildRecap([e('response', 'model:error', { modelId: 'paid', error: 'x' }), subNull], 1).details as any
    expect(failedPaid.billing).toBeUndefined()
    expect(failedPaid.costUsd).toBe(0)
    const mixed = buildRecap([ok({ totalCostUsd: 0.5 }), subNull], 1).details as any
    expect(mixed.billing).toBeUndefined()
    expect(mixed.costUsd).toBe(0.5)
    // a paid call without a price still makes the total unknown
    expect((buildRecap([ok({ totalCostUsd: null }), subNull], 1).details as any).costUsd).toBeNull()
  })
  it('a subscription routing call without a price does not make the overhead unknown', () => {
    const r = (details: Record<string, unknown>) => e('router-response', 'decision:ok', details)
    const d = buildRecap([r({ ...sub, totalCostUsd: null }), r({ totalCostUsd: 0.25 })], 1).details as any
    expect(d.overhead.costUsd).toBe(0.25)
    expect(d.overhead.billing).toBeUndefined()
  })
  it('marks the overhead only when all routing calls are subscription', () => {
    const r = (details: Record<string, unknown>) => e('router-response', 'decision:ok', { totalCostUsd: 0, ...details })
    expect((buildRecap([r(sub), r(sub)], 1).details as any).overhead.billing).toBe('subscription')
    expect((buildRecap([r(sub), r({})], 1).details as any).overhead.billing).toBeUndefined()
  })
})
