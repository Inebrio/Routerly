import { describe, it, expect } from 'vitest'
import type { UsageRecord } from '@routerly/shared'
import { cacheSwitchSummary, cacheSwitchSeries } from './cacheSwitch.js'

const rec = (over: Partial<UsageRecord>): UsageRecord => ({
  id: 'r', timestamp: '2026-03-01T10:00:00.000Z', routerId: 'p', modelId: 'm', inputTokens: 100, outputTokens: 10,
  cost: 0.001, latencyMs: 5, outcome: 'success', ...over,
} as UsageRecord)

describe('cacheSwitchSummary (ROUT-1108)', () => {
  it('is all zeros with a known zero cost when no call switched', () => {
    expect(cacheSwitchSummary([rec({})])).toEqual({ uncachedInputTokens: null, switches: 0, rewrittenTokens: 0, unknownTokenSwitches: 0, cost: 0, unpricedSwitches: 0 })
  })

  it('uncached input uses the shared definition: input minus reads and writes, null when no call measured the cache (ROUT-1056)', () => {
    expect(cacheSwitchSummary([rec({ cachedInputTokens: 60, cacheCreationInputTokens: 30 }), rec({ id: 'b' })]).uncachedInputTokens).toBe(10)
    expect(cacheSwitchSummary([rec({})]).uncachedInputTokens).toBeNull()
  })

  it('leaves unknown switch costs out of the total and says how many there are', () => {
    const s = cacheSwitchSummary([
      rec({ id: 'a', cacheSwitch: { fromModel: 'x', contextTokens: 10, rewrittenTokens: 10, cost: null, reason: 'model_change' } }),
      rec({ id: 'b', cacheSwitch: { fromModel: 'x', contextTokens: 10, rewrittenTokens: 5, cost: 0.5, reason: 'model_change' } }),
    ])
    expect(s).toMatchObject({ switches: 2, rewrittenTokens: 15, unknownTokenSwitches: 0, cost: 0.5, unpricedSwitches: 1 })
  })

  it('a switch on a failed call is not counted: only answered calls carry it', () => {
    const s = cacheSwitchSummary([rec({ outcome: 'error', cacheSwitch: { fromModel: 'x', contextTokens: 10, rewrittenTokens: 10, cost: 1, reason: 'model_change' } })])
    expect(s.switches).toBe(0)
  })
})

describe('cacheSwitchSeries (ROUT-1108)', () => {
  it('buckets the switches by hour, oldest first', () => {
    const series = cacheSwitchSeries([
      rec({ id: 'late', timestamp: '2026-03-01T12:30:00.000Z', cacheSwitch: { fromModel: 'x', contextTokens: 1, rewrittenTokens: 1, cost: 0.1, reason: 'model_change' } }),
      rec({ id: 'early', timestamp: '2026-03-01T09:05:00.000Z' }),
      rec({ id: 'early2', timestamp: '2026-03-01T09:50:00.000Z', cacheSwitch: { fromModel: 'x', contextTokens: 1, rewrittenTokens: 2, cost: 0.2, reason: 'model_change' } }),
    ], 'hour')
    expect(series.map(p => p.bucket)).toEqual(['2026-03-01T09', '2026-03-01T12'])
    expect(series[0]!.cacheSwitch).toMatchObject({ switches: 1, rewrittenTokens: 2, cost: 0.2 })
    expect(series[1]!.cacheSwitch).toMatchObject({ switches: 1, rewrittenTokens: 1, cost: 0.1 })
  })
})
