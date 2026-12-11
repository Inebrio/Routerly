import { describe, it, expect } from 'vitest'
import type { Limit, UsageRecord } from '@routerly/shared'
import { limitTrend, paceOf, snapshotLimits, PACE_MIN_CALLS, PACE_MIN_ELAPSED } from './budget.js'

const rec = (iso: string, cost = 1): UsageRecord => ({
  id: `${iso}-${cost}`, timestamp: iso, routerId: 'r', modelId: 'm', inputTokens: 10, outputTokens: 5,
  cost, latencyMs: 1, outcome: 'success',
}) as UsageRecord

const at = (iso: string) => new Date(iso)
const start = at('2026-03-01T00:00:00Z')
const end = new Date(start.getTime() + 1_000_000)
const elapsed = (f: number) => new Date(start.getTime() + f * 1_000_000)
const base = { kind: 'fixed' as const, current: 10, value: 100, windowStart: start, windowEnd: end, calls: 5, now: elapsed(0.1) }

describe('paceOf', () => {
  it('has named thresholds', () => {
    expect([PACE_MIN_ELAPSED, PACE_MIN_CALLS]).toEqual([0.1, 5])
  })

  it('is unknown below 10% of the window or below 5 calls, with null figures', () => {
    for (const p of [paceOf({ ...base, now: elapsed(0.099) }), paceOf({ ...base, calls: 4 })]) {
      expect(p).toMatchObject({ status: 'unknown', reason: 'too_little_data', projected: null, projectedFraction: null, exhaustsAt: null })
    }
  })

  it('projection equal to the limit is on track', () => {
    expect(paceOf(base)).toMatchObject({ status: 'on_track', elapsedFraction: 0.1, projected: 100, projectedFraction: 1, exhaustsAt: null })
  })

  it('over pace names when the limit is hit, before the reset', () => {
    const p = paceOf({ ...base, current: 50, now: elapsed(0.25) })
    expect(p).toMatchObject({ status: 'over_pace', projected: 200, projectedFraction: 2 })
    expect(p.exhaustsAt).toBe(elapsed(0.5).toISOString())
  })

  it('reached wins over everything, rolling included', () => {
    expect(paceOf({ ...base, current: 100 }).status).toBe('reached')
    expect(paceOf({ ...base, kind: 'rolling', current: 120, calls: 1 })).toMatchObject({ status: 'reached', projected: null })
  })

  it('rolling and idle session are unknown with their reason', () => {
    expect(paceOf({ ...base, kind: 'rolling' })).toMatchObject({ status: 'unknown', reason: 'rolling_window', projected: null })
    expect(paceOf({ ...base, kind: 'session', current: 0, windowStart: null, windowEnd: null }))
      .toMatchObject({ status: 'unknown', reason: 'no_active_session', elapsedFraction: null, projected: null })
  })
})

describe('limitTrend', () => {
  const now = at('2026-03-10T12:00:00Z')
  const records = [
    rec('2026-02-28T23:59:00Z', 7), // previous month
    rec('2026-03-01T00:30:00Z', 1), rec('2026-03-05T10:00:00Z', 2), rec('2026-03-10T11:00:00Z', 0.1), rec('2026-03-10T11:30:00Z', 0.2),
  ]
  const last = (lim: Limit, recs = records, when = now) => {
    const t = limitTrend(lim, recs, when)
    return { t, last: t.points.at(-1)?.value, current: snapshotLimits([lim], recs, when)[0]!.current }
  }

  it('calendar period: cumulative by day from the window start, ending on the block figure', () => {
    const { t, last: v, current } = last({ metric: 'cost', windowType: 'period', period: 'monthly', value: 100 })
    expect(t.kind).toBe('fixed')
    expect(t.bucket).toBe('day')
    expect(t.windowStart).toEqual(at('2026-03-01T00:00:00Z'))
    expect(t.windowEnd).toEqual(at('2026-04-01T00:00:00Z'))
    expect(t.points[0]).toEqual({ at: '2026-03-01T00:00:00.000Z', value: 0 })
    expect(t.points[1]).toEqual({ at: '2026-03-02T00:00:00.000Z', value: 1 })
    expect(t.points.at(-1)!.at).toBe(now.toISOString())
    expect(v).toBe(current)
    expect(v).toBe(3.3)
    expect(t.calls).toBe(4)
  })

  it('metrics follow the block: calls and total tokens', () => {
    for (const metric of ['calls', 'total_tokens'] as const) {
      const r = last({ metric, windowType: 'period', period: 'monthly', value: 100 })
      expect(r.last).toBe(r.current)
    }
    expect(last({ metric: 'total_tokens', windowType: 'period', period: 'monthly', value: 100 }).last).toBe(60)
  })

  it('days window and hourly limit', () => {
    const d = last({ metric: 'cost', windowType: 'days', periodDays: 7, anchorDate: '2026-03-01T00:00:00Z', value: 10 })
    expect(d.last).toBe(d.current)
    expect(d.t.windowStart).toEqual(at('2026-03-08T00:00:00Z'))
    const h = last({ metric: 'calls', windowType: 'period', period: 'hourly', value: 10 }, records, at('2026-03-10T11:45:00Z'))
    expect(h.t.bucket).toBe('hour')
    expect(h.t.points.map(p => p.value)).toEqual([0, 2])
  })

  it('a long window widens the step: at most 60 points, still from the start', () => {
    const { t, last: v, current } = last({ metric: 'cost', windowType: 'period', period: 'yearly', value: 100 }, records, at('2026-12-31T00:00:00Z'))
    expect(t.points.length).toBeLessThanOrEqual(60)
    expect(t.points[0]).toEqual({ at: '2026-01-01T00:00:00.000Z', value: 0 })
    expect(v).toBe(current)
  })

  it('a window just reset counts nothing of the previous one', () => {
    const { t, last: v } = last({ metric: 'cost', windowType: 'period', period: 'monthly', value: 100 }, [records[0]!], at('2026-03-01T00:00:00Z'))
    expect(v).toBe(0)
    expect(t.calls).toBe(0)
  })

  it('rolling: each point is the window ending there', () => {
    const lim: Limit = { metric: 'cost', windowType: 'rolling', rollingAmount: 5, rollingUnit: 'day', value: 100 }
    const { t, last: v, current } = last(lim)
    expect(t.kind).toBe('rolling')
    expect(t.points[0]).toEqual({ at: '2026-03-05T12:00:00.000Z', value: 10 }) // (28 Feb 12:00, 5 Mar 12:00]: 7 + 1 + 2
    expect(v).toBe(current)
    expect(v).toBe(0.3)
    const tiny = limitTrend({ ...lim, rollingAmount: 30, rollingUnit: 'second' }, records, now)
    expect(tiny.points).toHaveLength(2)
  })

  it('session: cumulative from the active session, empty when idle', () => {
    const lim: Limit = { metric: 'calls', windowType: 'session', sessionHours: 5, value: 10 }
    const { t, last: v, current } = last(lim)
    expect(t.kind).toBe('session')
    expect(t.windowStart).toEqual(at('2026-03-10T11:00:00Z'))
    expect(v).toBe(current)
    expect(v).toBe(2)
    expect(limitTrend(lim, records, at('2026-03-11T00:00:00Z'))).toMatchObject({ windowStart: null, windowEnd: null, calls: 0, points: [] })
  })

  it('a balance limit is not measured', () => {
    const lim = { metric: 'cost', windowType: 'period', period: 'monthly', value: 5, providerWindow: 'balance' } as Limit
    expect(limitTrend(lim, records, now)).toMatchObject({ windowStart: null, points: [] })
  })
})
