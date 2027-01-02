import { describe, it, expect } from 'vitest'
import type { UsageRecord } from '@routerly/shared'
import { aggregateUsage } from './aggregate.js'

const rec = (i: number): UsageRecord => ({
  id: String(i), timestamp: new Date(Date.UTC(2026, 11, 1) + i * 1000).toISOString(), routerId: `r${i % 3}`, modelId: `m${i % 5}`, tokenId: i % 7 === 0 ? undefined : `t${i % 4}`,
  outcome: i % 11 === 0 ? 'error' : 'success', callType: 'completion', inputTokens: 100, outputTokens: 10, cost: i % 13 === 0 ? null : 0.001, latencyMs: i % 500,
} as unknown as UsageRecord)

describe('aggregateUsage', () => {
  it('reads a very large usage (hundreds of MB of records) in one pass with consistent totals', () => {
    const records = Array.from({ length: 400_000 }, (_, i) => rec(i))
    const window = { since: new Date(0), until: new Date(Date.UTC(2027, 0, 1)) }
    for (const groupBy of ['hour', 'day', 'model', 'token', 'router'] as const) {
      const out = aggregateUsage({ records, groupBy, window, routers: [] })
      expect(out.totals.calls).toBe(400_000)
      expect(out.rows.reduce((s, r) => s + r.calls, 0)).toBe(400_000)
      expect(out.rows.reduce((s, r) => s + r.inputTokens, 0)).toBe(out.totals.inputTokens)
    }
  }, 30_000)

  it('keeps unknown values unknown: no latency sample is null, not 0', () => {
    const out = aggregateUsage({ records: [{ ...rec(1), latencyMs: undefined } as unknown as UsageRecord], groupBy: 'model', window: { since: new Date(0), until: new Date() }, routers: [] })
    expect(out.totals).toMatchObject({ latencyMedianMs: null, latencyP95Ms: null })
  })

  it('counts the calls included in a subscription per group and in the totals, with a number-only delta (ROUT-1338)', () => {
    const sub = (i: number, over: Partial<UsageRecord> = {}) => ({ ...rec(i), modelId: 'copilot', billing: 'subscription', cost: null, outcome: 'success', ...over } as unknown as UsageRecord)
    const paid = (i: number) => ({ ...rec(i), modelId: 'gpt', cost: 0.5, outcome: 'success' } as unknown as UsageRecord)
    const window = { since: new Date(0), until: new Date(Date.UTC(2027, 0, 1)) }
    const out = aggregateUsage({
      records: [sub(1), sub(2), sub(3, { outcome: 'error' }), paid(4)], groupBy: 'model', window, routers: [],
      previous: { records: [sub(5)], window },
    })
    const copilot = out.rows.find((r) => r.key === 'copilot')!
    expect(copilot).toMatchObject({ subscriptionCalls: 2, subscriptionOnly: true, cost: 0, unpricedCalls: 0 })
    expect(out.rows.find((r) => r.key === 'gpt')).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false, cost: 0.5 })
    expect(out.totals).toMatchObject({ subscriptionCalls: 2, subscriptionOnly: false, cost: 0.5 })
    expect(copilot.delta).toMatchObject({ subscriptionCalls: 1 })
    expect(copilot.delta).not.toHaveProperty('subscriptionOnly')
    expect(aggregateUsage({ records: [], groupBy: 'model', window, routers: [] }).totals).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false })
  })

  it('counts the successful calls with no known cost in the totals, the rows and the comparison, with a delta (RLY-774)', () => {
    const call = (i: number, over: Partial<UsageRecord> = {}) => ({ ...rec(i), modelId: 'gpt', outcome: 'success', cost: 0.5, ...over } as unknown as UsageRecord)
    const window = { since: new Date(0), until: new Date(Date.UTC(2027, 0, 1)) }
    const out = aggregateUsage({
      records: [call(1), call(2, { cost: null }), call(3, { outcome: 'error', cost: null })], groupBy: 'model', window, routers: [],
      previous: { records: [call(4, { cost: null }), call(5, { cost: null })], window },
    })
    expect(out.totals).toMatchObject({ unknownCostCalls: 1, previous: { unknownCostCalls: 2 }, delta: { unknownCostCalls: -1 } })
    expect(out.rows.find((r) => r.key === 'gpt')).toMatchObject({ unknownCostCalls: 1, delta: { unknownCostCalls: -1 } })
  })
})
