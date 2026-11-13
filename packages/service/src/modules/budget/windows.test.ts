import { describe, it, expect } from 'vitest'
import { snapshotLimits } from './budget.js'
import type { Limit, UsageRecord } from '@routerly/shared'

const rec = (iso: string, cost = 1): UsageRecord => ({
  id: iso, timestamp: iso, routerId: 'r', modelId: 'm', inputTokens: 10, outputTokens: 5,
  cost, latencyMs: 1, outcome: 'success',
}) as UsageRecord

const session: Limit = { metric: 'calls', windowType: 'session', sessionHours: 5, value: 3 }

describe('session window', () => {
  it('starts at first use, resets 5h later', () => {
    const now = new Date('2026-01-01T12:00:00Z')
    const s = (snapshotLimits([session], [rec('2026-01-01T09:00:00Z'), rec('2026-01-01T10:00:00Z')], now))[0]!
    expect(s.current).toBe(2)
    expect(s.remaining).toBe(1)
    expect(s.resetsAt).toBe('2026-01-01T14:00:00.000Z')
    expect(s.source).toBe('estimated')
  })
  it('idle after expiry: counter 0, no resetsAt; next use opens a new session', () => {
    const recs = [rec('2026-01-01T01:00:00Z'), rec('2026-01-01T02:00:00Z')]
    const idle = (snapshotLimits([session], recs, new Date('2026-01-01T07:00:00Z')))[0]!
    expect(idle.current).toBe(0)
    expect(idle.resetsAt).toBeUndefined()
    const next = (snapshotLimits([session], [...recs, rec('2026-01-01T08:00:00Z')], new Date('2026-01-01T09:00:00Z')))[0]!
    expect(next.current).toBe(1)
    expect(next.resetsAt).toBe('2026-01-01T13:00:00.000Z')
  })
})

describe('days window', () => {
  const lim: Limit = { metric: 'cost', windowType: 'days', periodDays: 7, anchorDate: '2026-01-01T00:00:00Z', value: 10 }
  it('counts inside current N-day period and exposes reset', () => {
    const s = (snapshotLimits([lim], [rec('2026-01-07T23:00:00Z', 2), rec('2026-01-08T01:00:00Z', 3)], new Date('2026-01-10T00:00:00Z')))[0]!
    expect(s.current).toBe(3)
    expect(s.resetsAt).toBe('2026-01-15T00:00:00.000Z')
  })
})

describe('resetsAt for existing windows', () => {
  it('period monthly resets at next month start; rolling at oldest+duration', () => {
    const now = new Date(2026, 0, 15, 12)
    const m = (snapshotLimits([{ metric: 'calls', windowType: 'period', period: 'monthly', value: 5 }], [], now))[0]!
    expect(new Date(m.resetsAt!).getTime()).toBe(new Date(2026, 1, 1).getTime())
    const r = snapshotLimits([{ metric: 'calls', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'hour', value: 5 }],
      [rec(new Date(now.getTime() - 20 * 60_000).toISOString())], now)[0]!
    expect(new Date(r.resetsAt!).getTime()).toBe(now.getTime() + 40 * 60_000)
  })
})
