import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../../budget/budget.js', () => ({ getConnectionQuotaWindows: vi.fn() }))

import { windowPacingPolicy, pacingScore, pace, windowSeconds } from './window-pacing.js'
import { getConnectionQuotaWindows } from '../../budget/budget.js'
import type { QuotaWindowStatus } from '@routerly/shared'
import type { PolicyInput } from './types.js'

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
    const near = pacingScore(win({ len: 5, left: 0.5, usedPct: 40 }), NOW)!   // expected 0.9, used 0.4
    const far  = pacingScore(win({ len: 5, left: 2.5, usedPct: 0 }), NOW)!    // expected 0.5, used 0 (gap 0.5)
    expect(near).toBeGreaterThan(0.5)
    expect(near).toBe(1)                                                       // gap 0.5 * 1.5 clamped
    expect(far).toBeCloseTo(1, 5)
    expect(pacingScore(win({ len: 5, left: 1.5, usedPct: 40 }), NOW)!).toBeCloseTo(0.5 + 0.3, 5) // 0.7 elapsed vs 0.4, not near
  })
  it('week over pace: score falls below 0.5', () => {
    const s = pacingScore(win({ len: 168, left: 84, usedPct: 80 }), NOW)!      // expected 0.5, used 0.8
    expect(s).toBeCloseTo(0.2, 5)
  })
  it('on pace is neutral; thresholds are configurable', () => {
    expect(pacingScore(win({ len: 168, left: 84, usedPct: 50 }), NOW)).toBeCloseTo(0.5, 5)
    expect(pacingScore(win({ len: 168, left: 84, usedPct: 80 }), NOW, { gain: 0.5 })).toBeCloseTo(0.35, 5)
    expect(pacingScore(win({ len: 5, left: 0.5, usedPct: 70 }), NOW, { nearResetBoost: 1 })).toBeCloseTo(0.7, 5)
  })
  it('cannot be paced: no reset, passed reset, too early, no limit, unknown length', () => {
    expect(pacingScore(win({ len: 5, left: 2, usedPct: 10, resetsAt: undefined }), NOW)).toBeNull()
    expect(pacingScore(win({ len: 5, left: -1, usedPct: 10 }), NOW)).toBeNull()
    expect(pacingScore(win({ len: 5, left: 4.9, usedPct: 0 }), NOW)).toBeNull()
    expect(pacingScore(win({ len: 5, left: 2, usedPct: 10, limit: 0 }), NOW)).toBeNull()
    expect(pacingScore(win({ len: 5, left: 2, usedPct: 10, kind: 'rolling', window: 'requests' }), NOW)).toBeNull()
  })
})

describe('pace (AC2, AC3)', () => {
  it('score is the minimum over active windows and names the tightest', () => {
    const r = pace([win({ len: 5, left: 2.5, usedPct: 0 }), win({ len: 168, left: 84, usedPct: 80, origin: 'declared', stale: true })], NOW)
    expect(r.score).toBeCloseTo(0.2, 5)
    expect(r).toMatchObject({ window: 'unified-7d', quota_source: 'declared', stale: true })
  })
  it('kinds restricts the windows', () => {
    const ws = [win({ len: 5, left: 2.5, usedPct: 0 }), win({ len: 168, left: 84, usedPct: 80 })]
    expect(pace(ws, NOW, { kinds: ['session'] }).score).toBe(1)
  })
  it('no usable window = neutral, no trace fields', () => {
    expect(pace([], NOW)).toEqual({ score: 0.5 })
  })
  it('every source combination is reported as quota_source with stale', () => {
    for (const origin of ['header', 'declared', 'measured', 'provider'] as const)
      for (const stale of [false, true]) {
        const r = pace([win({ len: 5, left: 2.5, usedPct: 10, origin, stale })], NOW)
        expect(r.quota_source).toBe(origin)
        expect(r.stale === true).toBe(stale)
      }
  })
})

describe('windowPacingPolicy (AC4)', () => {
  const model = (id: string, connectionId?: string) => ({ id, name: id, provider: 'openai', endpoint: 'x', cost: { inputPerMillion: 1, outputPerMillion: 1 }, ...(connectionId ? { connectionId } : {}) })
  const input = (cands: any[], config?: any) => ({ request: { model: 'auto', messages: [] }, candidates: cands, config }) as unknown as PolicyInput

  it('scores by connection, reads each connection once, never excludes', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW)
    mockWindows.mockImplementation(async id => id === 'slow' ? [win({ len: 168, left: 84, usedPct: 10 })] : [win({ len: 168, left: 84, usedPct: 90 })])
    const r = await windowPacingPolicy(input([{ model: model('a', 'slow') }, { model: model('b', 'fast') }, { model: model('c', 'slow') }]))
    expect(r.routing.map(e => e.point)).toEqual([expect.closeTo(0.9, 5), expect.closeTo(0.1, 5), expect.closeTo(0.9, 5)])
    expect(mockWindows).toHaveBeenCalledTimes(2)
    expect(r.routing[0]).toMatchObject({ model: 'a', quota_source: 'header', window: 'unified-7d' })
  })
  it('missing data, no connection, or a failing read leaves a neutral 0.5', async () => {
    mockWindows.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce([])
    const r = await windowPacingPolicy(input([{ model: model('a', 'x') }, { model: model('b', 'y') }, { model: model('c') }]))
    expect(r.routing.map(e => e.point)).toEqual([0.5, 0.5, 0.5])
    expect(r.routing[0]).toEqual({ model: 'a', point: 0.5 })
  })
})
