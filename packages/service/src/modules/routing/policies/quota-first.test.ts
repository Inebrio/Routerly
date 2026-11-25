import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../../budget/budget.js', () => ({ getConnectionQuotaWindows: vi.fn() }))

import { quotaFirstPolicy } from './quota-first.js'
import { readConfig } from '../../config/loader.js'
import { getConnectionQuotaWindows } from '../../budget/budget.js'
import type { PolicyInput } from './types.js'

const conns = vi.mocked(readConfig as (k: string) => Promise<any>)
const windows = vi.mocked(getConnectionQuotaWindows)
afterEach(() => { vi.clearAllMocks() })

const cand = (id: string, connectionId: string) => ({ model: { id, connectionId } as any })
const win = (o: Partial<any> = {}) => ({ window: 'daily', kind: 'daily', unit: 'requests', limit: 100, used: 20, remaining: 80, readAt: '', origin: 'header', stale: false, ...o })
const run = (candidates: any[], config?: any) => quotaFirstPolicy({ request: {}, candidates, config } as unknown as PolicyInput)
const setup = (byConn: Record<string, any[]>, free: Record<string, string | undefined> = { a: 'daily', b: 'daily' }) => {
  conns.mockResolvedValue(Object.keys(free).map(id => ({ id, quota: free[id] ? { freeWindow: free[id] } : undefined })))
  windows.mockImplementation(async id => byConn[id] ?? [])
}

describe('quotaFirstPolicy', () => {
  it('AC1 available quota beats base; larger residual wins on a tie', async () => {
    setup({ a: [win({ remaining: 80 })], b: [win({ remaining: 20 })], c: [] }, { a: 'daily', b: 'daily', c: undefined })
    const r = (await run([cand('ma', 'a'), cand('mb', 'b'), cand('mc', 'c')])).routing
    expect(r[0]!.point).toBeCloseTo(0.98); expect(r[1]!.point).toBeCloseTo(0.92); expect(r[2]!.point).toBe(0.5)
    expect(r[0]).toMatchObject({ quota_state: 'available', quota_source: 'header' })
  })

  it('AC1 exhausted: base score by default, demoted (last resort) when configured', async () => {
    setup({ a: [win({ remaining: 0, used: 100 })], b: [win()] })
    const base = await run([cand('ma', 'a'), cand('mb', 'b')])
    expect(base.routing[0]).toMatchObject({ point: 0.5, quota_state: 'exhausted' }); expect(base.excludes).toBeUndefined(); expect(base.demotes).toBeUndefined()
    const ex = await run([cand('ma', 'a'), cand('mb', 'b')], { onExhausted: 'last-resort' })
    expect(ex.demotes).toEqual(['ma']); expect(ex.excludes).toBeUndefined(); expect(ex.routing[0]!.point).toBe(0.5)
  })

  it('last resort never excludes, even when every candidate is exhausted', async () => {
    setup({ a: [win({ remaining: 0 })], b: [win({ remaining: 0 })] })
    const r = await run([cand('ma', 'a'), cand('mb', 'b')], { onExhausted: 'last-resort' })
    expect(r.excludes).toBeUndefined(); expect(r.demotes).toEqual(['ma', 'mb'])
  })

  it('AC2 trace carries quota_source and stale from the chain', async () => {
    setup({ a: [win({ origin: 'declared', stale: true })], b: [win({ origin: 'measured' })] })
    const r = (await run([cand('ma', 'a'), cand('mb', 'b')])).routing
    expect(r[0]).toMatchObject({ quota_source: 'declared', stale: true }); expect(r[1]).toMatchObject({ quota_source: 'measured' }); expect(r[1]!.stale).toBeUndefined()
  })

  it('AC2/AC4 missing window or no freeWindow = base score, neither penalised nor excluded', async () => {
    setup({ a: [] }, { a: 'daily', b: undefined })
    const r = await run([cand('ma', 'a'), cand('mb', 'b')], { onExhausted: 'last-resort', baseScore: 0.4 })
    expect(r.routing.map(x => x.point)).toEqual([0.4, 0.4]); expect(r.routing[0]!.quota_state).toBe('unknown'); expect(r.excludes).toBeUndefined(); expect(r.demotes).toBeUndefined()
  })

  it('AC3 after the reset the resolved window has quota again', async () => {
    setup({ a: [win({ remaining: 0 })], b: [] })
    expect((await run([cand('ma', 'a')])).routing[0]!.quota_state).toBe('exhausted')
    windows.mockResolvedValue([win({ remaining: 100, used: 0 })] as any)
    expect((await run([cand('ma', 'a')])).routing[0]).toMatchObject({ quota_state: 'available', point: 1 })
  })
})
