import { describe, it, expect, vi, afterEach } from 'vitest'

// Integration (ROUT-510): the real cheapest policy through routeRequest, not mocked.
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({
  isAllowed: vi.fn(),
  getViolatedLimits: vi.fn(),
  getLimitUsageSnapshot: vi.fn(),
}))

import { routeRequest } from './router.js'
import { readConfig } from '../config/loader.js'
import { isAllowed, getViolatedLimits } from '../budget/budget.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ModelConfig, RouterConfig } from '@routerly/shared'

afterEach(() => { vi.clearAllMocks() })

const model = (id: string, cost: unknown): ModelConfig => ({
  id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1',
  ...(cost === undefined ? {} : { cost: cost as NonNullable<ModelConfig['cost']> }), contextWindow: 128_000,
})

async function run(models: ModelConfig[]) {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  vi.mocked(readConfig).mockImplementation(async (key: string) => {
    if (key === 'connections') return connections as never
    if (key === 'instances') return instances as never
    return [] as never
  })
  vi.mocked(isAllowed).mockResolvedValue(true)
  vi.mocked(getViolatedLimits).mockResolvedValue([])
  const router: RouterConfig = {
    id: 'r510', name: 'r510', tokens: [], members: [],
    models: models.map(m => ({ modelId: m.id })),
    policies: [{ type: 'cheapest', enabled: true, config: {} }],
  }
  const req: any = { model: 'auto', messages: [{ role: 'user', content: 'hi' }] }
  const result = await routeRequest(req, router)
  const entry = result.trace.find(t => t.message === 'policy:result:cheapest')!
  const routing = (entry.details as any).routing as { model: string; point: number; priceUnknown?: boolean }[]
  return { result, routing }
}

describe('cheapest: price not configured through the router (ROUT-510)', () => {
  it('unknown price is flagged in the trace, scored neutral, and a declared 0 still wins', async () => {
    const { result, routing } = await run([
      model('ollama', { inputPerMillion: 0, outputPerMillion: 0 }),
      model('virtual', {}),
      model('paid', { inputPerMillion: 2, outputPerMillion: 2 }),
    ])
    const by = (id: string) => routing.find(r => r.model === id)!
    expect(by('ollama').point).toBe(1)
    expect(by('ollama').priceUnknown).toBeUndefined()
    expect(by('virtual')).toMatchObject({ point: 0.5, priceUnknown: true })
    expect(by('paid').point).toBe(0.5)
    expect(result.models[0]!.model).toBe('ollama')
  })

  it('unknown price does not beat a priced model (old behaviour: free, 1.0)', async () => {
    const { result, routing } = await run([
      model('virtual', {}),
      model('paid', { inputPerMillion: 2, outputPerMillion: 2 }),
    ])
    expect(routing.find(r => r.model === 'virtual')).toMatchObject({ point: 0.5, priceUnknown: true })
    expect(routing.find(r => r.model === 'paid')!.point).toBe(1)
    expect(result.models[0]!.model).toBe('paid')
  })

  it('a model with no cost at all (price not tracked, ROUT-547) is neutral, never the free 1.0', async () => {
    const { result, routing } = await run([
      model('omniroute/auto', undefined),
      model('paid', { inputPerMillion: 2, outputPerMillion: 2 }),
    ])
    expect(routing.find(r => r.model === 'omniroute/auto')).toMatchObject({ point: 0.5, priceUnknown: true })
    expect(result.models[0]!.model).toBe('paid')
  })
})
