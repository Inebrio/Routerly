import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({
  isAllowed: vi.fn(),
  getViolatedLimits: vi.fn(),
  getLimitUsageSnapshot: vi.fn(),
}))

import { routeRequest } from './router.js'
import { rememberToolLoopModel } from './routingMemoryStore.js'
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

describe('keepModelInToolLoop (ROUT-764)', () => {
  const first = { model: 'x', messages: [{ role: 'user', content: 'search the web' }] } as any
  const loop = {
    model: 'x',
    messages: [
      { role: 'user', content: 'search the web' },
      { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'search', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'result' },
    ],
  } as any

  it('serves the remembered model first on a tool-loop continuation, others as fallback', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    rememberToolLoopModel('r-loop', undefined, first, 'openai/c')
    const res = await routeRequest(loop, router({ id: 'r-loop', keepModelInToolLoop: true }))
    expect(res.models.map(m => m.model)).toEqual(['openai/c', 'openai/a', 'openai/b'])
    expect(res.trace.some(t => (t.details as any).note === 'tool_loop_model_kept')).toBe(true)
  })

  it('scores normally when the flag is off', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    rememberToolLoopModel('r-off', undefined, first, 'openai/c')
    const res = await routeRequest(loop, router({ id: 'r-off' }))
    expect(res.trace.some(t => (t.details as any).note === 'tool_loop_model_kept')).toBe(false)
  })

  it('scores normally on the first round (last message is not a tool result)', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    rememberToolLoopModel('r-first', undefined, first, 'openai/c')
    const res = await routeRequest(first, router({ id: 'r-first', keepModelInToolLoop: true }))
    expect(res.trace.some(t => (t.details as any).note === 'tool_loop_model_kept')).toBe(false)
  })

  it('scores normally when nothing was remembered or the turn differs', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    rememberToolLoopModel('r-other', undefined, { model: 'x', messages: [{ role: 'user', content: 'other turn' }] } as any, 'openai/c')
    const res = await routeRequest(loop, router({ id: 'r-other', keepModelInToolLoop: true }))
    expect(res.trace.some(t => (t.details as any).note === 'tool_loop_model_kept')).toBe(false)
  })

  it('falls back to scoring when the remembered model is no longer valid', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    rememberToolLoopModel('r-gone', undefined, first, 'openai/zzz')
    const res = await routeRequest(loop, router({ id: 'r-gone', keepModelInToolLoop: true }))
    expect(res.models.length).toBeGreaterThan(1)
    expect(res.trace.some(t => (t.details as any).note === 'tool_loop_model_kept')).toBe(false)
  })
})

describe('model-preference required (ROUT-904)', () => {
  const pref = (config: Record<string, unknown> = { required: true }, enabled = true) =>
    router({ policies: [{ type: 'cheapest', enabled: true, config: {} }, { type: 'model-preference', enabled, config }] })
  const three = () => setup([model('openai/a'), model('openai/b'), model('openai/c')])

  it('serves only the requested model and says why in the trace, running no policy', async () => {
    three()
    const res = await routeRequest(req('openai/c'), pref())
    expect(res.models.map(m => m.model)).toEqual(['openai/c'])
    expect(res.trace?.find(e => e.message === 'router:result')?.details).toMatchObject({ note: 'client_model_required' })
    expect(res.trace?.some(e => e.message.startsWith('policy:result'))).toBe(false)
  })

  it('throws model_not_available for a name that is not a model of the router', async () => {
    three()
    await expect(routeRequest(req('openai/no-such-model'), pref())).rejects.toThrow(/^model_not_available/)
  })

  it.each(['routerly/ada', ''])('keeps automatic routing for model "%s"', async (name) => {
    three()
    const res = await routeRequest(req(name), pref())
    expect(res.models.length).toBe(3)
  })

  it.each([
    ['required absent', pref({})],
    ['required false', pref({ required: false })],
    ['required not a boolean', pref({ required: 'true' })],
    ['policy disabled', pref({ required: true }, false)],
    ['passthrough router', { ...pref(), kind: 'passthrough' as const }],
  ])('does not filter with %s', async (_label, r) => {
    three()
    const res = await routeRequest(req('openai/no-such-model'), r)
    expect(res.models.length).toBe(3)
  })
})
