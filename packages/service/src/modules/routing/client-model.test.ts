import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({
  isAllowed: vi.fn(),
  getViolatedLimits: vi.fn(),
  getLimitUsageSnapshot: vi.fn(),
}))

import { routeRequest } from './router.js'
import { matchClientModel } from './client-model.js'
import { rememberToolLoopModel } from './routingMemoryStore.js'
import { InMemoryResilienceStore } from '../resilience/store.js'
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
    await rememberToolLoopModel('r-loop', undefined, first, 'openai/c')
    const res = await routeRequest(loop, router({ id: 'r-loop', keepModelInToolLoop: true }))
    expect(res.models.map(m => m.model)).toEqual(['openai/c', 'openai/a', 'openai/b'])
    expect(res.trace.some(t => (t.details as any).note === 'tool_loop_model_kept')).toBe(true)
  })

  it('scores normally when the flag is off', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    await rememberToolLoopModel('r-off', undefined, first, 'openai/c')
    const res = await routeRequest(loop, router({ id: 'r-off' }))
    expect(res.trace.some(t => (t.details as any).note === 'tool_loop_model_kept')).toBe(false)
  })

  it('scores normally on the first round (last message is not a tool result)', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    await rememberToolLoopModel('r-first', undefined, first, 'openai/c')
    const res = await routeRequest(first, router({ id: 'r-first', keepModelInToolLoop: true }))
    expect(res.trace.some(t => (t.details as any).note === 'tool_loop_model_kept')).toBe(false)
  })

  it('scores normally when nothing was remembered or the turn differs', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    await rememberToolLoopModel('r-other', undefined, { model: 'x', messages: [{ role: 'user', content: 'other turn' }] } as any, 'openai/c')
    const res = await routeRequest(loop, router({ id: 'r-other', keepModelInToolLoop: true }))
    expect(res.trace.some(t => (t.details as any).note === 'tool_loop_model_kept')).toBe(false)
  })

  it('falls back to scoring when the remembered model is no longer valid', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    await rememberToolLoopModel('r-gone', undefined, first, 'openai/zzz')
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

describe('client model name vs connection id (ROUT-1029)', () => {
  // Claude Code sends the upstream name; the router registers it under its connection id.
  const upstream = (id: string, upstreamModelId: string): ModelConfig => ({ ...model(id), upstreamModelId })
  const claudeRouter = (config: Record<string, unknown>, enabled = true): RouterConfig => router({
    models: ['anthropic-oauth/claude-sonnet-5-5', 'anthropic-oauth/claude-haiku-5-5'].map(modelId => ({ modelId })),
    policies: [{ type: 'model-preference', enabled, config }],
  })
  const sonnet = 'anthropic-oauth/claude-sonnet-5-5'

  it('gives the bonus to the connection model named by its upstream name (AC1)', async () => {
    setup([upstream(sonnet, 'claude-sonnet-5-5'), upstream('anthropic-oauth/claude-haiku-5-5', 'claude-haiku-5-5')])
    const res = await routeRequest(req('claude-sonnet-5-5'), claudeRouter({ bonus: 1 }))
    const entries = res.trace?.find(e => e.message === 'policy:result:model-preference')?.details?.routing as any[]
    expect(entries.find(e => e.model === sonnet)).toMatchObject({ point: 1 })
    expect(entries.find(e => e.model === 'anthropic-oauth/claude-haiku-5-5')).toMatchObject({ point: 0 })
  })

  it('serves the connection model for required when the name is the upstream one (AC1)', async () => {
    setup([upstream(sonnet, 'claude-sonnet-5-5'), upstream('anthropic-oauth/claude-haiku-5-5', 'claude-haiku-5-5')])
    const res = await routeRequest(req('claude-sonnet-5-5'), claudeRouter({ required: true }))
    expect(res.models.map(m => m.model)).toEqual([sonnet])
  })

  it('treats two connections with the same model as one name: both get the bonus and both are served for required (AC2)', async () => {
    setup([upstream('conn-a/claude-sonnet-5-5', 'claude-sonnet-5-5'), upstream('conn-b/claude-sonnet-5-5', 'claude-sonnet-5-5')])
    const twoRouter = (config: Record<string, unknown>) => router({
      models: [{ modelId: 'conn-a/claude-sonnet-5-5' }, { modelId: 'conn-b/claude-sonnet-5-5' }],
      policies: [{ type: 'model-preference', enabled: true, config }],
    })
    const bonus = await routeRequest(req('claude-sonnet-5-5'), twoRouter({ bonus: 1 }))
    const entries = bonus.trace?.find(e => e.message === 'policy:result:model-preference')?.details?.routing as any[]
    expect(entries.filter(e => e.point === 1).map(e => e.model).sort()).toEqual(['conn-a/claude-sonnet-5-5', 'conn-b/claude-sonnet-5-5'])
    const only = await routeRequest(req('claude-sonnet-5-5'), twoRouter({ required: true }))
    // Declared order: the first connection serves, the other one is its fallback (same model, no other model).
    expect(only.models.map(m => m.model)).toEqual(['conn-a/claude-sonnet-5-5', 'conn-b/claude-sonnet-5-5'])
  })

  it('keeps the declared order when limit checks finish out of order (AC2)', async () => {
    setup([upstream('conn-a/claude-sonnet-5-5', 'claude-sonnet-5-5'), upstream('conn-b/claude-sonnet-5-5', 'claude-sonnet-5-5')])
    // The first declared connection answers last.
    vi.mocked(isAllowed).mockImplementation(async (m: ModelConfig) => {
      await new Promise(r => setTimeout(r, m.id === 'conn-a/claude-sonnet-5-5' ? 30 : 0))
      return true
    })
    const r = router({
      models: [{ modelId: 'conn-a/claude-sonnet-5-5' }, { modelId: 'conn-b/claude-sonnet-5-5' }],
      policies: [{ type: 'model-preference', enabled: true, config: { required: true } }],
    })
    for (let i = 0; i < 3; i++) {
      const res = await routeRequest(req('claude-sonnet-5-5'), r)
      expect(res.models.map(m => m.model)).toEqual(['conn-a/claude-sonnet-5-5', 'conn-b/claude-sonnet-5-5'])
    }
  })

  describe('a connection whose breaker is open goes last (ROUT-985 with required, AC2)', () => {
    const a = 'conn-a/claude-sonnet-5-5'
    const b = 'conn-b/claude-sonnet-5-5'
    const twoRequired = (extra: Partial<RouterConfig> = {}) => router({
      models: [{ modelId: a }, { modelId: b }],
      policies: [{ type: 'model-preference', enabled: true, config: { required: true } }],
      ...extra,
    })
    // The test helper names each model's connection `conn-<model id>`.
    const openBreaker = (store: InMemoryResilienceStore, modelId: string) => {
      for (let i = 0; i < 5; i++) store.record({ level: 'connection', id: `conn-${modelId}` }, { category: 'server' })
    }

    it('serves the healthy connection first, keeps the broken one as last fallback, and traces router:demotes', async () => {
      setup([upstream(a, 'claude-sonnet-5-5'), upstream(b, 'claude-sonnet-5-5')])
      const store = new InMemoryResilienceStore()
      openBreaker(store, a)
      const emitted: any[] = []
      for (let i = 0; i < 3; i++) {
        emitted.length = 0
        const res = await routeRequest(req('claude-sonnet-5-5'), twoRequired(), undefined, e => { emitted.push(e) }, undefined, undefined, undefined, store)
        expect(res.models.map(m => m.model)).toEqual([b, a])
        expect(res.trace.find(e => e.message === 'router:demotes')?.details).toEqual({ demoted: { [a]: ['resilience'] } })
        const messages = emitted.map(e => e.message)
        expect(messages.indexOf('router:demotes')).toBeLessThan(messages.indexOf('router:result'))
        expect(res.trace.find(e => e.message === 'router:result')?.details).toMatchObject({
          note: 'client_model_required',
          final: [{ model: b }, { model: a }],
        })
      }
    })

    it('keeps the declared order when every connection has its breaker open (all are still tried)', async () => {
      setup([upstream(a, 'claude-sonnet-5-5'), upstream(b, 'claude-sonnet-5-5')])
      const store = new InMemoryResilienceStore()
      openBreaker(store, a)
      openBreaker(store, b)
      const res = await routeRequest(req('claude-sonnet-5-5'), twoRequired(), undefined, undefined, undefined, undefined, undefined, store)
      expect(res.models.map(m => m.model)).toEqual([a, b])
      expect(res.trace.find(e => e.message === 'router:demotes')?.details).toEqual({ demoted: { [a]: ['resilience'], [b]: ['resilience'] } })
    })

    it('emits no router:demotes when both connections are healthy', async () => {
      setup([upstream(a, 'claude-sonnet-5-5'), upstream(b, 'claude-sonnet-5-5')])
      const res = await routeRequest(req('claude-sonnet-5-5'), twoRequired(), undefined, undefined, undefined, undefined, undefined, new InMemoryResilienceStore())
      expect(res.models.map(m => m.model)).toEqual([a, b])
      expect(res.trace.find(e => e.message === 'router:demotes')).toBeUndefined()
    })

    it('a tool loop does not keep a remembered connection whose breaker is open: released as not_eligible, the healthy one answers', async () => {
      setup([upstream(a, 'claude-sonnet-5-5'), upstream(b, 'claude-sonnet-5-5')])
      const store = new InMemoryResilienceStore()
      const first = { model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: 'search the web' }] } as any
      const round = {
        model: 'claude-sonnet-5-5',
        messages: [
          ...first.messages,
          { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'search', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 't1', content: 'result' },
        ],
      } as any
      await rememberToolLoopModel('r-loop-breaker', undefined, first, a)
      // Healthy: the remembered connection is kept.
      const kept = await routeRequest(round, twoRequired({ id: 'r-loop-breaker', keepModelInToolLoop: true }), undefined, undefined, undefined, undefined, undefined, store)
      expect(kept.models.map(m => m.model)).toEqual([a, b])
      expect(kept.pinnedModel).toBe(a)
      // Breaker open: released, the required order puts it last.
      openBreaker(store, a)
      const emitted: any[] = []
      const res = await routeRequest(round, twoRequired({ id: 'r-loop-breaker', keepModelInToolLoop: true }), undefined, e => { emitted.push(e) }, undefined, undefined, undefined, store)
      expect(res.models.map(m => m.model)).toEqual([b, a])
      expect(res.pinnedModel).toBeUndefined()
      expect(emitted.find(e => e.message === 'router:tool-loop')?.details).toMatchObject({ note: 'released', reason: 'not_eligible', model: a })
    })

    it('a tool loop without required also releases a remembered model whose breaker is open (scoring sends it last)', async () => {
      setup([model('openai/a'), model('openai/b'), model('openai/c')])
      const store = new InMemoryResilienceStore()
      const first = { model: 'x', messages: [{ role: 'user', content: 'look it up' }] } as any
      const round = { model: 'x', messages: [...first.messages, { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 's', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 't1', content: 'r' }] } as any
      await rememberToolLoopModel('r-loop-breaker-2', undefined, first, 'openai/a')
      openBreaker(store, 'openai/a')
      const emitted: any[] = []
      const res = await routeRequest(round, router({ id: 'r-loop-breaker-2', keepModelInToolLoop: true }), undefined, e => { emitted.push(e) }, undefined, undefined, undefined, store)
      expect(res.pinnedModel).toBeUndefined()
      expect(res.models.at(-1)?.model).toBe('openai/a')
      expect(emitted.find(e => e.message === 'router:demotes')?.details).toEqual({ demoted: { 'openai/a': ['resilience'] } })
    })
  })

  it('traces the requested name and the resolved model (AC3)', async () => {
    setup([upstream(sonnet, 'claude-sonnet-5-5'), upstream('anthropic-oauth/claude-haiku-5-5', 'claude-haiku-5-5')])
    const res = await routeRequest(req('claude-sonnet-5-5'), claudeRouter({ required: true }))
    expect(res.trace?.find(e => e.message === 'router:intake')?.details).toMatchObject({
      model: 'claude-sonnet-5-5',
      resolvedModels: [sonnet],
    })
  })

  it('does not trace resolved models for the virtual model', async () => {
    setup([upstream(sonnet, 'claude-sonnet-5-5')])
    const res = await routeRequest(req('routerly/ada'), claudeRouter({ required: true }))
    expect(res.trace?.find(e => e.message === 'router:intake')?.details).not.toHaveProperty('resolvedModels')
  })

  it('an exact connection id wins over an upstream name that matches another model', () => {
    const candidates = [
      { model: upstream('anthropic-oauth/claude-sonnet-5-5', 'claude-sonnet-5-5') },
      { model: upstream('conn-x/anthropic-oauth/claude-sonnet-5-5', 'anthropic-oauth/claude-sonnet-5-5') },
    ]
    expect(matchClientModel('anthropic-oauth/claude-sonnet-5-5', candidates).map(c => c.model.id))
      .toEqual(['anthropic-oauth/claude-sonnet-5-5'])
    expect(matchClientModel('claude-opus-5-5', candidates)).toEqual([])
    expect(matchClientModel(undefined, candidates)).toEqual([])
  })
})
