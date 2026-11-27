import { describe, it, expect } from 'vitest'
import { snapshotLimits } from './budget.js'
import { recordProviderQuota, clearProviderQuota } from './provider-quota.js'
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
    const now = new Date('2026-01-15T12:00:00Z')
    const m = (snapshotLimits([{ metric: 'calls', windowType: 'period', period: 'monthly', value: 5 }], [], now))[0]!
    // calendar windows are UTC (ROUT-853): the next month starts at 00:00Z, whatever the server zone
    expect(new Date(m.resetsAt!).toISOString()).toBe('2026-02-01T00:00:00.000Z')
    const r = snapshotLimits([{ metric: 'calls', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'hour', value: 5 }],
      [rec(new Date(now.getTime() - 20 * 60_000).toISOString())], now)[0]!
    expect(new Date(r.resetsAt!).getTime()).toBe(now.getTime() + 40 * 60_000)
  })
})

describe('ROUT-683: units, scope, provider source', () => {
  const now = new Date('2026-01-01T12:00:00Z')
  const other = (iso: string): UsageRecord => ({ ...rec(iso), routerId: 'other' }) as UsageRecord

  it('provider_units = calls x unitsPerCall', () => {
    const s = snapshotLimits([{ metric: 'provider_units', windowType: 'period', period: 'monthly', unitsPerCall: 10, value: 300 }],
      [rec('2026-01-01T10:00:00Z'), rec('2026-01-01T11:00:00Z')], now)[0]!
    expect(s.current).toBe(20)
    expect(s.remaining).toBe(280)
  })

  it('per-router limits count only that router; scope global counts every router', () => {
    const recs = [rec('2026-01-01T10:00:00Z'), other('2026-01-01T11:00:00Z')]
    const base: Limit = { metric: 'calls', windowType: 'session', sessionHours: 5, value: 2 }
    expect(snapshotLimits([base], recs, now, { routerId: 'r' })[0]!.current).toBe(1)
    const g = snapshotLimits([{ ...base, scope: 'global' }], recs, now, { routerId: 'r' })[0]!
    expect(g.current).toBe(2)
    expect(g.remaining).toBe(0)
    expect(g.scope).toBe('global')
  })

  it('provider-reported data wins over the estimate and is marked as provider', () => {
    const resetSec = Math.floor(Date.now() / 1000) + 3600
    recordProviderQuota('c1', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': String(resetSec),
    })
    const lim: Limit = { metric: 'calls', windowType: 'session', sessionHours: 5, value: 100, providerWindow: 'unified-5h' }
    const t = new Date()
    const p = snapshotLimits([lim], [], t, { connectionId: 'c1' })[0]!
    expect(p.source).toBe('provider')
    expect(p.remaining).toBe(0)
    expect(p.resetsAt).toBe(new Date(resetSec * 1000).toISOString())
    // without model scope -> estimate
    expect(snapshotLimits([lim], [], t)[0]!.source).toBe('estimated')
    // after the provider's reset the stale data is ignored: model readmitted on the estimate
    const after = snapshotLimits([lim], [], new Date(resetSec * 1000 + 1000), { connectionId: 'c1' })[0]!
    expect(after.source).toBe('estimated')
    expect(after.remaining).toBe(100)
    clearProviderQuota()
  })

  it('declared value feeds the snapshot with quotaSource, and expired sources report stale', () => {
    const lim: Limit = { metric: 'calls', windowType: 'session', sessionHours: 5, value: 100, providerWindow: 'unified-5h' }
    const quota = { declared: [{ window: 'unified-5h', unit: 'percent' as const, used: 25, declaredAt: new Date().toISOString() }] }
    const d = snapshotLimits([lim], [], new Date(), { connectionId: 'c9', quota })[0]!
    expect(d).toMatchObject({ source: 'provider', quotaSource: 'declared', current: 25 })
    expect(d.stale).toBeUndefined()
    const later = new Date(Date.now() + 2 * 86_400_000)
    const m = snapshotLimits([lim], [], later, { connectionId: 'c9', quota })[0]!
    expect(m).toMatchObject({ source: 'estimated', quotaSource: 'measured', stale: true })
    // limits without providerWindow carry no quota fields
    expect(snapshotLimits([{ metric: 'calls', windowType: 'session', sessionHours: 5, value: 100 }], [], new Date())[0]).not.toHaveProperty('quotaSource')
  })

  it('exhausted session readmits the model exactly at resetsAt (simulated time)', () => {
    const lim: Limit = { metric: 'calls', windowType: 'session', sessionHours: 5, value: 2 }
    const recs = [rec('2026-01-01T09:00:00Z'), rec('2026-01-01T09:30:00Z')]
    const before = snapshotLimits([lim], recs, new Date('2026-01-01T13:59:59Z'))[0]!
    expect(before.remaining).toBe(0)
    expect(before.resetsAt).toBe('2026-01-01T14:00:00.000Z')
    expect(snapshotLimits([lim], recs, new Date('2026-01-01T14:00:00Z'))[0]!.remaining).toBe(2)
  })
})

describe('getConnectionQuotaWindows', () => {
  it('lists the windows of a connection: measured from model limits, header and declared over it', async () => {
    const { vi } = await import('vitest')
    vi.resetModules()
    const lim: Limit = { metric: 'calls', windowType: 'session', sessionHours: 5, value: 10, providerWindow: 'unified-5h' }
    const week: Limit = { metric: 'cost', windowType: 'period', period: 'weekly', value: 20, providerWindow: 'unified-7d' }
    vi.doMock('../config/loader.js', () => ({
      readConfig: async (k: string) => k === 'connections' ? [{ id: 'c', quota: { declared: [{ window: 'unified-7d', unit: 'percent', used: 30, declaredAt: new Date().toISOString() }] } }]
        : k === 'instances' ? [{ id: 'm', connectionId: 'c', limits: [lim, week] }, { id: 'x', connectionId: 'other', limits: [lim] }] : [],
    }))
    vi.doMock('../usage/usageStore.js', () => ({ readUsageRecords: async () => [rec(new Date(Date.now() - 3600_000).toISOString(), 2)] }))
    const { getConnectionQuotaWindows } = await import('./budget.js')
    const w = await getConnectionQuotaWindows('c')
    expect(w).toHaveLength(2)
    expect(w[0]).toMatchObject({ window: 'unified-5h', origin: 'measured', unit: 'requests', limit: 10, used: 1, remaining: 9, kind: 'session', stale: false })
    expect(w[1]).toMatchObject({ window: 'unified-7d', origin: 'declared', limit: 100, used: 30 })
    expect(await getConnectionQuotaWindows('missing')).toEqual([])
    vi.doUnmock('../config/loader.js'); vi.doUnmock('../usage/usageStore.js')
  })
})
