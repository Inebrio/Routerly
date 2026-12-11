import { describe, it, expect, vi, beforeEach } from 'vitest'

// Only the configuration is faked: the source chain, the samples and the hysteresis state are the real ones.
vi.mock('../../config/loader.js', () => ({ readConfig: vi.fn() }))

import { quotaThrottlePolicy, withThrottle } from './quota-throttle.js'
import { readConfig } from '../../config/loader.js'
import { getConnectionQuotaWindows } from '../../budget/budget.js'
import { allThrottle, clearThrottle } from '../../budget/quota-throttle-state.js'
import { clearProviderQuota, forgetProviderQuota, recordProviderRead } from '../../budget/provider-quota.js'
import type { PolicyInput } from './types.js'

const H = 3_600_000
const MIN = 60_000
const NOW = new Date('2026-11-23T12:00:00Z')
const at = (ms: number) => new Date(NOW.getTime() + ms)
const RESET = at(10 * H).toISOString()

const provider = { provider: { enabled: true, maxAgeSec: 3600 } }
let connections: { id: string; quota?: object }[]
beforeEach(() => {
  clearProviderQuota()
  clearThrottle()
  connections = [{ id: 'c1', quota: provider }, { id: 'c2', quota: provider }]
  vi.mocked(readConfig).mockImplementation(async (key: string) => (key === 'connections' ? connections : []) as never)
})

/** One read of the provider at `ms` from NOW: `{ window: used percent }`, every window resetting in 10 hours. */
function read(connectionId: string, ms: number, used: Record<string, number>, resetsAt = RESET) {
  recordProviderRead(connectionId, Object.entries(used).map(([window, u]) => ({ window, unit: 'percent' as const, limit: 100, used: u, resetsAt })), 168, at(ms).getTime())
}

const candidate = (id: string, connectionId?: string) => ({ model: { id, ...(connectionId ? { connectionId } : {}) } }) as unknown as PolicyInput['candidates'][number]

async function run(ms: number, { config, traceId = 'trace-1', routerId = 'r1', models = [candidate('a', 'c1')] }: { config?: unknown; traceId?: string | undefined; routerId?: string; models?: PolicyInput['candidates'] } = {}) {
  const out = await quotaThrottlePolicy({ request: {} as never, candidates: models, config, routerId, at: at(ms), ...(traceId !== undefined ? { traceId } : {}) })
  return { ...out, entries: out.unscored as { model: string; reason: string; detail?: Record<string, unknown> }[] }
}
const detailAt = async (ms: number, opts: Parameters<typeof run>[1] = {}) => (await run(ms, opts)).entries[0]!.detail!

/** 50% used with 10 hours left (5 %/h sustainable) after burning `35 -> 50` in two hours: pace 1.5. */
function burning() {
  read('c1', -2 * H, { 'unified-7d': 35 })
  read('c1', 0, { 'unified-7d': 50 })
}

describe('quota-throttle on a simulated clock (criterion 5)', () => {
  it('over the pace the grant goes down step by step; back under it, it returns only after holdUp', async () => {
    read('c1', -2 * H, { 'unified-7d': 35 })
    read('c1', -H, { 'unified-7d': 40 }) // 5 %/h: sustainable
    expect(await detailAt(-H + MIN)).toMatchObject({ grant: 1, throttled: false })

    read('c1', 0, { 'unified-7d': 50 })
    expect(await detailAt(0)).toMatchObject({ grant: 0.5, throttled: true, held: false, window: 'unified-7d', kind: 'weekly', used: 50, cap: 100, base: 0.5, quota_source: 'provider', stale: false })

    read('c1', 5 * MIN, { 'unified-7d': 55 })
    expect(await detailAt(5 * MIN)).toMatchObject({ grant: 0.1, held: false })

    // consumption stops: after 4 hours the burst is out of the lookback and the pace is zero
    read('c1', 5 * MIN + 1000, { 'unified-7d': 55 })
    expect(await detailAt(6 * MIN)).toMatchObject({ grant: 0.1 })
    read('c1', 4 * H - 20 * MIN, { 'unified-7d': 55 })
    read('c1', 4 * H, { 'unified-7d': 55 })
    expect(await detailAt(4 * H)).toMatchObject({ grant: 1, throttled: false, rate_ratio: 0 })
  })

  it('a rise within holdUp is held, then granted', async () => {
    burning()
    expect(await detailAt(0)).toMatchObject({ grant: 0.5 })
    read('c1', 5 * MIN, { 'unified-7d': 50 }) // slightly slower: raw grant 0.6
    expect(await detailAt(5 * MIN)).toMatchObject({ grant: 0.5, held: true })
    expect(await detailAt(10 * MIN)).toMatchObject({ grant: 0.6, held: false })
  })

  it('a new period starts clean', async () => {
    burning()
    expect(await detailAt(0)).toMatchObject({ grant: 0.5 })
    read('c1', 5 * MIN, { 'unified-7d': 1 }, at(100 * H).toISOString())
    expect(await detailAt(5 * MIN)).toMatchObject({ grant: 1, held: false })
  })

  it('two windows that disagree: the tightest wins', async () => {
    read('c1', 0, { 'unified-7d': 10, 'unified-5h': 88 }, at(2 * H).toISOString())
    expect(await detailAt(0)).toMatchObject({ window: 'unified-5h', grant: 0.5 })
  })

  it('on equal grants it names the window closest to its cap, not the first one', async () => {
    read('c1', 0, { 'unified-5h': 96, 'unified-7d': 10 }, at(2 * H).toISOString())
    await run(0) // 5h closed and now held; 7d free
    read('c1', 5 * MIN, { 'unified-5h': 10, 'unified-7d': 99 }, at(2 * H).toISOString())
    expect(await detailAt(5 * MIN)).toMatchObject({ window: 'unified-7d', grant: 0, held: false })
  })

  it('two routers on one connection share the memory; other settings have their own', async () => {
    burning()
    await run(0, { routerId: 'r1' })
    read('c1', 5 * MIN, { 'unified-7d': 50 })
    expect(await detailAt(5 * MIN, { routerId: 'r2' })).toMatchObject({ grant: 0.5, held: true })
    expect(await detailAt(5 * MIN, { routerId: 'r3', config: { holdUp: 300 } })).toMatchObject({ grant: 0.6, held: false })
  })

  it('a forgotten connection starts again', async () => {
    burning()
    await run(0)
    forgetProviderQuota('c1')
    read('c1', 5 * MIN, { 'unified-7d': 50 })
    expect(await detailAt(5 * MIN)).toMatchObject({ grant: 1, held: false })
  })
})

describe('quota-throttle admission', () => {
  it('lets through the granted share of the requests, the same way every time', async () => {
    burning()
    const demoted: boolean[] = []
    for (let i = 0; i < 400; i++) demoted.push((await run(0, { traceId: `t-${i}` })).demotes !== undefined)
    expect(demoted.filter(Boolean).length).toBeGreaterThan(160)
    expect(demoted.filter(Boolean).length).toBeLessThan(240)
    for (let i = 0; i < 20; i++) expect((await run(0, { traceId: `t-${i}` })).demotes !== undefined).toBe(demoted[i])
  })

  it('never votes and never excludes; a refused request sees the model demoted', async () => {
    read('c1', 0, { 'unified-7d': 99 })
    const out = await run(0)
    expect(out.routing).toEqual([])
    expect(out.excludes).toBeUndefined()
    expect(out.demotes).toEqual(['a'])
    expect(out.entries).toEqual([{ model: 'a', reason: 'throttled', detail: expect.objectContaining({ grant: 0, admitted: false }) }])
  })

  it('without a trace id (route preview) only a closed window demotes', async () => {
    burning()
    expect((await run(0, { traceId: undefined })).demotes).toBeUndefined()
    read('c1', 5 * MIN, { 'unified-7d': 99 })
    expect((await run(5 * MIN, { traceId: undefined })).demotes).toEqual(['a'])
  })

  it('two models of one connection are judged once and admitted each on its own', async () => {
    burning()
    const out = await run(0, { models: [candidate('a', 'c1'), candidate('b', 'c1')] })
    expect(out.entries.map(e => e.detail!['grant'])).toEqual([0.5, 0.5])
  })
})

describe('quota-throttle with missing, old or broken data', () => {
  it('says why it does not judge, and demotes nobody', async () => {
    connections = [{ id: 'c1', quota: provider }, { id: 'c2' }, { id: 'old', quota: { header: true, ...provider } }]
    read('old', -2 * H, { 'unified-7d': 99 }) // expired, and nothing else answers: no window at all
    read('c1', 0, { requests: 99 })
    const out = await run(0, { models: [candidate('n'), candidate('e', 'c2'), candidate('x', 'old'), candidate('r', 'c1')] })
    expect(out.demotes).toBeUndefined()
    expect(out.entries.map(e => [e.model, e.reason])).toEqual([['n', 'no_connection'], ['e', 'no_data'], ['x', 'no_data'], ['r', 'no_usable_window']])
  })

  it('a stale window, a passed reset and a window just opened are no judgement', async () => {
    connections = [{ id: 'c1', quota: { ...provider, declared: [{ window: 'unified-7d', unit: 'percent', used: 99, resetsAt: RESET, declaredAt: NOW.toISOString() }] } }]
    read('c1', -2 * H, { 'unified-7d': 99 }) // the provider value expired: the declared one answers, as stale
    expect((await run(0)).entries[0]).toMatchObject({ reason: 'stale', detail: { window: 'unified-7d', stale: true, quota_source: 'declared' } })

    connections = [{ id: 'c1', quota: provider }]
    read('c1', 0, { 'unified-7d': 99 }, at(-1).toISOString())
    expect((await run(0)).entries[0]!.reason).toBe('no_data') // a passed reset expires the reading
    read('c1', 0, { 'unified-7d': 99 }, at(167 * H).toISOString())
    expect((await run(0)).entries[0]!.reason).toBe('too_early')
  })

  it('a failed read leaves the candidate alone', async () => {
    vi.mocked(readConfig).mockRejectedValue(new Error('disk'))
    const out = await run(0)
    expect(out.demotes).toBeUndefined()
    expect(out.entries).toEqual([{ model: 'a', reason: 'read_error' }])
  })

  it('an invalid saved config falls back to the defaults and says so', async () => {
    burning()
    expect(await detailAt(0, { config: { soft: 5 } })).toMatchObject({ grant: 0.5, config_invalid: true })
  })
})

describe('withThrottle: the policy read without writing (ROUT-1397)', () => {
  const view = async (ms: number, config?: unknown) => withThrottle('c1', await getConnectionQuotaWindows('c1', at(ms)), config, at(ms))
  const state = () => JSON.stringify([...allThrottle()].map(([c, m]) => [c, [...m]]))

  it('gives the grant the policy traces, with cap, pace and mark', async () => {
    burning()
    const traced = await detailAt(0)
    // 50% used, cap 100, 10 hours left: 5%/h sustainable, so one hour ahead is 55%.
    expect((await view(0))[0]!.throttle).toEqual({ cap: 100, grant: traced['grant'], pacePerHour: 5, paceMark: 55 })
  })

  it('honours a held rise, and the next request gets the same grant', async () => {
    burning()
    await run(0)
    read('c1', 5 * MIN, { 'unified-7d': 50 }) // raw grant 0.6, held at 0.5
    expect((await view(5 * MIN))[0]!.throttle).toMatchObject({ grant: 0.5 })
    expect(await detailAt(5 * MIN)).toMatchObject({ grant: 0.5, held: true })
  })

  it('never writes the hysteresis: not without state, not on a state older than an hour', async () => {
    burning()
    await view(0)
    expect(state()).toBe('[]')
    await run(0)
    const before = state()
    read('c1', 2 * H, { 'unified-7d': 50 })
    await view(2 * H)
    expect(state()).toBe(before)
  })

  it('without a provider series or with rateControl off there is no pace', async () => {
    burning()
    expect((await view(0, { rateControl: false }))[0]!.throttle).toEqual({ cap: 100, grant: 1 })
    connections = [{ id: 'c1', quota: { declared: [{ window: 'unified-7d', unit: 'percent', used: 50, resetsAt: RESET, declaredAt: NOW.toISOString() }] } }]
    clearProviderQuota()
    expect((await view(0))[0]!.throttle).toEqual({ cap: 100, grant: 1 })
  })

  it('over the cap the pace is zero and the mark sits on the cap', async () => {
    burning()
    expect((await view(0, { weeklyCap: 40 }))[0]!.throttle).toEqual({ cap: 40, grant: 0, pacePerHour: 0, paceMark: 40 })
  })

  it('a window it does not judge carries only the cap; a kind it does not consider carries nothing', async () => {
    connections = [{ id: 'c1', quota: { ...provider, declared: [{ window: 'unified-7d', unit: 'percent', used: 99, resetsAt: RESET, declaredAt: NOW.toISOString() }] } }]
    read('c1', -2 * H, { 'unified-7d': 99 }) // expired: the declared value answers, as stale
    expect((await view(0, { weeklyCap: 90 }))[0]!.throttle).toEqual({ cap: 90 })
    connections = [{ id: 'c1', quota: provider }]
    read('c1', 0, { 'unified-7d': 99 }, at(167 * H).toISOString()) // just opened
    expect((await view(0))[0]!.throttle).toEqual({ cap: 100 })
    read('c1', 0, { requests: 99, 'unified-7d': 10 })
    expect((await view(0, { kinds: ['session'] })).map(w => w.throttle)).toEqual([undefined, undefined])
  })
})
