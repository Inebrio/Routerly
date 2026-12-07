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
})
