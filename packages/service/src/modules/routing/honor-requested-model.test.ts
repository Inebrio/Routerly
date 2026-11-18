import { describe, it, expect, vi, afterEach } from 'vitest'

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

const model = (id: string): ModelConfig => ({
  id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1',
  cost: { inputPerMillion: 1, outputPerMillion: 3 }, contextWindow: 128_000,
})

function setup(models: ModelConfig[]): void {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  vi.mocked(readConfig).mockImplementation(async (key: string) => {
    if (key === 'connections') return connections as never
    if (key === 'instances') return instances as never
    return [] as never
  })
  vi.mocked(isAllowed).mockResolvedValue(true)
  vi.mocked(getViolatedLimits).mockResolvedValue([])
}

const router = (extra: Partial<RouterConfig> = {}): RouterConfig => ({
  id: 'r', name: 'R', tokens: [], members: [],
  models: ['openai/a', 'openai/b', 'openai/c'].map(modelId => ({ modelId })),
  policies: [{ type: 'cheapest', enabled: true, config: {} }],
  ...extra,
})
const req = (m: string): any => ({ model: m, messages: [{ role: 'user', content: 'hi' }] })

describe('honorRequestedModel (ROUT-693)', () => {
  it('serves only the requested model when it is a model of the router', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const res = await routeRequest(req('openai/c'), router({ honorRequestedModel: true }))
    expect(res.models.map(m => m.model)).toEqual(['openai/c'])
  })

  it('throws model_not_available for a name that is not a model of the router', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    await expect(routeRequest(req('openai/no-such-model'), router({ honorRequestedModel: true }))).rejects.toThrow(/^model_not_available/)
  })

  it('keeps automatic routing for routerly/ada', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const res = await routeRequest(req('routerly/ada'), router({ honorRequestedModel: true }))
    expect(res.models.length).toBeGreaterThan(1)
  })

  it('does not change routing when the flag is off (existing clients)', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const res = await routeRequest(req('openai/no-such-model'), router())
    expect(res.models.length).toBeGreaterThan(1)
  })
})
