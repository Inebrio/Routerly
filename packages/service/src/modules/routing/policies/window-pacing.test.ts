import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../../budget/budget.js', () => ({ getConnectionQuotaWindows: vi.fn() }))

import { windowPacingPolicy, pacingScore as paceOf, pace, windowSeconds, pacingSettings } from './window-pacing.js'
import { getConnectionQuotaWindows } from '../../budget/budget.js'
import type { QuotaWindowStatus } from '@routerly/shared'
import type { PolicyInput } from './types.js'
import { weightedPolicyMean } from '../ranking/index.js'

/** Score of a window, or the reason it is skipped. */
const pacingScore = (w: QuotaWindowStatus, now: Date, cfg: Record<string, unknown> = {}) => { const r = paceOf(w, now, pacingSettings(cfg)); return typeof r === 'string' ? r : r.score }

const mockWindows = vi.mocked(getConnectionQuotaWindows)
afterEach(() => { vi.clearAllMocks(); vi.useRealTimers() })

const NOW = new Date('2026-11-23T12:00:00Z')
const H = 3600_000
/** A window of `len` hours with `left` hours to reset and `usedPct` consumed. */
function win(over: { len: number; left: number; usedPct: number } & Record<string, unknown>): QuotaWindowStatus {
  const { len, left, usedPct, ...rest } = over
  return {
    window: len === 5 ? 'unified-5h' : 'unified-7d', kind: len === 5 ? 'session' : 'weekly', unit: 'percent',
    limit: 100, used: usedPct, remaining: 100 - usedPct, resetsAt: new Date(NOW.getTime() + left * H).toISOString(),
    readAt: NOW.toISOString(), origin: 'header', stale: false, ...rest,
  } as QuotaWindowStatus
}

describe('windowSeconds', () => {
  it('reads the length from the key, else from the kind; rolling is unknown', () => {
    expect(windowSeconds({ window: 'unified-5h', kind: 'session' })).toBe(5 * 3600)
    expect(windowSeconds({ window: 'unified-7d', kind: 'weekly' })).toBe(7 * 86400)
    expect(windowSeconds({ window: 'daily', kind: 'daily' })).toBe(86400)
    expect(windowSeconds({ window: 'requests', kind: 'rolling' })).toBeUndefined()
  })
})

describe('pacingScore (AC1, simulated clock)', () => {
  it('session under pace with reset near: score rises above 0.5, more than without reset near', () => {
    const near = pacingScore(win({ len: 5, left: 0.5, usedPct: 40 }), NOW) as number   // expected 0.9, used 0.4
    expect(near).toBe(1)                                                               // gap 0.5 * 1.5 clamped
    expect(pacingScore(win({ len: 5, left: 2.5, usedPct: 0 }), NOW)).toBeCloseTo(1, 5)
    expect(pacingScore(win({ len: 5, left: 1.5, usedPct: 40 }), NOW)).toBeCloseTo(0.5 + 0.3, 5) // 0.7 elapsed vs 0.4, not near
    // same gap 0.2: reset near boosts it
    expect(pacingScore(win({ len: 5, left: 0.5, usedPct: 70 }), NOW)).toBeCloseTo(0.5 + 0.2 * 1.5, 5)
    expect(pacingScore(win({ len: 5, left: 1.5, usedPct: 50 }), NOW)).toBeCloseTo(0.5 + 0.2, 5)
  })
  it('week over pace: score falls below 0.5 and falls more with the gap', () => {
    expect(pacingScore(win({ len: 168, left: 84, usedPct: 80 }), NOW)).toBeCloseTo(0.2, 5)
    expect(pacingScore(win({ len: 168, left: 84, usedPct: 60 }), NOW)).toBeCloseTo(0.4, 5)
    expect(pacingScore(win({ len: 168, left: 84, usedPct: 150 }), NOW)).toBe(0)       // used above limit: used = 1, never an exclusion
  })
  it('on pace is neutral; curve and thresholds are configurable', () => {
    expect(pacingScore(win({ len: 168, left: 84, usedPct: 50 }), NOW)).toBeCloseTo(0.5, 5)
    expect(pacingScore(win({ len: 168, left: 84, usedPct: 80 }), NOW, { gain: 0.5 })).toBeCloseTo(0.35, 5)
    expect(pacingScore(win({ len: 5, left: 0.5, usedPct: 70 }), NOW, { nearResetBoost: 1 })).toBeCloseTo(0.7, 5)
    expect(pacingScore(win({ len: 5, left: 2, usedPct: 50 }), NOW, { nearReset: 0.5 })).toBeCloseTo(0.5 + 0.1 * 1.5, 5)
  })
  it('skip reasons: no reset, passed or oversized reset, too early, no limit, unknown length', () => {
    expect(pacingScore(win({ len: 5, left: 2, usedPct: 10, resetsAt: undefined }), NOW)).toBe('no_reset')
    expect(pacingScore(win({ len: 5, left: -1, usedPct: 10 }), NOW)).toBe('inconsistent')
    expect(pacingScore(win({ len: 5, left: 6, usedPct: 10 }), NOW)).toBe('inconsistent')
    expect(pacingScore(win({ len: 5, left: 4.9, usedPct: 0 }), NOW)).toBe('too_early')
    expect(pacingScore(win({ len: 5, left: 4.9, usedPct: 0 }), NOW, { minElapsed: 0 })).not.toBe('too_early')
    expect(pacingScore(win({ len: 5, left: 2, usedPct: 10, limit: 0 }), NOW)).toBe('no_limit')
    expect(pacingScore(win({ len: 5, left: 2, usedPct: 10, kind: 'rolling', window: 'requests' }), NOW)).toBe('unknown_length')
  })
  it('a rolling window with a length in the key is paced when listed', () => {
    const w = win({ len: 5, left: 2.5, usedPct: 0, kind: 'rolling', window: 'rolling-5h' })
    expect(pace([w], NOW, pacingSettings({}))).toBeNull()                                  // rolling is not in the default kinds
    expect(pace([w], NOW, pacingSettings({ kinds: ['rolling'] }))?.score).toBeCloseTo(1, 5)
  })
})

describe('pacingSettings', () => {
  it('defaults, and the default for each invalid field', () => {
    expect(pacingSettings(undefined)).toMatchObject({ gain: 1, nearReset: 0.2, nearResetBoost: 1.5, minElapsed: 0.05, invalid: false })
    expect(pacingSettings(undefined).kinds).toEqual(['session', 'daily', 'weekly', 'monthly'])
    expect(pacingSettings({ gain: -1, nearReset: 0.4, kinds: ['x'] })).toMatchObject({ gain: 1, nearReset: 0.4, invalid: true })
    expect(pacingSettings({ kinds: ['x'] }).kinds).toEqual(['session', 'daily', 'weekly', 'monthly'])
  })
})

describe('pace (AC2, AC3)', () => {
  it('score is the minimum over active windows and names the tightest, in both directions', () => {
    const under = win({ len: 5, left: 2.5, usedPct: 0 }), over = win({ len: 168, left: 84, usedPct: 80, origin: 'declared', stale: true })
    const r = pace([under, over], NOW)!
    expect(r.score).toBeCloseTo(0.2, 5)
    expect(r).toMatchObject({ window: 'unified-7d', quota_source: 'declared', stale: true })
    expect(pace([over, under], NOW)!.window).toBe('unified-7d')                             // order does not matter
    const both = pace([under, win({ len: 168, left: 84, usedPct: 10 })], NOW)!              // both under pace: the least rising wins
    expect(both.score).toBeCloseTo(0.9, 5)
    expect(both.window).toBe('unified-7d')
  })
  it('a tie keeps the first window of the source', () => {
    const a = win({ len: 168, left: 84, usedPct: 80, window: 'weekly-a' }), b = win({ len: 168, left: 84, usedPct: 80, window: 'weekly-b' })
    expect(pace([a, b], NOW)!.window).toBe('weekly-a')
  })
  it('kinds restricts the windows; all filtered = null', () => {
    const ws = [win({ len: 5, left: 2.5, usedPct: 0 }), win({ len: 168, left: 84, usedPct: 80 })]
    expect(pace(ws, NOW, pacingSettings({ kinds: ['session'] }))!.score).toBe(1)
    expect(pace(ws, NOW, pacingSettings({ kinds: ['monthly'] }))).toBeNull()
    expect(pace([], NOW)).toBeNull()
  })
  it('every source combination is reported as quota_source with stale', () => {
    for (const origin of ['header', 'declared', 'measured', 'provider'] as const)
      for (const stale of [false, true]) {
        const r = pace([win({ len: 5, left: 2.5, usedPct: 10, origin, stale })], NOW)!
        expect(r.quota_source).toBe(origin)
        expect(r.stale).toBe(stale)
      }
  })
})

describe('windowPacingPolicy (AC3, AC4)', () => {
  const model = (id: string, connectionId?: string) => ({ id, name: id, provider: 'openai', endpoint: 'x', cost: { inputPerMillion: 1, outputPerMillion: 1 }, ...(connectionId ? { connectionId } : {}) })
  const input = (cands: any[], config?: any, log?: any) => ({ request: { model: 'auto', messages: [] }, candidates: cands, config, log }) as unknown as PolicyInput

  it('scores by connection, reads each connection once, never excludes, detail carries the facts', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW)
    mockWindows.mockImplementation(async id => id === 'slow' ? [win({ len: 168, left: 84, usedPct: 10 })] : [win({ len: 168, left: 84, usedPct: 90 })])
    const r = await windowPacingPolicy(input([{ model: model('a', 'slow') }, { model: model('b', 'fast') }, { model: model('c', 'slow') }]))
    expect(r.routing.map(e => e.point)).toEqual([expect.closeTo(0.9, 5), expect.closeTo(0.1, 5), expect.closeTo(0.9, 5)])
    expect(mockWindows).toHaveBeenCalledTimes(2)
    expect(r.routing[0]).toMatchObject({ model: 'a', detail: { window: 'unified-7d', kind: 'weekly', expected: 0.5, used: 0.1, quota_source: 'header', stale: false } })
    expect(r.excludes).toBeUndefined()
    expect(r.unscored).toBeUndefined()
  })
  it('no connection, no data, read error, no usable window: unscored with the reason, not in routing', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW)
    const warn = vi.fn()
    mockWindows.mockImplementation(async id => {
      if (id === 'err') throw new Error('boom')
      if (id === 'empty') return []
      return [win({ len: 5, left: 4.9, usedPct: 0 })]                                       // too early
    })
    const r = await windowPacingPolicy(input([{ model: model('a', 'err') }, { model: model('b', 'empty') }, { model: model('c') }, { model: model('d', 'early') }], undefined, { warn }))
    expect(r.routing).toEqual([])
    expect(r.unscored).toEqual([{ model: 'a', reason: 'read_error' }, { model: 'b', reason: 'no_data' }, { model: 'c', reason: 'no_connection' }, { model: 'd', reason: 'no_usable_window' }])
    expect(warn).toHaveBeenCalledTimes(1)
  })
  it('a saved config that is not valid uses defaults, warns and says so in the detail; the request goes on', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW)
    const warn = vi.fn()
    mockWindows.mockResolvedValue([win({ len: 168, left: 84, usedPct: 80 })])
    const r = await windowPacingPolicy(input([{ model: model('a', 'x') }], { gain: -1, gian: 3 }, { warn }))
    expect(r.routing[0]!.point).toBeCloseTo(0.2, 5)                                          // default gain 1
    expect(r.routing[0]!.detail).toMatchObject({ config_invalid: true })
    expect(warn).toHaveBeenCalled()
  })
})

describe('ranking with window-pacing (AC4)', () => {
  const ids = ['a', 'b', 'c']
  const others = [{ type: 'cheapest', weight: 2, routing: [{ model: 'a', point: 1 }, { model: 'b', point: 0.4 }, { model: 'c', point: 0 }] }]
  const without = weightedPolicyMean(ids, others).scores

  it('no data anywhere: policy abstains, scores are those of the other policies with their weights', () => {
    const r = weightedPolicyMean(ids, [...others, { type: 'window-pacing', weight: 1, routing: [] }])
    expect(r.abstained).toEqual(['window-pacing'])
    expect([...r.scores]).toEqual([...without])
  })
  it('data on one candidate only: policy abstains', () => {
    const r = weightedPolicyMean(ids, [...others, { type: 'window-pacing', weight: 1, routing: [{ model: 'a', point: 0.9 }] }])
    expect(r.abstained).toEqual(['window-pacing'])
    expect([...r.scores]).toEqual([...without])
  })
  it('candidate without data is not penalised: its mean is that of the other policies', () => {
    const r = weightedPolicyMean(ids, [...others, { type: 'window-pacing', weight: 1, routing: [{ model: 'a', point: 0.9 }, { model: 'b', point: 0.1 }] }])
    expect(r.abstained).toEqual([])
    expect(r.scores.get('c')).toBe(without.get('c'))
    expect(r.scores.get('a')).toBeCloseTo((1 * 2 + 0.9 * 1) / 3, 5)
    expect(r.scores.get('b')).toBeCloseTo((0.4 * 2 + 0.1 * 1) / 3, 5)
  })
  it('only window-pacing with data on A (0.8) and B (0.3): C without data sits at 0.5, between them', () => {
    const r = weightedPolicyMean(ids, [{ type: 'window-pacing', weight: 1, routing: [{ model: 'a', point: 0.8 }, { model: 'b', point: 0.3 }] }])
    expect(r.scores.get('a')).toBe(0.8); expect(r.scores.get('b')).toBe(0.3); expect(r.scores.get('c')).toBe(0.5)
  })
})
