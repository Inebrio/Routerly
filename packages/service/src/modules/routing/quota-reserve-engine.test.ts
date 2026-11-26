import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({ isAllowed: vi.fn(), getViolatedLimits: vi.fn() }))
vi.mock('./policies/quota-reserve.js', () => ({ quotaReservePolicy: vi.fn() }))
vi.mock('./policies/capability.js', () => ({ capabilityPolicy: vi.fn() }))
vi.mock('./policies/cheapest.js', () => ({ cheapestPolicy: vi.fn() }))

import { routeRequest } from './router.js'
import { RANKING_MAP } from './ranking/index.js'
import { readConfig } from '../config/loader.js'
import { isAllowed } from '../budget/budget.js'
import { quotaReservePolicy } from './policies/quota-reserve.js'
import { capabilityPolicy } from './policies/capability.js'
import { cheapestPolicy } from './policies/cheapest.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ModelConfig, RouterConfig } from '@routerly/shared'

const mockReadConfig = vi.mocked(readConfig)
function mockModels(models: ModelConfig[]): void {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  mockReadConfig.mockImplementation(async (key: string) => (key === 'connections' ? connections : key === 'instances' ? instances : []) as never)
}
afterEach(() => { vi.clearAllMocks() })

const mk = (id: string): ModelConfig => ({ id, name: id, provider: 'openai', endpoint: 'https://x/v1', cost: { inputPerMillion: 1, outputPerMillion: 3 } })
const router = (ids: string[], policies: any[]): RouterConfig => ({ id: 'r', name: 'R', tokens: [], members: [], models: ids.map(modelId => ({ modelId })), policies })
const request: any = { model: 'auto', messages: [{ role: 'user', content: 'Hi' }] }
const QR = { type: 'quota-reserve', enabled: true }

describe('demotes (quota-reserve)', () => {
  it('puts the demoted model last, even when it scores best on another policy', async () => {
    mockModels([mk('quota'), mk('pay')]); vi.mocked(isAllowed).mockResolvedValue(true)
    vi.mocked(quotaReservePolicy).mockResolvedValue({ routing: [{ model: 'quota', point: 0.5 }, { model: 'pay', point: 0.5 }], demotes: ['quota'] })
    vi.mocked(cheapestPolicy).mockResolvedValue({ routing: [{ model: 'quota', point: 1 }, { model: 'pay', point: 0.1 }] })
    const emit = vi.fn()
    const r = await routeRequest(request, router(['quota', 'pay'], [QR, { type: 'cheapest', enabled: true }]), undefined, emit)
    expect(r.models.map(m => m.model)).toEqual(['pay', 'quota'])
    expect(emit.mock.calls.some(c => c[0].message === 'router:demotes' && c[0].details.demoted.quota[0] === 'quota-reserve')).toBe(true)
    const result = r.trace.find(t => t.message === 'router:result')!
    expect((result.details as any).final[1].demoted).toBe(true)
    // The lone non-demoted winner and the demoted fallback both score 0.5 in their own group: not a tie.
    expect((result.details as any).tiedWinners).toBeUndefined()
    expect((r.trace.find(t => t.message === 'router:recap')!.details as any).tie).toBeUndefined()
    // The recap scores come from all candidates, not from each one-model group (that would be 0.5 and 0.5).
    expect((r.trace.find(t => t.message === 'router:recap')!.details as any).final).toEqual([
      { rank: 1, model: 'pay', score: 0.1 },
      { rank: 2, model: 'quota', score: 1, demoted: true },
    ])
    // cheapest tells the two apart, so it is not reported as abstained (quota-reserve gives both 0.5).
    expect(emit.mock.calls.find(c => c[0].message === 'router:abstained')![0].details.policies).toEqual(['quota-reserve'])
  })

  it('asks the decision model once, on the non-demoted group; demoted ranked by default algorithm', async () => {
    mockModels([mk('quota'), mk('pay'), mk('pay2')]); vi.mocked(isAllowed).mockResolvedValue(true)
    vi.mocked(quotaReservePolicy).mockResolvedValue({ routing: ['quota', 'pay', 'pay2'].map(model => ({ model, point: 0.5 })), demotes: ['quota'] })
    const real = RANKING_MAP['decision-model']
    const spy = vi.spyOn(RANKING_MAP, 'decision-model').mockImplementation(async input => { const { decision: _d, ...rest } = input; return real(rest) })
    const r = await routeRequest(request, { ...router(['quota', 'pay', 'pay2'], [QR]), rankingAlgorithm: 'decision-model' } as RouterConfig)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]![0].scoringCandidates.map(c => c.model.id).sort()).toEqual(['pay', 'pay2'])
    expect(r.models.at(-1)!.model).toBe('quota')
    spy.mockRestore()
  })

  it('all demoted: used normally (never blocked), no demoted flag', async () => {
    mockModels([mk('a'), mk('b')]); vi.mocked(isAllowed).mockResolvedValue(true)
    vi.mocked(quotaReservePolicy).mockResolvedValue({ routing: [{ model: 'a', point: 0.5 }, { model: 'b', point: 0.5 }], demotes: ['a', 'b'] })
    const r = await routeRequest(request, router(['a', 'b'], [QR]))
    expect(r.models).toHaveLength(2)
    const result = r.trace.find(t => t.message === 'router:result')!
    expect((result.details as any).final.some((f: any) => f.demoted)).toBe(false)
  })

  it('another policy excluding the pay-per-use model: the demoted one is still served (no all_models_excluded)', async () => {
    mockModels([mk('quota'), mk('pay')]); vi.mocked(isAllowed).mockResolvedValue(true)
    vi.mocked(quotaReservePolicy).mockResolvedValue({ routing: [{ model: 'quota', point: 0.5 }, { model: 'pay', point: 0.5 }], demotes: ['quota'] })
    vi.mocked(capabilityPolicy).mockResolvedValue({ routing: [{ model: 'quota', point: 1 }, { model: 'pay', point: 0 }], excludes: ['pay'] })
    const r = await routeRequest(request, router(['quota', 'pay'], [QR, { type: 'capability', enabled: true }]))
    expect(r.models.map(m => m.model)).toEqual(['quota'])
  })

  it('a demotes-only policy abstains: scores and order equal to the set without it', async () => {
    mockModels([mk('a'), mk('b'), mk('c')]); vi.mocked(isAllowed).mockResolvedValue(true)
    vi.mocked(cheapestPolicy).mockResolvedValue({ routing: [{ model: 'a', point: 0.2 }, { model: 'b', point: 0.9 }, { model: 'c', point: 0.5 }] })
    vi.mocked(quotaReservePolicy).mockResolvedValue({ routing: ['a', 'b', 'c'].map(model => ({ model, point: 0.5 })) })
    const without = await routeRequest(request, router(['a', 'b', 'c'], [{ type: 'cheapest', enabled: true }]))
    const withQr = await routeRequest(request, router(['a', 'b', 'c'], [{ type: 'cheapest', enabled: true }, QR]))
    expect(withQr.models).toEqual(without.models)
    expect((withQr.trace.find(t => t.message === 'router:recap')!.details as any).final).toEqual((without.trace.find(t => t.message === 'router:recap')!.details as any).final)
  })

  it('policy extras (quota_source, stale, extra cost) reach the trace', async () => {
    mockModels([mk('quota'), mk('pay')]); vi.mocked(isAllowed).mockResolvedValue(true)
    vi.mocked(quotaReservePolicy).mockResolvedValue({ routing: [{ model: 'quota', point: 0.5, quota_source: 'declared', stale: true, extraCostPerMillion: 2, secret: 'x' }, { model: 'pay', point: 0.5 }], demotes: ['quota'] })
    const emit = vi.fn()
    await routeRequest(request, router(['quota', 'pay'], [QR]), undefined, emit)
    const e = emit.mock.calls.map(c => c[0]).find(x => x.message === 'policy:result:quota-reserve')!
    expect(e.details.routing[0]).toMatchObject({ quota_source: 'declared', stale: true, extraCostPerMillion: 2 })
    expect(e.details.routing[0]).not.toHaveProperty('secret')
  })
})
