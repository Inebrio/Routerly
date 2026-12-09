import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../../budget/budget.js', () => ({ getConnectionQuotaWindows: vi.fn() }))

import { quotaReservePolicy } from './quota-reserve.js'
import { readConfig } from '../../config/loader.js'
import { getConnectionQuotaWindows } from '../../budget/budget.js'
import type { PolicyInput } from './types.js'
import type { QuotaWindowStatus } from '@routerly/shared'

const mockWindows = vi.mocked(getConnectionQuotaWindows)
afterEach(() => { vi.clearAllMocks() })

const model = (id: string, connectionId: string, price = [1, 3]) => ({ id, name: id, provider: 'openai', endpoint: 'x', connectionId, cost: { inputPerMillion: price[0], outputPerMillion: price[1] } }) as never
const win = (window: string, remaining: number, o: Partial<QuotaWindowStatus> = {}): QuotaWindowStatus => ({
  window, kind: window.startsWith('unified-7d') ? 'weekly' : window === 'monthly' ? 'monthly' : window.startsWith('unified-5h') ? 'session' : 'rolling',
  unit: 'percent', limit: 100, used: 100 - remaining, remaining, readAt: 'now', origin: 'declared', stale: false, ...o,
})
const run = (priority: boolean, config?: unknown, cands = [{ model: model('q', 'cq', [0, 0]) }, { model: model('p', 'cp', [10, 30]) }]) => {
  vi.mocked(readConfig as (k: string) => Promise<any>).mockResolvedValue([{ id: 'r', ...(priority ? { quotaPriority: true } : {}) }])
  return quotaReservePolicy({ request: {} as never, candidates: cands, config, routerId: 'r' } as PolicyInput)
}
const byConn = (m: Record<string, QuotaWindowStatus[] | Error>) => mockWindows.mockImplementation(async id => { const v = m[id]; if (v instanceof Error) throw v; return v ?? [] })

describe('quotaReservePolicy', () => {
  it('AC1: non priority below threshold demotes the quota model, with extra cost; priority keeps it', async () => {
    byConn({ cq: [win('unified-7d', 10)] })
    const non = await run(false)
    expect(non.demotes).toEqual(['q'])
    expect(non.routing[0]).toMatchObject({ demoted: true, quota_source: 'declared', remainingPercent: 10, reservePercent: 20, payPerUseCostPerMillion: 20, quotaCostPerMillion: 0, extraCostPerMillion: 20 })
    const pri = await run(true)
    expect(pri.demotes).toBeUndefined()
    expect(pri.routing[0]).toMatchObject({ demoted: false, priority: true })
  })

  it('equal to the threshold is not below; above is untouched', async () => {
    byConn({ cq: [win('unified-7d', 20)] })
    expect((await run(false)).demotes).toBeUndefined()
    byConn({ cq: [win('unified-7d', 80)] })
    expect((await run(false)).demotes).toBeUndefined()
  })

  it('AC2: every origin and stale reach the trace', async () => {
    for (const origin of ['header', 'declared', 'measured'] as const) {
      for (const stale of [false, true]) {
        byConn({ cq: [win('unified-7d', 5, { origin, stale })] })
        const out = await run(false)
        expect(out.routing[0]!.quota_source).toBe(origin)
        expect(out.routing[0]!.stale).toBe(stale ? true : undefined)
      }
    }
  })

  it('tightest quota window decides; rate-limit (rolling) windows are not quota', async () => {
    byConn({ cq: [win('unified-5h', 90), win('unified-7d', 5), win('tokens', 1)] })
    const out = await run(false)
    expect(out.routing[0]).toMatchObject({ window: 'unified-7d', remainingPercent: 5 })
    // pay-per-use connection with only rate-limit headers at 5%: never demoted, no quota data
    byConn({ cp: [win('tokens', 5), win('requests', 1)] })
    const pay = await run(false)
    expect(pay.demotes).toBeUndefined()
    expect(pay.routing[1]).toEqual({ model: 'p', point: 0.5 })
  })

  it('a prepaid balance is not a quota window: never demoted (ROUT-1366)', async () => {
    byConn({ cp: [win('balance', 1, { kind: 'balance', unit: 'usd' })] })
    const out = await run(false)
    expect(out.demotes).toBeUndefined()
    expect(out.routing[1]).toEqual({ model: 'p', point: 0.5 })
  })

  it('declared monthly counts as quota', async () => {
    byConn({ cq: [win('monthly', 10)] })
    expect((await run(false)).demotes).toEqual(['q'])
  })

  it('AC3: no data, read error, no connection: untouched, all points neutral', async () => {
    byConn({ cq: new Error('boom') })
    const out = await run(false)
    expect(out.demotes).toBeUndefined()
    expect(out.routing.every(r => r.point === 0.5)).toBe(true)
    byConn({})
    expect((await run(false, undefined, [{ model: { id: 'legacy' } as never }])).demotes).toBeUndefined()
  })

  it('router missing: not priority, still works', async () => {
    byConn({ cq: [win('unified-7d', 1)] })
    vi.mocked(readConfig as (k: string) => Promise<any>).mockResolvedValue([])
    const out = await quotaReservePolicy({ request: {} as never, candidates: [{ model: model('q', 'cq') }], routerId: 'gone' } as PolicyInput)
    expect(out.demotes).toEqual(['q'])
  })

  it('reservePercent: 0 never demotes, 100 demotes below full, invalid falls back to 20', async () => {
    byConn({ cq: [win('unified-7d', 0)] })
    expect((await run(false, { reservePercent: 0 })).demotes).toBeUndefined()
    byConn({ cq: [win('unified-7d', 99)] })
    expect((await run(false, { reservePercent: 100 })).demotes).toEqual(['q'])
    byConn({ cq: [win('unified-7d', 15)] })
    expect((await run(false, { reservePercent: 'x' })).demotes).toEqual(['q'])
  })

  it('unknown price: priceUnknown and null, never zero', async () => {
    byConn({ cq: [win('unified-7d', 5)] })
    const out = await run(false, undefined, [{ model: { ...(model('q', 'cq') as object), cost: {} } as never }, { model: model('p', 'cp') }])
    expect(out.routing[0]).toMatchObject({ priceUnknown: true, extraCostPerMillion: null })
  })

  it('one read per connection', async () => {
    byConn({ cq: [win('unified-7d', 50)] })
    await run(false, undefined, [{ model: model('a', 'cq') }, { model: model('b', 'cq') }])
    expect(mockWindows).toHaveBeenCalledTimes(1)
  })

  it('ROUT-1323: the pay-per-use price is the one of the window active at the request start', async () => {
    byConn({ cq: [win('unified-7d', 10)] })
    const windowed = { id: 'p', name: 'p', provider: 'openai', endpoint: 'x', connectionId: 'cp', cost: { inputPerMillion: 10, outputPerMillion: 30, pricingSchedule: [{ from: '00:00', to: '12:00', timezone: 'UTC', inputPerMillion: 5, outputPerMillion: 15 }] } } as never
    vi.mocked(readConfig as (k: string) => Promise<any>).mockResolvedValue([{ id: 'r' }])
    const at = (iso: string) => quotaReservePolicy({ request: {} as never, candidates: [{ model: model('q', 'cq', [0, 0]) }, { model: windowed }], routerId: 'r', at: new Date(iso) } as PolicyInput)
    expect((await at('2026-12-09T06:00:00Z')).routing[0]).toMatchObject({ payPerUseCostPerMillion: 10 })
    expect((await at('2026-12-09T18:00:00Z')).routing[0]).toMatchObject({ payPerUseCostPerMillion: 20 })
  })
})
