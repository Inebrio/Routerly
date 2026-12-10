import { describe, it, expect } from 'vitest'
import type { QuotaWindowStatus } from '@routerly/shared'
import { assessWindow, capFor, holdStep, paceGrant, throttleSettings, usageRate, type ThrottleState } from './quota-throttle-math.js'

const H = 3_600_000
const NOW = new Date('2026-11-23T12:00:00Z') // a Monday
const at = (iso: string) => new Date(iso)
const defaults = throttleSettings(undefined)

/** A provider window with `left` hours to reset and `used` percent consumed, read now. */
function win(used: number, left = 10, over: Partial<QuotaWindowStatus> = {}): QuotaWindowStatus {
  return {
    window: 'unified-7d', kind: 'weekly', unit: 'percent', limit: 100, used, remaining: 100 - used,
    resetsAt: new Date(NOW.getTime() + left * H).toISOString(), readAt: NOW.toISOString(), origin: 'provider', stale: false, ...over,
  } as QuotaWindowStatus
}
/** Samples `[hoursAgo, used]` of the same period as `w`. */
const series = (w: QuotaWindowStatus, ...points: [number, number][]) =>
  points.map(([ago, used]) => ({ at: NOW.getTime() - ago * H, used, resetsAt: Date.parse(w.resetsAt!) }))
/** Weekly window at 50% with 10 hours left (5 %/h allowed), burning `rate` %/h over the last 2 hours. */
const grantAtRate = (rate: number, cfg: Record<string, unknown> = {}, used = 50) => {
  const w = win(used)
  const r = assessWindow(w, series(w, [2, used - 2 * rate], [0, used]), NOW, throttleSettings(cfg))
  return typeof r === 'string' ? r : r.grant
}

describe('paceGrant: ten virtual slots between soft and hard', () => {
  it('is whole up to soft, shrinks step by step and is zero from hard on', () => {
    expect(paceGrant(0, 0.8, 0.95)).toBe(1)
    expect(paceGrant(0.8, 0.8, 0.95)).toBe(1)
    expect(paceGrant(0.875, 0.8, 0.95)).toBe(0.5)
    expect(paceGrant(0.949, 0.8, 0.95)).toBe(0.1)
    expect(paceGrant(0.95, 0.8, 0.95)).toBe(0)
    expect(paceGrant(2, 0.8, 0.95)).toBe(0)
    const ramp = [0.8, 0.83, 0.86, 0.89, 0.92, 0.949, 0.95].map(r => paceGrant(r, 0.8, 0.95))
    expect(ramp).toEqual([...ramp].sort((a, b) => b - a))
  })
})

describe('capFor: night, weekend and the other windows', () => {
  const s = throttleSettings({ dayCap: 40, nightCap: 90, weekendCap: 70, weeklyCap: 55 })
  it('session windows follow the time of day, night wins over the weekend', () => {
    expect(capFor('session', at('2026-11-23T12:00:00Z'), s)).toBe(40)
    expect(capFor('session', at('2026-11-23T23:00:00Z'), s)).toBe(90)
    expect(capFor('session', at('2026-11-23T07:59:00Z'), s)).toBe(90)
    expect(capFor('session', at('2026-11-23T08:00:00Z'), s)).toBe(40)
    expect(capFor('session', at('2026-11-28T12:00:00Z'), s)).toBe(70) // Saturday
    expect(capFor('session', at('2026-11-28T23:00:00Z'), s)).toBe(90)
  })
  it('the hour and the day are those of the timezone', () => {
    const rome = throttleSettings({ dayCap: 40, nightCap: 90, weekendCap: 70, timezone: 'Europe/Rome' })
    expect(capFor('session', at('2026-11-23T21:30:00Z'), rome)).toBe(90) // 22:30 in Rome
    expect(capFor('session', at('2026-11-27T23:30:00Z'), rome)).toBe(90) // Saturday 00:30 in Rome
    expect(capFor('session', at('2026-11-23T07:30:00Z'), rome)).toBe(40) // 08:30 in Rome
  })
  it('a night that does not cross midnight, and no night when start equals end', () => {
    const day = throttleSettings({ dayCap: 40, nightCap: 90, nightStart: 1, nightEnd: 6 })
    expect(capFor('session', at('2026-11-23T03:00:00Z'), day)).toBe(90)
    expect(capFor('session', at('2026-11-23T23:00:00Z'), day)).toBe(40)
    const none = throttleSettings({ dayCap: 40, nightCap: 90, nightStart: 0, nightEnd: 0 })
    expect(capFor('session', at('2026-11-23T00:00:00Z'), none)).toBe(40)
  })
  it('every other window uses the weekly cap, at any hour', () => {
    expect(capFor('weekly', at('2026-11-28T23:00:00Z'), s)).toBe(55)
    expect(capFor('monthly', NOW, s)).toBe(55)
    expect(capFor('daily', NOW, s)).toBe(55)
  })
})

describe('usageRate: percent per hour from the samples of the current period', () => {
  const w = win(50)
  const rate = (samples: ReturnType<typeof series>, window = w, lookback = 3, minSpan = 0.33) => usageRate(samples, window, NOW, lookback, minSpan)
  it('is the growth over the measured span, never negative', () => {
    expect(rate(series(w, [2, 40], [0, 50]))).toBeCloseTo(5, 6)
    expect(rate(series(w, [2, 50.2], [0, 50]))).toBe(0)
  })
  it('only counts the lookback and needs a long enough span', () => {
    expect(rate(series(w, [10, 0], [1, 45], [0, 50]))).toBeCloseTo(5, 6)
    expect(rate(series(w, [0.2, 48], [0, 50]))).toBeNull()
    expect(rate([])).toBeNull()
  })
  it('is cut at a reset: another resetsAt, or a drop of more than half a point', () => {
    const other = { at: NOW.getTime() - 2 * H, used: 0, resetsAt: Date.parse(w.resetsAt!) - 5 * H }
    expect(rate([other, ...series(w, [1, 45], [0, 50])])).toBeCloseTo(5, 6)
    expect(rate(series(w, [2, 90], [1, 45], [0, 50]))).toBeCloseTo(5, 6)
  })
  it('reads units other than percent against the limit of the window', () => {
    const tokens = win(500, 10, { unit: 'tokens', limit: 1000, remaining: 500 })
    expect(rate(series(tokens, [2, 400], [0, 500]), tokens)).toBeCloseTo(5, 6)
  })
})

describe('assessWindow: pace over the cap (criterion 5)', () => {
  it('under the sustainable pace the whole quota is granted', () => {
    expect(grantAtRate(2)).toBe(1)
    expect(grantAtRate(5)).toBe(1) // exactly sustainable: ratio = soft
  })
  it('over the pace the grant goes down step by step', () => {
    expect(grantAtRate(7.5)).toBe(0.5)
    expect(grantAtRate(10)).toBe(0.1) // rate floor: still more than 3 points below the cap
    expect(grantAtRate(40)).toBe(0.1)
    expect(grantAtRate(10, { rateFloor: false })).toBe(0)
    expect(grantAtRate(7.5, { rmax: 3 })).toBe(0.8)
  })
  it('within floorMargin points of the cap the pace alone can stop it', () => {
    expect(grantAtRate(1, { hard: 1 }, 98)).toBe(0)
    expect(grantAtRate(1, { hard: 1, floorMargin: 1 }, 98)).toBeGreaterThan(0)
  })
  it('without rate control, or without samples, only the cap counts', () => {
    expect(grantAtRate(40, { rateControl: false })).toBe(1)
    expect(assessWindow(win(50), [], NOW, defaults)).toMatchObject({ grant: 1, base: 0.5, ratio: 0.5 })
    expect(assessWindow(win(88), [], NOW, defaults)).toMatchObject({ grant: 0.5 })
    expect(assessWindow(win(95), [], NOW, defaults)).toMatchObject({ grant: 0 })
    expect(assessWindow(win(40), [], NOW, throttleSettings({ weeklyCap: 40 }))).toMatchObject({ grant: 0, cap: 40, base: 1 })
    expect(assessWindow(win(0), [], NOW, throttleSettings({ weeklyCap: 0 }))).toMatchObject({ grant: 0, base: 1 })
  })
  it('the pace is measured only on readings of the provider source', () => {
    const w = win(50, 10, { origin: 'header' })
    expect(assessWindow(w, series(w, [2, 30], [0, 50]), NOW, defaults)).toMatchObject({ grant: 1 })
  })
  it('reports what it measured', () => {
    const w = win(50)
    expect(assessWindow(w, series(w, [2, 35], [0, 50]), NOW, defaults)).toMatchObject({ used: 50, cap: 100, base: 0.5, rateRatio: 1.5, ratio: 0.875, hoursLeft: 10 })
  })
  it('gives no judgement on missing, old or incoherent data', () => {
    const skip = (w: QuotaWindowStatus) => assessWindow(w, [], NOW, defaults)
    expect(skip(win(99, 10, { stale: true }))).toBe('stale')
    const { resetsAt: _reset, ...noReset } = win(99)
    expect(skip(noReset as QuotaWindowStatus)).toBe('no_reset')
    expect(skip(win(99, 10, { limit: 0 }))).toBe('no_limit')
    expect(skip(win(99, -1))).toBe('inconsistent')
    expect(skip(win(99, 200))).toBe('inconsistent')
    expect(skip(win(99, 167))).toBe('too_early')
    expect(skip(win(99, 10, { kind: 'rolling', window: 'requests' }))).toBe('unknown_length')
  })
})

describe('holdStep: reductions at once, rises only after holdUp', () => {
  const RESET = NOW.getTime() + 10 * H
  /** Feeds a sequence of `[second, raw grant]` and returns the grants given out. */
  const run = (steps: [number, number][], holdUp = 600, reset = RESET) => {
    let state: ThrottleState | undefined
    return steps.map(([sec, raw]) => {
      const r = holdStep(state, raw, NOW.getTime() + sec * 1000, reset, holdUp)
      if (r.next) state = r.next
      return r.grant
    })
  }
  it('goes down at once and comes back only holdUp after the last change', () => {
    expect(run([[0, 1], [10, 0.5], [20, 1], [609, 1], [610, 1]])).toEqual([1, 0.5, 0.5, 0.5, 1])
    expect(run([[0, 0.5], [100, 0.3], [650, 1], [700, 1]])).toEqual([0.5, 0.3, 0.3, 1]) // the 100 s reduction restarts the wait
  })
  it('does not oscillate at the boundary: one reduction, then steady until holdUp', () => {
    const boundary: [number, number][] = Array.from({ length: 60 }, (_, i) => [i * 10, i % 2 ? 0.9 : 1])
    const grants = run(boundary)
    expect(grants[0]).toBe(1)
    expect(new Set(grants.slice(1))).toEqual(new Set([0.9]))
  })
  it('marks a held rise, and a new period starts clean', () => {
    const first = holdStep(undefined, 0.2, NOW.getTime(), RESET, 600)
    expect(holdStep(first.next, 1, NOW.getTime() + 1000, RESET, 600)).toMatchObject({ grant: 0.2, held: true })
    expect(holdStep(first.next, 1, NOW.getTime() + 1000, RESET + 5 * H, 600)).toMatchObject({ grant: 1, held: false })
    // a reset reported a few seconds apart is the same period
    expect(holdStep(first.next, 1, NOW.getTime() + 1000, RESET + 30_000, 600)).toMatchObject({ grant: 0.2, held: true })
  })
  it('an instant older than the last change neither reads nor writes the state', () => {
    const first = holdStep(undefined, 0.2, NOW.getTime(), RESET, 600)
    expect(holdStep(first.next, 1, NOW.getTime() - 1000, RESET, 600)).toEqual({ grant: 1, held: false })
  })
  it('holdUp 0 follows the raw grant', () => {
    expect(run([[0, 0.5], [1, 1], [2, 0.5]], 0)).toEqual([0.5, 1, 0.5])
  })
})

describe('throttleSettings', () => {
  it('defaults, and the default for each invalid field', () => {
    expect(defaults).toMatchObject({ dayCap: 100, soft: 0.8, hard: 0.95, holdUp: 600, rateControl: true, invalid: false })
    expect(throttleSettings({ dayCap: 200, nightCap: 50, timezone: 'x' })).toMatchObject({ dayCap: 100, nightCap: 50, timezone: 'UTC', invalid: true })
    expect(throttleSettings({ soft: 0.99 })).toMatchObject({ soft: 0.8, hard: 0.95, invalid: true })
    expect(throttleSettings('nope')).toMatchObject({ dayCap: 100, invalid: true })
  })
})
