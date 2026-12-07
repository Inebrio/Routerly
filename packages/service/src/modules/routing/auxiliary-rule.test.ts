/**
 * Accessory requests, the router's rule (ROUT-1221): served without a model that decides. The fixtures keep the shape of the
 * classifier request of ROUT-1110 (no tools, the system prompt of the classifier); models are made up.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelConfig, PrivacyMetadata, RouterConfig, TraceEntry } from '@routerly/shared'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({ isAllowed: vi.fn(), getViolatedLimits: vi.fn() }))
vi.mock('../reverse-proxy/execute.js', () => ({ llmChat: vi.fn(), BudgetExceededError: class extends Error {} }))
vi.mock('./intent/classifier.js', () => ({ classifyIntent: vi.fn() }))

import { routeRequest } from './router.js'
import { auxiliaryRuleOf } from './auxiliary-request.js'
import { readConfig } from '../config/loader.js'
import { getViolatedLimits, isAllowed } from '../budget/budget.js'
import { llmChat } from '../reverse-proxy/execute.js'
import { classifyIntent } from './intent/classifier.js'
import { InMemoryResilienceStore } from '../resilience/store.js'
import { openTrace, resetTraceStore, setTraceAuxiliary } from '../trace/store.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'

afterEach(() => { vi.clearAllMocks(); resetTraceStore() })

const CLIENT = 'claude-sonnet-5-5'
const price = (n: number) => ({ inputPerMillion: n, outputPerMillion: n })
const model = (id: string, cost = 1, extra: Partial<ModelConfig> = {}): ModelConfig => ({
  id, name: id, provider: 'openai', endpoint: 'https://example.test/v1', cost: price(cost), contextWindow: 200_000,
  upstreamModelId: id.split('/').pop()!, ...extra,
})

const fresh = new Date().toISOString().slice(0, 10)
const zero: PrivacyMetadata = { retention: { value: 'zero', source: 'verified', verifiedAt: fresh } }

function world(models: ModelConfig[], privacy: Record<string, PrivacyMetadata> = {}): void {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  const conns = connections.map(c => (privacy[c.id.replace('conn-', '')] ? { ...c, privacy: privacy[c.id.replace('conn-', '')] } : c))
  vi.mocked(readConfig).mockImplementation((async (key: string) => {
    if (key === 'connections') return conns
    if (key === 'instances') return instances
    return []
  }) as never)
  vi.mocked(isAllowed).mockResolvedValue(true)
  vi.mocked(getViolatedLimits).mockResolvedValue([])
}

const TARGETS = [`anthropic/${CLIENT}`, 'openai/t2', 'openai/t3']
const ALL = [model(`anthropic/${CLIENT}`, 5), model('openai/t2', 2), model('openai/t3', 3), model('ded/one', 4), model('ded/two', 4), model('ded/embed', 1, { capabilities: { embedding: true } as never })]

const router = (extra: Partial<RouterConfig> = {}, ids = TARGETS): RouterConfig => ({
  id: 'r1', name: 'R', tokens: [], members: [], models: ids.map(modelId => ({ modelId })),
  policies: [{ type: 'cheapest', enabled: true, config: {} }],
  auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['ded/one', 'ded/two'] },
  ...extra,
}) as RouterConfig

const classifier = (name = CLIENT) => ({ model: name, messages: [{ role: 'system', content: 'You are a security monitor for autonomous AI coding agents.' }, { role: 'user', content: 'rm -rf build' }] }) as never
const route = (r: RouterConfig, req = classifier(), store?: InMemoryResilienceStore, kind: 'classifier' | null = 'classifier') =>
  routeRequest(req, r, undefined, undefined, undefined, undefined, undefined, store, undefined, undefined, kind ?? undefined)
const ids = (res: { models: { model: string }[] }) => res.models.map(m => m.model)
const entry = (res: { trace: TraceEntry[] }, message: string) => res.trace.find(t => t.message === message)
const noRoutingCall = () => { expect(llmChat).not.toHaveBeenCalled(); expect(classifyIntent).not.toHaveBeenCalled() }

/** Policies that would call a model, switched on with the rule: none of them may run. */
const askingPolicies = [
  { type: 'llm', enabled: true, config: { model: 'ded/one' } },
  { type: 'semantic-intent', enabled: true, config: { embedding_model: 'ded/embed' } },
  { type: 'decision', enabled: true, config: { model: 'ded/one' } },
  { type: 'cheapest', enabled: true, config: {} },
] as never

describe('auxiliaryRuleOf', () => {
  const on = { enabled: true, serveWith: 'client-model' as const }
  it('applies to an accessory request of a router with the rule on, nothing else', () => {
    expect(auxiliaryRuleOf({ auxiliaryRequests: on }, 'title')).toEqual(on)
    expect(auxiliaryRuleOf({ kind: 'router', auxiliaryRequests: on }, 'other')).toEqual(on)
    expect(auxiliaryRuleOf({ auxiliaryRequests: on }, undefined)).toBeUndefined()
    expect(auxiliaryRuleOf({ auxiliaryRequests: { enabled: false, serveWith: 'client-model' } }, 'title')).toBeUndefined()
    expect(auxiliaryRuleOf({}, 'title')).toBeUndefined()
    expect(auxiliaryRuleOf({ kind: 'passthrough', auxiliaryRequests: on }, 'title')).toBeUndefined()
    expect(auxiliaryRuleOf({ kind: 'orchestrator', auxiliaryRequests: on }, 'title')).toBeUndefined()
  })
})

describe('AC1: a dedicated model or the requested one serves, no model decides', () => {
  it('models: the first dedicated model serves (it is not a target), the second is the reserve, then the requested model and the targets', async () => {
    world(ALL)
    const res = await route(router({ policies: askingPolicies }))
    expect(ids(res)).toEqual(['ded/one', 'ded/two', `anthropic/${CLIENT}`, 'openai/t2', 'openai/t3'])
    expect(res.models.map(m => m.weight)).toEqual([1, 0.5, 0.5, 0.5, 0.5])
    noRoutingCall()
    expect(entry(res, 'router:policies')).toBeUndefined()
    expect(entry(res, 'router:call-config')).toBeUndefined()
    expect(res.callDecision).toBeUndefined()
    expect(entry(res, 'router:auxiliary')?.details).toEqual({ kind: 'classifier', mode: 'models', preferred: ['ded/one', 'ded/two', `anthropic/${CLIENT}`], served: 'ded/one' })
    expect(entry(res, 'router:result')?.details).toMatchObject({ note: 'auxiliary_request', auxiliary: 'classifier', mode: 'models', served: 'dedicated' })
  })

  it('client-model: the match of the name, without the connection, serves; the other targets are reserves', async () => {
    world(ALL)
    const res = await route(router({ auxiliaryRequests: { enabled: true, serveWith: 'client-model' }, policies: askingPolicies }))
    expect(ids(res)).toEqual([`anthropic/${CLIENT}`, 'openai/t2', 'openai/t3'])
    noRoutingCall()
    expect(entry(res, 'router:result')?.details).toMatchObject({ note: 'auxiliary_request', mode: 'client-model', served: 'client' })
    // A name with the connection resolves the same way.
    const exact = await route(router({ auxiliaryRequests: { enabled: true, serveWith: 'client-model' } }), classifier(`anthropic/${CLIENT}`))
    expect(ids(exact)[0]).toBe(`anthropic/${CLIENT}`)
  })

  it('the model named on several connections: all the matches come first, in the router order', async () => {
    world([...ALL, model(`bedrock/${CLIENT}`, 6)])
    const res = await route(router({ auxiliaryRequests: { enabled: true, serveWith: 'client-model' } }, [...TARGETS, `bedrock/${CLIENT}`]))
    expect(ids(res).slice(0, 2)).toEqual([`anthropic/${CLIENT}`, `bedrock/${CLIENT}`])
  })

  it('the trace of the live request carries the same entries (emit)', async () => {
    world(ALL)
    const seen: string[] = []
    await routeRequest(classifier(), router(), undefined, e => seen.push(e.message), undefined, undefined, undefined, undefined, undefined, undefined, 'title')
    expect(seen).toContain('router:auxiliary')
    expect(seen).toContain('router:result')
  })

  it('the kind marked on the request trace is enough (no override)', async () => {
    world(ALL)
    openTrace('t-1')
    setTraceAuxiliary('t-1', 'title')
    const res = await routeRequest(classifier(), router(), undefined, undefined, undefined, 't-1')
    expect(ids(res)[0]).toBe('ded/one')
    expect(entry(res, 'router:result')?.details).toMatchObject({ auxiliary: 'title' })
  })
})

describe('AC2: nothing preferred is valid, only the local policies order the targets', () => {
  it('the requested model is not on the router: no match, the local policy orders, no model is asked', async () => {
    world(ALL)
    const res = await route(router({ auxiliaryRequests: { enabled: true, serveWith: 'client-model' }, policies: askingPolicies }), classifier('claude-opus-9'))
    expect(ids(res)).toEqual(['openai/t2', 'openai/t3', `anthropic/${CLIENT}`]) // cheapest first
    noRoutingCall()
    expect(entry(res, 'router:auxiliary')?.details).toEqual({ kind: 'classifier', mode: 'client-model', preferred: [], reason: 'no_match' })
    expect(entry(res, 'router:result')?.details).toMatchObject({ note: 'auxiliary_request', served: 'router' })
    const policies = (entry(res, 'router:policies')?.details as { policies: { type: string; weight: number }[] }).policies
    expect(policies).toEqual([{ type: 'cheapest', weight: 1, config: {} }])
  })

  it('the positional weights are those of the filtered list; with no local policy the declared order stands', async () => {
    world(ALL)
    const two = await route(router({ auxiliaryRequests: { enabled: true, serveWith: 'client-model' }, policies: [{ type: 'llm', enabled: true, config: {} }, { type: 'cheapest', enabled: true, config: {} }, { type: 'context', enabled: true, config: {} }] as never }), classifier('claude-opus-9'))
    expect((entry(two, 'router:policies')?.details as { policies: { type: string; weight: number }[] }).policies.map(p => [p.type, p.weight])).toEqual([['cheapest', 2], ['context', 1]])
    const none = await route(router({ auxiliaryRequests: { enabled: true, serveWith: 'client-model' }, policies: [{ type: 'llm', enabled: true, config: {} }] as never }), classifier('claude-opus-9'))
    expect(ids(none)).toEqual(TARGETS)
    noRoutingCall()
  })

  it('a ranking with a decision model is ranked by the default algorithm, no model asked', async () => {
    world(ALL)
    const res = await route(router({ auxiliaryRequests: { enabled: true, serveWith: 'client-model' }, rankingAlgorithm: 'decision-model', rankingDecision: { model: 'ded/one' } } as never), classifier('claude-opus-9'))
    expect(entry(res, 'router:recap')?.details).toMatchObject({ rankingAlgorithm: 'default' })
    noRoutingCall()
  })

  it('a single valid target takes the bypass and says the rule', async () => {
    world(ALL)
    const res = await route(router({ auxiliaryRequests: { enabled: true, serveWith: 'client-model' } }, ['openai/t2']), classifier('claude-opus-9'))
    expect(ids(res)).toEqual(['openai/t2'])
    expect(entry(res, 'router:result')?.details).toMatchObject({ note: 'auxiliary_request', served: 'router' })
  })
})

describe('AC3: reserves, skipped models, never an AI routing', () => {
  it('a dedicated model at its limit is skipped, with the reason', async () => {
    world(ALL)
    vi.mocked(isAllowed).mockImplementation((async (m: { id: string }) => m.id !== 'ded/one') as never)
    vi.mocked(getViolatedLimits).mockResolvedValue([{ metric: 'requests', window: 'minute', value: 1, current: 1, remaining: 0 }] as never)
    const res = await route(router({ policies: askingPolicies }))
    expect(ids(res)[0]).toBe('ded/two')
    expect(ids(res)).not.toContain('ded/one')
    expect(entry(res, 'router:auxiliary')?.details).toMatchObject({ served: 'ded/two', notValid: [{ model: 'ded/one', reason: 'limit' }] })
    noRoutingCall()
  })

  it('a dedicated model that privacy leaves out is skipped; the destination is checked like a target', async () => {
    world(ALL, { 'ded/two': zero, [`anthropic/${CLIENT}`]: zero })
    const res = await route(router({ privacyRequirements: { zeroRetention: true } }))
    expect(ids(res)[0]).toBe('ded/two')
    expect(entry(res, 'router:auxiliary')?.details).toMatchObject({ served: 'ded/two', notValid: [{ model: 'ded/one', reason: 'privacy' }] })
  })

  it('a dedicated model with an open circuit is not served first: it is the last reserve', async () => {
    world(ALL)
    const store = new InMemoryResilienceStore()
    for (let i = 0; i < 5; i++) store.record({ level: 'connection', id: 'conn-ded/one' }, { category: 'server' })
    const res = await route(router(), classifier(), store)
    expect(ids(res)).toEqual(['ded/two', `anthropic/${CLIENT}`, 'openai/t2', 'openai/t3', 'ded/one'])
    expect(entry(res, 'router:auxiliary')?.details).toMatchObject({ served: 'ded/two', notValid: [{ model: 'ded/one', reason: 'resilience' }] })
  })

  it('every preferred model has an open circuit: the targets are ordered by the local policies, none is asked', async () => {
    world(ALL)
    const store = new InMemoryResilienceStore()
    for (const c of ['ded/one', 'ded/two', `anthropic/${CLIENT}`]) for (let i = 0; i < 5; i++) store.record({ level: 'connection', id: `conn-${c}` }, { category: 'server' })
    const res = await route(router({ policies: askingPolicies }), classifier(), store)
    // the requested model is a target with an open circuit: last; the models that joined the pool for the request leave it
    expect(ids(res)).toEqual(['openai/t2', 'openai/t3', `anthropic/${CLIENT}`])
    expect(entry(res, 'router:auxiliary')?.details).toMatchObject({ reason: 'not_valid' })
    expect((entry(res, 'router:auxiliary')?.details as { notValid: unknown[] }).notValid).toHaveLength(3)
    expect(entry(res, 'router:result')?.details).toMatchObject({ served: 'router' })
    noRoutingCall()
  })

  it('every dedicated model is out: the model of the client, then the targets', async () => {
    world(ALL)
    vi.mocked(isAllowed).mockImplementation((async (m: { id: string }) => !m.id.startsWith('ded/')) as never)
    vi.mocked(getViolatedLimits).mockResolvedValue([{ metric: 'requests', window: 'minute', value: 1, current: 1, remaining: 0 }] as never)
    const res = await route(router({ policies: askingPolicies }))
    expect(ids(res)).toEqual([`anthropic/${CLIENT}`, 'openai/t2', 'openai/t3'])
    expect(entry(res, 'router:result')?.details).toMatchObject({ served: 'client' })
    noRoutingCall()
  })

  it('a dedicated model that is deleted, off or not a chat model is left out with its reason, no error', async () => {
    world(ALL)
    const res = await route(router({ auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['ded/gone', 'ded/embed', 'ded/two'] } }))
    expect(ids(res)[0]).toBe('ded/two')
    expect(entry(res, 'router:auxiliary')?.details).toMatchObject({ notValid: [{ model: 'ded/gone', reason: 'unavailable' }, { model: 'ded/embed', reason: 'not_chat' }] })
  })

  it('an empty list of dedicated models does not switch the rule off: the model of the client serves', async () => {
    world(ALL)
    const res = await route(router({ auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: [] }, policies: askingPolicies }))
    expect(ids(res)).toEqual([`anthropic/${CLIENT}`, 'openai/t2', 'openai/t3'])
    noRoutingCall()
  })

  it('a dedicated model that costs more than the requested one is left out when costlier models are inhibited', async () => {
    world(ALL)
    const res = await route(router({ inhibitCostlierModels: true }), classifier('t2'))
    expect(ids(res)).not.toContain('ded/one')
    expect(entry(res, 'router:auxiliary')?.details).toMatchObject({ notValid: [{ model: 'ded/one', reason: 'costlier' }, { model: 'ded/two', reason: 'costlier' }] })
  })

  it('a preferred model that is also a target is not repeated', async () => {
    world(ALL)
    const res = await route(router({ auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['openai/t3', 'ded/one'] } }))
    expect(ids(res)).toEqual(['openai/t3', 'ded/one', `anthropic/${CLIENT}`, 'openai/t2'])
  })

  it('all the pool is out: the refusals are those of every request', async () => {
    world(ALL)
    vi.mocked(isAllowed).mockResolvedValue(false)
    vi.mocked(getViolatedLimits).mockResolvedValue([{ metric: 'requests', window: 'minute', value: 1, current: 1, remaining: 0 }] as never)
    await expect(route(router())).rejects.toThrow(/^all_models_limits_exceeded/)
    world(ALL)
    await expect(route(router({ privacyRequirements: { zeroRetention: true } }))).rejects.toThrow(/^no_privacy_eligible_models/)
  })
})

describe('AC4: rule off or absent, work requests: as today', () => {
  const base = async (r: RouterConfig, kind: 'classifier' | null = null) => {
    world(ALL)
    const res = await route(r, classifier(), undefined, kind)
    return { models: res.models, trace: res.trace.map(t => t.message) }
  }
  it('off, absent and a request of work give the same result as a router without the field', async () => {
    const { auxiliaryRequests: _a, ...without } = router()
    const reference = await base(without as RouterConfig, 'classifier')
    expect(await base(router({ auxiliaryRequests: { enabled: false, serveWith: 'models', modelIds: ['ded/one'] } }), 'classifier')).toEqual(reference)
    expect(await base(router(), null)).toEqual(await base(without as RouterConfig, null))
    expect(reference.trace).not.toContain('router:auxiliary')
  })
  it('a passthrough or orchestrator router never offers the rule', async () => {
    world(ALL)
    const res = await route(router({ kind: 'router' }), classifier(), undefined, null)
    expect(entry(res, 'router:auxiliary')).toBeUndefined()
  })
})

describe('AC5: model-preference required does not refuse an accessory request', () => {
  const required = [{ type: 'model-preference', enabled: true, config: { required: true } }] as never
  it('a model the router does not have: no model_not_available, the rule serves', async () => {
    world(ALL)
    const res = await route(router({ policies: required }), classifier('claude-opus-9'))
    expect(ids(res)[0]).toBe('ded/one')
    // The same request as work is still refused.
    await expect(route(router({ policies: required }), classifier('claude-opus-9'), undefined, null)).rejects.toThrow(/^model_not_available/)
  })
  it('no dedicated model and no match: the targets, no 404', async () => {
    world(ALL)
    const res = await route(router({ policies: required, auxiliaryRequests: { enabled: true, serveWith: 'client-model' } }), classifier('claude-opus-9'))
    expect(ids(res).sort()).toEqual([...TARGETS].sort())
  })
})
