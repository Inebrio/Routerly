import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({ isAllowed: vi.fn(), getViolatedLimits: vi.fn() }))
vi.mock('./policies/cheapest.js', () => ({ cheapestPolicy: vi.fn() }))
vi.mock('./policies/context.js', () => ({ contextPolicy: vi.fn() }))
vi.mock('./policies/health.js', () => ({ healthPolicy: vi.fn() }))
vi.mock('./policies/performance.js', () => ({ performancePolicy: vi.fn() }))
vi.mock('./policies/llm.js', () => ({ llmPolicy: vi.fn() }))
vi.mock('./policies/capability.js', () => ({ capabilityPolicy: vi.fn() }))
vi.mock('./policies/rate-limit.js', () => ({ rateLimitPolicy: vi.fn() }))
vi.mock('./policies/fairness.js', () => ({ fairnessPolicy: vi.fn() }))
vi.mock('./policies/budget-remaining.js', () => ({ budgetRemainingPolicy: vi.fn() }))
vi.mock('./policies/semantic-intent.js', () => ({ semanticIntentPolicy: vi.fn() }))
vi.mock('./policies/quota-reserve.js', () => ({ quotaReservePolicy: vi.fn() }))
vi.mock('./policies/quota-throttle.js', () => ({ quotaThrottlePolicy: vi.fn() }))

import { routeRequest } from './router.js'
import { openTrace, resetTraceStore, setTraceAuxiliary } from '../trace/store.js'
import { RANKING_MAP } from './ranking/index.js'
import { readConfig } from '../config/loader.js'
import { isAllowed, getViolatedLimits } from '../budget/budget.js'
import { cheapestPolicy } from './policies/cheapest.js'
import { contextPolicy } from './policies/context.js'
import { capabilityPolicy } from './policies/capability.js'
import { llmPolicy } from './policies/llm.js'
import { fairnessPolicy } from './policies/fairness.js'
import { healthPolicy } from './policies/health.js'
import { rateLimitPolicy } from './policies/rate-limit.js'
import { quotaReservePolicy } from './policies/quota-reserve.js'
import { quotaThrottlePolicy } from './policies/quota-throttle.js'
import { RoutingExhaustedError } from './exhausted.js'
import { InMemoryResilienceStore } from '../resilience/store.js'
import { ProviderLimitPausedError } from '../resilience/provider-pause.js'
import { runCandidateLoop } from '../reverse-proxy/candidate-loop.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import { PASSTHROUGH_MODEL_ID, type ModelConfig, type RouterConfig } from '@routerly/shared'

const mockReadConfig = vi.mocked(readConfig)

/** listEffectiveModels() reads instances+connections, not 'models' directly (task A3). */
function mockModels(models: ModelConfig[]): void {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  mockReadConfig.mockImplementation(async (key: string) => {
    if (key === 'connections') return connections as never
    if (key === 'instances') return instances as never
    return [] as never
  })
}
const mockIsAllowed = vi.mocked(isAllowed)
const mockGetViolatedLimits = vi.mocked(getViolatedLimits)
const mockCheapestPolicy = vi.mocked(cheapestPolicy)
const mockCapabilityPolicy = vi.mocked(capabilityPolicy)
const mockLlmPolicy = vi.mocked(llmPolicy)
const mockFairnessPolicy = vi.mocked(fairnessPolicy)
const mockHealthPolicy = vi.mocked(healthPolicy)

afterEach(() => { vi.clearAllMocks() })

function makeModel(id: string, provider: ModelConfig['provider'] = 'openai'): ModelConfig {
  return {
    id, name: id, provider, endpoint: `https://api.${provider}.com/v1`,
    cost: { inputPerMillion: 1, outputPerMillion: 3 },
  }
}

function makeRouter(modelIds: string[], policies: any[] = []): RouterConfig {
  return {
    id: 'proj-1', name: 'Test', tokens: [], members: [],
    models: modelIds.map(id => ({ modelId: id })),
    policies,
  }
}

const request: any = { model: 'auto', messages: [{ role: 'user', content: 'Hi' }] }

describe('routeRequest', () => {
  it('throws when router has no models', async () => {
    mockModels([makeModel('gpt-4')])
    await expect(routeRequest(request, makeRouter([]))).rejects.toThrow('no_models_available')
  })

  it('throws when referenced models not found in registry', async () => {
    mockModels([]) // no models in registry
    await expect(routeRequest(request, makeRouter(['nonexistent']))).rejects.toThrow('no_models_available')
  })

  it('throws when all models exceed budget limits', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(false)
    mockGetViolatedLimits.mockResolvedValue([])
    await expect(routeRequest(request, makeRouter(['m1', 'm2']))).rejects.toThrow('all_models_limits_exceeded')
  })

  it('bypasses policies when only one valid model exists', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed
      .mockResolvedValueOnce(false) // m1 excluded by limits
      .mockResolvedValueOnce(true)  // m2 valid
    mockGetViolatedLimits.mockResolvedValue([])

    const result = await routeRequest(request, makeRouter(['m1', 'm2']))
    expect(result.models).toHaveLength(1)
    expect(result.models[0]!.model).toBe('m2')
    expect(result.models[0]!.weight).toBe(1)
  })

  it('runs cheapest policy and returns scored candidates', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [
        { model: 'm1', point: 0.9 },
        { model: 'm2', point: 0.3 },
      ],
    })

    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
    const result = await routeRequest(request, router)
    expect(result.models).toHaveLength(2)
    expect(result.models[0]!.model).toBe('m1')
    expect(result.models[0]!.weight).toBeGreaterThan(result.models[1]!.weight)
  })

  it('excludes models hard-blocked by capability policy', async () => {
    mockModels([makeModel('no-vision'), makeModel('has-vision')])
    mockIsAllowed.mockResolvedValue(true)
    mockCapabilityPolicy.mockResolvedValue({
      routing: [{ model: 'has-vision', point: 1.0 }],
      excludes: ['no-vision'],
    })

    const router = makeRouter(['no-vision', 'has-vision'], [
      { type: 'capability', enabled: true },
    ])
    const result = await routeRequest(request, router)
    expect(result.models.map(m => m.model)).not.toContain('no-vision')
    expect(result.models.map(m => m.model)).toContain('has-vision')
  })

  it('throws when all candidates are excluded by policies', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCapabilityPolicy.mockResolvedValue({
      routing: [],
      excludes: ['m1', 'm2'],
    })

    const router = makeRouter(['m1', 'm2'], [{ type: 'capability', enabled: true }])
    await expect(routeRequest(request, router)).rejects.toThrow('all_models_excluded_by_policies')
  })

  describe('every candidate excluded: what the answer needs (ROUT-1001)', () => {
    const mockContextPolicy = vi.mocked(contextPolicy)
    const mockRateLimitPolicy = vi.mocked(rateLimitPolicy)
    const routerOf = (policies: string[]) => makeRouter(['m1', 'm2', 'm3'], policies.map(type => ({ type, enabled: true })))
    const cooled = () => {
      const store = new InMemoryResilienceStore()
      store.record({ level: 'connection', id: 'conn-m1' }, { category: 'quota', retryAfterMs: 600_000 })
      return store
    }
    const run = (router: RouterConfig, store?: InMemoryResilienceStore) =>
      routeRequest(request, router, undefined, undefined, undefined, undefined, undefined, store).catch(e => e)

    it('carries the cooldown of the pre-filter and the excluding policies, nothing recoverable', async () => {
      mockModels([makeModel('m1'), makeModel('m2'), makeModel('m3')])
      mockIsAllowed.mockResolvedValue(true)
      mockContextPolicy.mockResolvedValue({ routing: [], excludes: ['m2', 'm3'] })
      const err = await run(routerOf(['context']), cooled())
      expect(err).toBeInstanceOf(RoutingExhaustedError)
      expect(err.message).toBe('all_models_excluded_by_policies')
      expect(err.resilienceExcluded).toEqual([expect.objectContaining({ modelId: 'm1', reason: 'cooldown' })])
      expect(err.excludedBy).toEqual({ m2: ['context'], m3: ['context'] })
      expect(err.recoverAt).toEqual([])
    })

    it('a model excluded only by rate-limit gives its recovery time', async () => {
      const until = Date.now() + 30_000
      mockModels([makeModel('m2'), makeModel('m3')])
      mockIsAllowed.mockResolvedValue(true)
      mockContextPolicy.mockResolvedValue({ routing: [], excludes: ['m3'] })
      mockRateLimitPolicy.mockResolvedValue({ routing: [], excludes: ['m2'], excludedUntil: { m2: until } })
      const err = await run(makeRouter(['m2', 'm3'], [{ type: 'context', enabled: true }, { type: 'rate-limit', enabled: true }]))
      expect(err).toBeInstanceOf(RoutingExhaustedError)
      expect(err.recoverAt).toEqual([until])
    })

    it('a model excluded by rate-limit and by context does not recover with time', async () => {
      mockModels([makeModel('m2'), makeModel('m3')])
      mockIsAllowed.mockResolvedValue(true)
      mockContextPolicy.mockResolvedValue({ routing: [], excludes: ['m2', 'm3'] })
      mockRateLimitPolicy.mockResolvedValue({ routing: [], excludes: ['m2'], excludedUntil: { m2: Date.now() + 30_000 } })
      const err = await run(makeRouter(['m2', 'm3'], [{ type: 'context', enabled: true }, { type: 'rate-limit', enabled: true }]))
      expect(err.recoverAt).toEqual([])
      expect(err.excludedBy).toEqual({ m2: ['context', 'rate-limit'], m3: ['context'] })
    })
  })

  it('skips disabled policies', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)

    const router = makeRouter(['m1', 'm2'], [
      { type: 'cheapest', enabled: false },
    ])
    const result = await routeRequest(request, router)
    // No active policy → random selection among both models
    expect(result.models).toHaveLength(2)
  })

  it('skips unknown policy types gracefully', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)

    const router = makeRouter(['m1', 'm2'], [
      { type: 'unknown-policy-xyz', enabled: true },
    ])
    const result = await routeRequest(request, router)
    expect(result.models).toHaveLength(2)
  })

  it('calls emit with trace entries when provided', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.8 }, { model: 'm2', point: 0.4 }],
    })

    const emit = vi.fn()
    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
    await routeRequest(request, router, undefined, emit)
    expect(emit).toHaveBeenCalled()
    const messages = emit.mock.calls.map((c: any) => c[0].message)
    expect(messages).toContain('router:intake')
    expect(messages).toContain('router:result')
  })

  it('logs warning when router references missing model IDs', async () => {
    mockModels([makeModel('m1')]) // m2 missing
    mockIsAllowed.mockResolvedValue(true)

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const router = makeRouter(['m1', 'missing-m2'])
    await routeRequest(request, router, log)
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ missingModelIds: ['missing-m2'] }),
      expect.any(String),
    )
  })

  it('skips decision models as chat candidates and logs it', async () => {
    mockModels([makeModel('m1'), makeModel('ts', 'typesafe')])
    mockIsAllowed.mockResolvedValue(true)
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const result = await routeRequest(request, makeRouter(['m1', 'ts']), log)
    expect(result.models.map(m => m.model)).toEqual(['m1'])
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ decisionModelIds: ['ts'] }), expect.any(String))
  })

  it('throws no_models_available when the router holds only a decision model', async () => {
    mockModels([makeModel('ts', 'typesafe')])
    await expect(routeRequest(request, makeRouter(['ts']))).rejects.toThrow('no_models_available')
  })

  it('skips embedding models as chat candidates (ROUT-834)', async () => {
    mockModels([makeModel('m1'), { ...makeModel('emb'), capabilities: { embedding: true } }])
    mockIsAllowed.mockResolvedValue(true)
    for (let i = 0; i < 20; i++) {
      const result = await routeRequest(request, makeRouter(['emb', 'm1']))
      expect(result.models.map(m => m.model)).toEqual(['m1'])
    }
  })

  it('an embedding id without flag is not a chat candidate; with embedding:false it is (ROUT-1106)', async () => {
    mockModels([makeModel('m1'), makeModel('text-embedding-3-small'), { ...makeModel('text-embedding-3-large'), capabilities: { embedding: false } }])
    mockIsAllowed.mockResolvedValue(true)
    const result = await routeRequest(request, makeRouter(['text-embedding-3-small', 'text-embedding-3-large', 'm1']))
    expect(result.models.map(m => m.model).sort()).toEqual(['m1', 'text-embedding-3-large'])
  })

  it('gives a clear error when the router holds only embedding models (ROUT-834)', async () => {
    mockModels([{ ...makeModel('emb'), capabilities: { embedding: true } }])
    await expect(routeRequest(request, makeRouter(['emb']))).rejects.toThrow(/no_models_available: router has only embedding models \(emb\)/)
  })

  it('handles policy that throws (graceful degradation)', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockLlmPolicy.mockRejectedValue(new Error('routingModelId required'))
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.7 }, { model: 'm2', point: 0.3 }],
    })

    const router = makeRouter(['m1', 'm2'], [
      { type: 'llm', enabled: true, config: {} },
      { type: 'cheapest', enabled: true },
    ])
    // Should not throw — failed policies are logged and skipped
    const result = await routeRequest(request, router)
    expect(result.models).toHaveLength(2)
  })

  it('assigns positional weights to policies (first policy has highest weight)', async () => {
    mockModels([makeModel('cheap'), makeModel('expensive')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'cheap', point: 1.0 }, { model: 'expensive', point: 0.0 }],
    })
    mockFairnessPolicy.mockResolvedValue({
      routing: [{ model: 'cheap', point: 0.5 }, { model: 'expensive', point: 0.5 }],
    })

    const router = makeRouter(['cheap', 'expensive'], [
      { type: 'cheapest', enabled: true },   // weight 2 (first of 2)
      { type: 'fairness', enabled: true },   // weight 1 (second of 2, all equal → abstain)
    ])

    const result = await routeRequest(request, router)
    expect(result.models[0]!.model).toBe('cheap')
  })

  it('includes trace entries for each successful policy', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.8 }, { model: 'm2', point: 0.4 }],
    })

    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
    const result = await routeRequest(request, router)
    expect(result.trace).toBeDefined()
    expect(result.trace.length).toBeGreaterThan(0)
  })

  it('redacts sensitive keys in policy config (apiKey, secret, token, password)', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.8 }, { model: 'm2', point: 0.4 }],
    })

    const router = makeRouter(['m1', 'm2'], [
      {
        type: 'cheapest', enabled: true,
        config: {
          apiKey: 'super-secret',
          nested: { password: 'hidden', value: 42 },
          plain: 'visible',
          fallbackModelIds: [],
          list: [{ token: 'x', ok: 1 }],
        },
      },
    ])
    const emit = vi.fn()
    await routeRequest(request, router, undefined, emit)
    const policiesEntry = emit.mock.calls.find((c: any) => c[0].message === 'router:policies')
    expect(policiesEntry).toBeDefined()
    const config = policiesEntry![0].details.policies[0].config
    expect(config.apiKey).toBe('***')
    expect(config.nested.password).toBe('***')
    expect(config.plain).toBe('visible')
    expect(config.fallbackModelIds).toEqual([])
    expect(config.list).toEqual([{ token: '***', ok: 1 }])
  })

  it('logs routing result when log is provided (covers log?.info path)', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.8 }, { model: 'm2', point: 0.2 }],
    })

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
    await routeRequest(request, router, log)
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ final: expect.any(Array) }),
      'routing: result',
    )
  })

  it('uses argmax uniform-random pick when all policies abstain (no active policy)', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)

    // argmaxSelector's allAbstained branch: idx = floor(rng() * n). rng=0.9, n=2 -> idx=1 -> m2 picked first.
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.9)
    const router = makeRouter(['m1', 'm2'], [])
    const result = await routeRequest(request, router)

    expect(result.models).toHaveLength(2)
    expect(result.models[0]!.model).toBe('m2')

    spy.mockRestore()
  })

  it('logs excluded models when some are blocked by policy and log is provided', async () => {
    mockModels([makeModel('no-vision'), makeModel('has-vision')])
    mockIsAllowed.mockResolvedValue(true)
    mockCapabilityPolicy.mockResolvedValue({
      routing: [{ model: 'has-vision', point: 1.0 }],
      excludes: ['no-vision'],
    })

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const router = makeRouter(['no-vision', 'has-vision'], [{ type: 'capability', enabled: true }])
    const result = await routeRequest(request, router, log)
    expect(result.models.map(m => m.model)).toContain('has-vision')
    // policyExcludes.size > 0 path exercised
    const resultCall = log.info.mock.calls.find((c: any) => c[1] === 'routing: result')
    expect(resultCall).toBeDefined()
  })

  // ── New tests targeting uncovered branches ─────────────────────────────────

  it('line 56: handles router with undefined policies field (uses ?? [])', async () => {
    // RouterConfig.policies is undefined → falls back to []
    mockModels([makeModel('m1')])
    mockIsAllowed.mockResolvedValue(true)

    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm1' }],
      // policies omitted / undefined
    } as any

    const result = await routeRequest(request, router)
    expect(result.models).toHaveLength(1)
    expect(result.models[0]!.model).toBe('m1')
  })

  it('line 81: model ref with prompt and thresholds populates candidate correctly', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.9 }, { model: 'm2', point: 0.1 }],
    })

    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [
        { modelId: 'm1', prompt: 'You are helpful.', thresholds: { daily: 10, monthly: 100 } },
        { modelId: 'm2' },
      ],
      policies: [{ type: 'cheapest', enabled: true }],
    }

    const result = await routeRequest(request, router)
    expect(result.models).toHaveLength(2)
    expect(result.models[0]!.model).toBe('m1')
  })

  it('line 141: intake entry messageCount defaults to 0 when messages is undefined', async () => {
    mockModels([makeModel('m1')])
    mockIsAllowed.mockResolvedValue(true)

    const requestNoMessages: any = { model: 'auto' } // no messages field
    const emit = vi.fn()

    // single model → bypass path, intake entry is emitted
    await routeRequest(requestNoMessages, makeRouter(['m1']), undefined, emit)

    const intakeCall = emit.mock.calls.find((c: any) => c[0].message === 'router:intake')
    expect(intakeCall).toBeDefined()
    expect(intakeCall![0].details.messageCount).toBe(0)
  })

  it('line 168: single bypass includes prompt in result when candidate has prompt', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    // m1 excluded by limits, m2 allowed → single bypass with prompt
    mockIsAllowed
      .mockResolvedValueOnce(false) // m1 excluded
      .mockResolvedValueOnce(true)  // m2 allowed
    mockGetViolatedLimits.mockResolvedValue([])

    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [
        { modelId: 'm1' },
        { modelId: 'm2', prompt: 'Be concise.' },
      ],
      policies: [],
    }

    const result = await routeRequest(request, router)
    expect(result.models).toHaveLength(1)
    expect(result.models[0]!.model).toBe('m2')
    expect(result.models[0]!.prompt).toBe('Be concise.')
  })

  it('line 204: passes token, traceId, conversationId to policy fn', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.8 }, { model: 'm2', point: 0.4 }],
    })

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const emit = vi.fn()
    const token: any = { id: 'tok-1', name: 'Test Token' }
    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])

    await routeRequest(request, router, log, emit, token, 'trace-abc', 'conv-xyz')

    // Policy should have been called with token, traceId, conversationId spread in
    expect(mockCheapestPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        token,
        traceId: 'trace-abc',
        conversationId: 'conv-xyz',
        log,
        emit,
      }),
    )
  })

  it('line 207: policy that throws a non-Error value uses String() fallback', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    // Throw a plain string (not an Error instance)
    mockCheapestPolicy.mockRejectedValue('plain string error')

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])

    // Should not throw — failed policy is logged and skipped
    const result = await routeRequest(request, router, log)
    expect(result.models).toHaveLength(2)
    // The non-Error branch logs the string via String()
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'plain string error' }),
      expect.any(String),
    )
  })

  it('line 223-224: policy routing entry with NaN point is treated as 0.5 in emit', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    // Return NaN point for m1 and a normal point for m2 (so they differ, policy is not abstained)
    mockCheapestPolicy.mockResolvedValue({
      routing: [
        { model: 'm1', point: NaN },
        { model: 'm2', point: 0.0 },
      ],
    })

    const emit = vi.fn()
    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
    await routeRequest(request, router, undefined, emit)

    // Find the policy:result emit entry for cheapest
    const policyResultCall = emit.mock.calls.find(
      (c: any) => c[0].message === 'policy:result:cheapest',
    )
    expect(policyResultCall).toBeDefined()
    const m1Entry = policyResultCall![0].details.routing.find((e: any) => e.model === 'm1')
    expect(m1Entry).toBeDefined()
    // NaN point → normalised to 0.5
    expect(m1Entry!.point).toBe(0.5)
  })

  it('line 226: emit includes excludes array when policy returns excludes', async () => {
    mockModels([makeModel('m1'), makeModel('m2'), makeModel('m3')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm2', point: 0.8 }, { model: 'm3', point: 0.4 }],
      excludes: ['m1'],
    })

    const emit = vi.fn()
    const router = makeRouter(['m1', 'm2', 'm3'], [{ type: 'cheapest', enabled: true }])
    await routeRequest(request, router, undefined, emit)

    const policyResultCall = emit.mock.calls.find(
      (c: any) => c[0].message === 'policy:result:cheapest',
    )
    expect(policyResultCall).toBeDefined()
    expect(policyResultCall![0].details).toHaveProperty('excludes')
    expect(policyResultCall![0].details.excludes).toContain('m1')
  })

  it('line 280: NaN point in scoring phase treated as 0.5 for min/max check', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    // m1 has NaN, m2 has 0.0 — after NaN→0.5 substitution, min=0 max=0.5 → not abstained
    mockCheapestPolicy.mockResolvedValue({
      routing: [
        { model: 'm1', point: NaN },
        { model: 'm2', point: 0.0 },
      ],
    })

    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
    const result = await routeRequest(request, router)
    // m1 gets effective 0.5, m2 gets 0.0 → m1 should win
    expect(result.models[0]!.model).toBe('m1')
  })

  it('line 289-291: scoring accumulator defaults to 0 for unseen model (no point for model)', async () => {
    mockModels([makeModel('m1'), makeModel('m2'), makeModel('m3')])
    mockIsAllowed.mockResolvedValue(true)
    // policy only returns scoring for m1 and m2; m3 is eligible but absent from routing array
    mockCheapestPolicy.mockResolvedValue({
      routing: [
        { model: 'm1', point: 0.9 },
        { model: 'm2', point: 0.1 },
      ],
      // m3 not in routing → no accumulation → defaults to 0
    })

    const router = makeRouter(['m1', 'm2', 'm3'], [{ type: 'cheapest', enabled: true }])
    const result = await routeRequest(request, router)
    // m1 (score 0.9) ranks first, m3 (missing → 0.5 fallback) ranks second, m2 (0.1) ranks last.
    // Post-selector weight is rank-based (n - idx), not the raw score.
    expect(result.models).toHaveLength(3)
    expect(result.models[0]!.model).toBe('m1')
    const m3 = result.models.find(m => m.model === 'm3')
    expect(m3).toBeDefined()
    expect(m3!.weight).toBe(2)
  })

  it('router:recap final[].score stays 0..1 weighted-mean while router:result weight is rank-based', async () => {
    mockModels([makeModel('m1'), makeModel('m2'), makeModel('m3')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [
        { model: 'm1', point: 0.9 },
        { model: 'm2', point: 0.1 },
      ],
      // m3 not in routing → no accumulation → defaults to 0.5 fallback score
    })

    const emit = vi.fn()
    const router = makeRouter(['m1', 'm2', 'm3'], [{ type: 'cheapest', enabled: true }])
    await routeRequest(request, router, undefined, emit)

    const recapCall = emit.mock.calls.find((c: any) => c[0].message === 'router:recap')
    expect(recapCall).toBeDefined()
    const recapFinal = recapCall![0].details.final as Array<{ model: string; score: number }>
    // Every recap score must remain a 0..1 probability, never a rank integer (n, n-1, ...).
    for (const entry of recapFinal) {
      expect(entry.score).toBeGreaterThanOrEqual(0)
      expect(entry.score).toBeLessThanOrEqual(1)
    }
    expect(recapFinal.find(e => e.model === 'm1')!.score).toBeCloseTo(0.9)
    expect(recapFinal.find(e => e.model === 'm2')!.score).toBeCloseTo(0.1)
    expect(recapFinal.find(e => e.model === 'm3')!.score).toBeCloseTo(0.5)

    const resultCall = emit.mock.calls.filter((c: any) => c[0].message === 'router:result')
    const finalResultCall = resultCall[resultCall.length - 1]
    const resultFinal = finalResultCall![0].details.final as Array<{ model: string; weight: number }>
    // In contrast, router:result's weight IS the selector's rank-based integer.
    expect(resultFinal.find(e => e.model === 'm1')!.weight).toBe(3)
    expect(resultFinal.find(e => e.model === 'm2')!.weight).toBe(1)
    expect(resultFinal.find(e => e.model === 'm3')!.weight).toBe(2)
  })

  it('line 308: finalCandidates include prompt when candidate has prompt set', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.9 }, { model: 'm2', point: 0.1 }],
    })

    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [
        { modelId: 'm1', prompt: 'You are a coder.' },
        { modelId: 'm2' },
      ],
      policies: [{ type: 'cheapest', enabled: true }],
    }

    const result = await routeRequest(request, router)
    expect(result.models[0]!.model).toBe('m1')
    expect(result.models[0]!.prompt).toBe('You are a coder.')
    expect(result.models[1]!.prompt).toBeUndefined()
  })

  it('line 314/343/363: hasTie branch when two models score identically', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    // Both models get the same point → cheapest abstains → allPoliciesAbstained → random fallback.
    // Force Math.random to return identical values so the router still detects a tie.
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.7)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.7 }, { model: 'm2', point: 0.7 }],
    })

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const emit = vi.fn()
    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
    const result = await routeRequest(request, router, log, emit)
    spy.mockRestore()

    // log.info for 'routing: result' should include tied
    const resultCall = log.info.mock.calls.find((c: any) => c[1] === 'routing: result')
    expect(resultCall).toBeDefined()
    expect(resultCall![0]).toHaveProperty('tied')

    // recap entry should have tie property
    const recapCall = emit.mock.calls.find((c: any) => c[0].message === 'router:recap')
    expect(recapCall).toBeDefined()
    expect(recapCall![0].details).toHaveProperty('tie')

    // result entry should have tiedWinners
    const resultEmit = emit.mock.calls.filter((c: any) => c[0].message === 'router:result')
    // last router:result is the final one
    const finalResultEmit = resultEmit[resultEmit.length - 1]
    expect(finalResultEmit).toBeDefined()
    expect(finalResultEmit![0].details).toHaveProperty('tiedWinners')

    // Both models are returned
    expect(result.models).toHaveLength(2)
  })

  it('line 343: recap winner is null when no scorable routing entries for a policy', async () => {
    // All policy routing entries are for excluded models → scorable set is empty
    mockModels([makeModel('m1'), makeModel('m2'), makeModel('m3')])
    mockIsAllowed.mockResolvedValue(true)
    // cheapest excludes m1; its routing only covers m1 (not in scoringIds for recap)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.9 }],
      excludes: ['m1'],
    })
    // Use capability for a second differentiating signal on m2/m3
    mockCapabilityPolicy.mockResolvedValue({
      routing: [{ model: 'm2', point: 0.8 }, { model: 'm3', point: 0.2 }],
    })

    const emit = vi.fn()
    const router = makeRouter(['m1', 'm2', 'm3'], [
      { type: 'cheapest', enabled: true },
      { type: 'capability', enabled: true },
    ])
    await routeRequest(request, router, undefined, emit)

    const recapCall = emit.mock.calls.find((c: any) => c[0].message === 'router:recap')
    expect(recapCall).toBeDefined()
    // The cheapest policy entry in recap should have winner: null
    // because its routing only had m1 which is excluded from scoring
    const cheapestRecap = recapCall![0].details.policies.find((p: any) => p.type === 'cheapest')
    expect(cheapestRecap).toBeDefined()
    expect(cheapestRecap!.winner).toBeNull()
  })

  it('excludedByLimits >0: logs info and includes in intake trace details', async () => {
    mockModels([makeModel('m1'), makeModel('m2'), makeModel('m3')])
    mockIsAllowed
      .mockResolvedValueOnce(false)  // m1 excluded
      .mockResolvedValueOnce(true)   // m2 allowed
      .mockResolvedValueOnce(true)   // m3 allowed
    mockGetViolatedLimits.mockResolvedValue([
      { metric: 'cost' as any, window: 'daily', value: 5, current: 7, remaining: -2, source: 'estimated' as const },
    ])
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm2', point: 0.8 }, { model: 'm3', point: 0.4 }],
    })

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const emit = vi.fn()
    const router = makeRouter(['m1', 'm2', 'm3'], [{ type: 'cheapest', enabled: true }])

    await routeRequest(request, router, log, emit)

    // log.info should have been called for the excluded model
    const excludedInfoCall = log.info.mock.calls.find(
      (c: any) => c[1] === 'routing: model excluded — limit exceeded',
    )
    expect(excludedInfoCall).toBeDefined()
    expect(excludedInfoCall![0]).toHaveProperty('modelId', 'm1')

    // intake entry should include excludedByLimits
    const intakeCall = emit.mock.calls.find((c: any) => c[0].message === 'router:intake')
    expect(intakeCall).toBeDefined()
    expect(intakeCall![0].details).toHaveProperty('excludedByLimits')
    expect(intakeCall![0].details.excludedByLimits).toHaveLength(1)
    expect(intakeCall![0].details.excludedByLimits[0].model).toBe('m1')
  })

  it('every model over a limit: the trace lists every level and the error carries them', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(false)
    const base = { metric: 'calls' as const, window: 'daily', value: 2, current: 2, remaining: 0, source: 'estimated' as const, resetsAt: '2026-12-11T00:00:00.000Z' }
    mockGetViolatedLimits.mockResolvedValue([{ ...base, level: 'user' as const, user: 'a@x.io' }, { ...base }])
    const emit = vi.fn()
    const err = await routeRequest(request, makeRouter(['m1', 'm2']), undefined, emit).catch((e: unknown) => e)
    expect((err as { violations: unknown[] }).violations).toMatchObject([
      { level: 'user' }, { model: 'm1' }, { level: 'user' }, { model: 'm2' },
    ])
    const intake = emit.mock.calls.find((c: any) => c[0].message === 'router:intake')![0]
    expect(intake.details.excludedByLimits[0].violated[0]).toMatchObject({ level: 'user', user: 'a@x.io', resetsAt: '2026-12-11T00:00:00.000Z' })
  })

  it('every model over a spend-group limit: the intake trace names the group before the refusal', async () => {
    mockModels([makeModel('m1')])
    mockIsAllowed.mockResolvedValue(false)
    mockGetViolatedLimits.mockResolvedValue([
      { metric: 'calls' as any, window: 'monthly', value: 2, current: 2, remaining: 0, source: 'estimated' as const, group: 'team-a' },
    ])
    const emit = vi.fn()
    await expect(routeRequest(request, makeRouter(['m1'], [{ type: 'cheapest', enabled: true }]), undefined, emit)).rejects.toThrow('all_models_limits_exceeded')
    const intake = emit.mock.calls.map((c: any) => c[0]).find((e: any) => e.message === 'router:intake')
    expect(intake.details.excludedByLimits[0].violated[0]).toMatchObject({ metric: 'calls', group: 'team-a' })
  })

  it('policy error emit: emits policy:error:<type> entry when policy throws', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockRejectedValue(new Error('policy crash'))

    const emit = vi.fn()
    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
    await routeRequest(request, router, undefined, emit)

    const errorEmit = emit.mock.calls.find((c: any) => c[0].message === 'policy:error:cheapest')
    expect(errorEmit).toBeDefined()
    expect(errorEmit![0].details.error).toBe('policy crash')
  })

  it('emits router:policies-failed and recap failedPolicies when every policy throws (ROUT-434)', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockRejectedValue(new Error('policy crash'))

    const emit = vi.fn()
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
    await routeRequest(request, router, log as any, emit)

    const failed = emit.mock.calls.find((c: any) => c[0].message === 'router:policies-failed')
    expect(failed![0].details).toEqual({ policies: [{ type: 'cheapest', error: 'policy crash' }], allFailed: true })
    const recap = emit.mock.calls.find((c: any) => c[0].message === 'router:recap')
    expect(recap![0].details.failedPolicies).toEqual([{ type: 'cheapest', error: 'policy crash' }])
    expect(log.warn).toHaveBeenCalled()
  })

  it('abstained policies: emits router:abstained and logs when all policies return uniform scores', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    // Both candidates get identical score → policy abstains
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.5 }, { model: 'm2', point: 0.5 }],
    })

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const emit = vi.fn()
    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
    await routeRequest(request, router, log, emit)

    // emit should include router:abstained
    const abstainedEmit = emit.mock.calls.find((c: any) => c[0].message === 'router:abstained')
    expect(abstainedEmit).toBeDefined()
    expect(abstainedEmit![0].details.policies).toContain('cheapest')

    // log.info should include abstained
    const abstainedLog = log.info.mock.calls.find(
      (c: any) => c[1] === 'routing: policies abstained (no discriminating signal)',
    )
    expect(abstainedLog).toBeDefined()
    expect(abstainedLog![0].abstained).toContain('cheapest')
  })

  it('router:excludes emit: emitted and log.info called when policies exclude models', async () => {
    mockModels([makeModel('m1'), makeModel('m2'), makeModel('m3')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm2', point: 0.8 }, { model: 'm3', point: 0.4 }],
      excludes: ['m1'],
    })

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const emit = vi.fn()
    const router = makeRouter(['m1', 'm2', 'm3'], [{ type: 'cheapest', enabled: true }])
    await routeRequest(request, router, log, emit)

    const excludesEmit = emit.mock.calls.find((c: any) => c[0].message === 'router:excludes')
    expect(excludesEmit).toBeDefined()
    expect(excludesEmit![0].details.excluded).toHaveProperty('m1')

    const excludesLog = log.info.mock.calls.find(
      (c: any) => c[1] === 'routing: models excluded by policies',
    )
    expect(excludesLog).toBeDefined()
  })

  it('long prompt is truncated in result entry (>120 chars)', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.9 }, { model: 'm2', point: 0.1 }],
    })

    const longPrompt = 'A'.repeat(130)
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [
        { modelId: 'm1', prompt: longPrompt },
        { modelId: 'm2' },
      ],
      policies: [{ type: 'cheapest', enabled: true }],
    }

    const emit = vi.fn()
    await routeRequest(request, router, undefined, emit)

    const resultCalls = emit.mock.calls.filter((c: any) => c[0].message === 'router:result')
    const finalResultCall = resultCalls[resultCalls.length - 1]
    expect(finalResultCall).toBeDefined()
    const m1entry = finalResultCall![0].details.final.find((e: any) => e.model === 'm1')
    expect(m1entry).toBeDefined()
    // prompt should be truncated to 120 chars + ellipsis
    expect(m1entry!.prompt).toHaveLength(121) // 120 + '…'
    expect(m1entry!.prompt).toMatch(/…$/)
  })

  it('redactConfig handles null/primitive config values without crashing', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.8 }, { model: 'm2', point: 0.4 }],
    })

    const router = makeRouter(['m1', 'm2'], [
      { type: 'cheapest', enabled: true, config: null },
    ])
    const emit = vi.fn()
    // Should not throw even with null config
    await expect(routeRequest(request, router, undefined, emit)).resolves.toBeDefined()
  })

  it('trace router:policies masks secrets but keeps numeric token settings (fullStrengthTokens)', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.8 }, { model: 'm2', point: 0.4 }],
    })

    const router = makeRouter(['m1', 'm2'], [
      { type: 'cheapest', enabled: true, config: { fullStrengthTokens: 100000, ttlMinutes: 30, apiToken: 'abc', apiKey: 'k', nested: { secret: 's' } } },
    ])
    const emit = vi.fn()
    await routeRequest(request, router, undefined, emit)
    const entry = emit.mock.calls.find((c: any) => c[0].message === 'router:policies')![0]
    const cfg = entry.details.policies[0].config
    expect(cfg.fullStrengthTokens).toBe(100000)
    expect(cfg.ttlMinutes).toBe(30)
    expect(cfg.apiToken).toBe('***')
    expect(cfg.apiKey).toBe('***')
    expect(cfg.nested.secret).toBe('***')
  })

  it('same model excluded by two policies → excludeReasons has(id) already (line 237 if branch=1)', async () => {
    // m1 excluded by both cheapest and capability → second exclusion hits line 237 false branch
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({ routing: [], excludes: ['m1'] })
    mockCapabilityPolicy.mockResolvedValue({ routing: [], excludes: ['m1'] })

    const router = makeRouter(['m1', 'm2'], [
      { type: 'cheapest', enabled: true },
      { type: 'capability', enabled: true },
    ])
    const result = await routeRequest(request, router)
    // m1 excluded, m2 is only candidate
    expect(result.models[0]!.model).toBe('m2')
  })

  it('demotes: the demoted model goes last even with the best score, never removed (ROUT-571/573)', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({ routing: [{ model: 'm1', point: 1 }, { model: 'm2', point: 0.2 }], demotes: ['m1'] })
    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
    expect((await routeRequest(request, router)).models.map(m => m.model)).toEqual(['m2', 'm1'])
    // every candidate demoted: normal ranking, nothing excluded
    mockCheapestPolicy.mockResolvedValue({ routing: [{ model: 'm1', point: 1 }, { model: 'm2', point: 0.2 }], demotes: ['m1', 'm2'] })
    expect((await routeRequest(request, router)).models.map(m => m.model)).toEqual(['m1', 'm2'])
  })

  it('policy with routing for excluded models only → eligible.length === 0 → abstain (line 237 true branch)', async () => {
    // m1 and m2 are candidates. Policy excludes m1. Policy also returns routing for m1
    // only (not m2). After exclusion, scoringCandidates = [m2].
    // eligible = routing entries filtered by scoringIds = [m2]. Since policy returned
    // routing only for m1 (now excluded), eligible.length === 0 → policy abstains.
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCheapestPolicy.mockResolvedValue({
      routing: [{ model: 'm1', point: 0.9 }], // m1 will be excluded by policy
      excludes: ['m1'],
    })

    const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
    const emit = vi.fn()
    const result = await routeRequest(request, router, undefined, emit)

    // m1 excluded, m2 is the only scoring candidate
    // Policy routing was only for m1 (excluded) → eligible=[]] → abstain
    // m2 gets default score 0.5
    expect(result.models[0]!.model).toBe('m2')

    // abstained should be emitted
    const abstainEmit = emit.mock.calls.find((c: any) => c[0].message === 'router:abstained')
    expect(abstainEmit).toBeDefined()
  })

  describe('resilience pre-filter', () => {
    describe('a pause whose end the provider declared (ROUT-1089)', () => {
      const pauseMax = (store: InMemoryResilienceStore, ms = 3_600_000) => {
        for (const id of ['conn-m1', 'conn-m2']) store.record({ level: 'connection', id }, { category: 'quota', resetAt: Date.now() + ms, origin: 'provider', window: 'unified-7d', reason: 'provider-limit' })
      }

      it('throws provider_limit_paused with the connection label, the window and the reset when every model is paused, and traces resilience:exhausted', async () => {
        mockModels([makeModel('m1', 'anthropic'), makeModel('m2', 'anthropic')])
        mockIsAllowed.mockResolvedValue(true)
        const store = new InMemoryResilienceStore()
        pauseMax(store)
        const emit = vi.fn()

        const err = await routeRequest(request, makeRouter(['m1', 'm2']), undefined, emit, undefined, undefined, undefined, store).catch(e => e)

        expect(err).toBeInstanceOf(ProviderLimitPausedError)
        expect(err.message).toMatch(/^provider_limit_paused: Provider usage limit reached on connections "m1" \(window unified-7d, resets at .+Z\), "m2"/)
        expect(err.paused.map((p: any) => [p.modelId, p.connection, p.window, p.origin])).toEqual([['m1', 'm1', 'unified-7d', 'provider'], ['m2', 'm2', 'unified-7d', 'provider']])
        const entry = emit.mock.calls.map((c: any) => c[0]).find((e: any) => e.message === 'resilience:exhausted')
        expect(entry?.details).toMatchObject({ code: 'provider_limit_paused', retryAfter: expect.any(Number) })
        expect(entry?.details.paused).toHaveLength(2)
        // No policy ran, no limit was checked: nothing is called for this request.
        expect(mockIsAllowed).not.toHaveBeenCalled()
      })

      it('serves the model of another provider when one is free', async () => {
        mockModels([makeModel('m1', 'anthropic'), makeModel('m3', 'openai')])
        mockIsAllowed.mockResolvedValue(true)
        const store = new InMemoryResilienceStore()
        store.record({ level: 'connection', id: 'conn-m1' }, { category: 'quota', resetAt: Date.now() + 3_600_000, origin: 'provider', reason: 'provider-limit' })

        const result = await routeRequest(request, makeRouter(['m1', 'm3']), undefined, undefined, undefined, undefined, undefined, store)
        expect(result.models.map(m => m.model)).toEqual(['m3'])
      })

      it('model-preference required on the paused model: the cause is the provider limit, not the usage limit', async () => {
        mockModels([makeModel('m1', 'anthropic'), makeModel('m3', 'openai')])
        mockIsAllowed.mockResolvedValue(true)
        const store = new InMemoryResilienceStore()
        store.record({ level: 'connection', id: 'conn-m1' }, { category: 'quota', retryAfterMs: 600_000 })

        const router = makeRouter(['m1', 'm3'], [{ type: 'model-preference', enabled: true, config: { required: true } }])
        const err = await routeRequest({ ...request, model: 'm1' }, router, undefined, undefined, undefined, undefined, undefined, store).catch(e => e)
        expect(err).toBeInstanceOf(ProviderLimitPausedError)
        expect(err.message).not.toContain('all_models_limits_exceeded')
        expect(err.paused[0]).toMatchObject({ modelId: 'm1', origin: 'retry-after' })
      })

      it('serves again by itself once the declared end has passed, and at once after a resilience reset', async () => {
        vi.useFakeTimers()
        try {
          mockModels([makeModel('m1', 'anthropic'), makeModel('m2', 'anthropic')])
          mockIsAllowed.mockResolvedValue(true)
          const store = new InMemoryResilienceStore()
          pauseMax(store, 60_000)
          const router = makeRouter(['m1', 'm2'])
          await expect(routeRequest(request, router, undefined, undefined, undefined, undefined, undefined, store)).rejects.toBeInstanceOf(ProviderLimitPausedError)

          vi.advanceTimersByTime(60_001)
          expect((await routeRequest(request, router, undefined, undefined, undefined, undefined, undefined, store)).models.map(m => m.model).sort()).toEqual(['m1', 'm2'])

          pauseMax(store)
          await expect(routeRequest(request, router, undefined, undefined, undefined, undefined, undefined, store)).rejects.toBeInstanceOf(ProviderLimitPausedError)
          store.reset()
          expect((await routeRequest(request, router, undefined, undefined, undefined, undefined, undefined, store)).models).toHaveLength(2)
        } finally {
          vi.useRealTimers()
        }
      })
    })

    it('demotes (never removes) a candidate whose connection breaker is open: it goes last while another candidate is available', async () => {
      mockModels([makeModel('m1', 'openai'), makeModel('m2', 'anthropic')])
      mockIsAllowed.mockResolvedValue(true)

      const store = new InMemoryResilienceStore()
      for (let i = 0; i < 5; i++) store.record({ level: 'connection', id: 'conn-m1' }, { category: 'server' })

      const router = makeRouter(['m1', 'm2'])
      const result = await routeRequest(request, router, undefined, undefined, undefined, undefined, undefined, store)

      expect(result.models.map(m => m.model)).toEqual(['m2', 'm1'])
    })

    it('traces the breaker demotion as router:demotes with reason resilience, and no exclusion', async () => {
      mockModels([makeModel('m1', 'openai'), makeModel('m2', 'anthropic')])
      mockIsAllowed.mockResolvedValue(true)

      const store = new InMemoryResilienceStore()
      for (let i = 0; i < 5; i++) store.record({ level: 'connection', id: 'conn-m1' }, { category: 'server' })

      const emit = vi.fn()
      const router = makeRouter(['m1', 'm2'])
      const result = await routeRequest(request, router, undefined, emit, undefined, undefined, undefined, store)

      const demotes = emit.mock.calls.map((c: any) => c[0]).find((e: any) => e.message === 'router:demotes')
      expect(demotes?.details.demoted).toEqual({ m1: ['resilience'] })
      expect(emit.mock.calls.map((c: any) => c[0]).find((e: any) => e.message === 'resilience:excluded')).toBeUndefined()
      expect(result.trace.find(e => e.message === 'resilience:excluded')).toBeUndefined()
    })

    it('a cooldown still excludes (429/404 behaviour unchanged)', async () => {
      mockModels([makeModel('m1', 'openai'), makeModel('m2', 'anthropic')])
      mockIsAllowed.mockResolvedValue(true)

      const store = new InMemoryResilienceStore()
      store.record({ level: 'connection', id: 'conn-m1' }, { category: 'rate-limit', retryAfterMs: 60_000 })

      const router = makeRouter(['m1', 'm2'])
      const result = await routeRequest(request, router, undefined, undefined, undefined, undefined, undefined, store)

      expect(result.models.map(m => m.model)).toEqual(['m2'])
    })

    it('reports the cooldown exclusions of the request to the caller, for the exhaustion decision (ROUT-1002)', async () => {
      mockModels([makeModel('m1', 'openai'), makeModel('m2', 'anthropic')])
      mockIsAllowed.mockResolvedValue(true)

      const store = new InMemoryResilienceStore()
      store.record({ level: 'connection', id: 'conn-m1' }, { category: 'rate-limit', retryAfterMs: 60_000 })

      const router = makeRouter(['m1', 'm2'])
      const result = await routeRequest(request, router, undefined, undefined, undefined, undefined, undefined, store)

      expect(result.resilienceExcluded).toEqual([expect.objectContaining({ modelId: 'm1', reason: 'cooldown' })])
    })

    it('an exclusion during a provider-limit pause carries the limit into the resilience:excluded trace (ROUT-1200)', async () => {
      mockModels([makeModel('m1', 'openai'), makeModel('m2', 'anthropic')])
      mockIsAllowed.mockResolvedValue(true)

      const store = new InMemoryResilienceStore()
      store.record({ level: 'connection', id: 'conn-m1' }, { category: 'rate-limit', resetAt: Date.now() + 600_000, window: 'unified-5h', origin: 'provider' })

      const emit = vi.fn()
      const router = makeRouter(['m1', 'm2'])
      const result = await routeRequest(request, router, undefined, emit, undefined, undefined, undefined, store)

      // m1 is paused by the provider limit; the request is served by m2 and the trace says why and until when.
      expect(result.models.map(m => m.model)).toEqual(['m2'])
      const excluded = emit.mock.calls.map((c: any) => c[0]).find((e: any) => e.message === 'resilience:excluded')
      expect(excluded?.details.excluded).toEqual([
        {
          modelId: 'm1',
          level: 'connection',
          reason: 'cooldown',
          until: expect.any(Number),
          limit: { reason: 'provider-limit', window: 'unified-5h', origin: 'provider' },
        },
      ])
    })

    it('an exclusion from a model lockout carries no limit (ROUT-1200)', async () => {
      mockModels([makeModel('m1', 'openai'), makeModel('m2', 'anthropic')])
      mockIsAllowed.mockResolvedValue(true)

      const store = new InMemoryResilienceStore()
      store.record({ level: 'model', id: 'm1' }, { category: 'model-not-found' })

      const router = makeRouter(['m1', 'm2'])
      const result = await routeRequest(request, router, undefined, undefined, undefined, undefined, undefined, store)

      expect(result.models.map(m => m.model)).toEqual(['m2'])
      expect(result.resilienceExcluded).toEqual([expect.objectContaining({ modelId: 'm1', reason: 'lockout' })])
      expect(result.resilienceExcluded?.[0]).not.toHaveProperty('limit')
    })

    it('does not filter or emit a resilience trace entry when no store is passed (backward compatible)', async () => {
      mockModels([makeModel('m1', 'openai'), makeModel('m2', 'anthropic')])
      mockIsAllowed.mockResolvedValue(true)

      const emit = vi.fn()
      const router = makeRouter(['m1', 'm2'])
      const result = await routeRequest(request, router, undefined, emit)

      expect(result.models.map(m => m.model)).toContain('m1')
      expect(emit.mock.calls.map((c: any) => c[0].message)).not.toContain('resilience:excluded')
    })

    it('keeps every candidate when all connection breakers are open: all demoted, none removed, no throw', async () => {
      mockModels([makeModel('m1', 'openai'), makeModel('m2', 'anthropic')])
      mockIsAllowed.mockResolvedValue(true)

      const store = new InMemoryResilienceStore()
      for (let i = 0; i < 5; i++) store.record({ level: 'connection', id: 'conn-m1' }, { category: 'server' })
      for (let i = 0; i < 5; i++) store.record({ level: 'connection', id: 'conn-m2' }, { category: 'server' })

      const router = makeRouter(['m1', 'm2'])
      const result = await routeRequest(request, router, undefined, undefined, undefined, undefined, undefined, store)

      expect(result.models.map(m => m.model).sort()).toEqual(['m1', 'm2'])
    })

    it('passes candidates through unchanged when a store is provided but nothing is excluded', async () => {
      mockModels([makeModel('m1', 'openai'), makeModel('m2', 'anthropic')])
      mockIsAllowed.mockResolvedValue(true)
      mockCheapestPolicy.mockResolvedValue({
        routing: [{ model: 'm1', point: 0.8 }, { model: 'm2', point: 0.4 }],
      })

      const store = new InMemoryResilienceStore() // no faults recorded — everything available
      const emit = vi.fn()
      const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
      const result = await routeRequest(request, router, undefined, emit, undefined, undefined, undefined, store)

      expect(result.models.map(m => m.model).sort()).toEqual(['m1', 'm2'])
      expect(emit.mock.calls.map((c: any) => c[0].message)).not.toContain('resilience:excluded')
    })

    it('includes the resilience trace entry in the full policy-scoring path (not just the single-candidate bypass)', async () => {
      mockModels([makeModel('m1', 'openai'), makeModel('m2', 'anthropic'), makeModel('m3', 'anthropic')])
      mockIsAllowed.mockResolvedValue(true)
      mockCheapestPolicy.mockResolvedValue({
        routing: [{ model: 'm2', point: 0.8 }, { model: 'm3', point: 0.4 }],
      })

      const store = new InMemoryResilienceStore()
      for (let i = 0; i < 5; i++) store.record({ level: 'connection', id: 'conn-m1' }, { category: 'server' })

      const emit = vi.fn()
      const router = makeRouter(['m1', 'm2', 'm3'], [{ type: 'cheapest', enabled: true }])
      const result = await routeRequest(request, router, undefined, emit, undefined, undefined, undefined, store)

      // m1 demoted by its open connection breaker, m2/m3 first → full policy-scoring path, m1 last.
      expect(result.models.map(m => m.model).sort()).toEqual(['m1', 'm2', 'm3'])
      expect(result.models.at(-1)?.model).toBe('m1')
      expect(emit.mock.calls.map((c: any) => c[0]).find((e: any) => e.message === 'router:demotes')?.details.demoted).toEqual({ m1: ['resilience'] })
    })
  })

  describe('demoted candidates (ROUT-985)', () => {
    it('weighted-random: a model with an open breaker is last in all 100 draws and marked unhealthy', async () => {
      mockIsAllowed.mockResolvedValue(true)
      mockCheapestPolicy.mockResolvedValue({ routing: [{ model: 'm1', point: 1 }, { model: 'm2', point: 0.5 }, { model: 'm3', point: 0.2 }] })
      const { instances, connections } = splitModelsIntoInstancesConnections([makeModel('m1'), makeModel('m2'), makeModel('m3')])
      mockReadConfig.mockImplementation(async (key: string) => {
        if (key === 'connections') return connections as never
        if (key === 'instances') return instances as never
        if (key === 'profiles') return [{
          id: 'prof-1', kind: 'routing', version: 1, label: 'P', builtin: false,
          policies: [{ type: 'cheapest', enabled: true }], selector: 'weighted-random', fallbackStrategy: 'retry-after-cooldown',
          rankingAlgorithm: 'default',
        }] as never
        return [] as never
      })
      const store = new InMemoryResilienceStore()
      for (let i = 0; i < 5; i++) store.record({ level: 'connection', id: 'conn-m1' }, { category: 'server' })
      const router = { ...makeRouter(['m1', 'm2', 'm3']), routingProfileId: 'prof-1' }

      for (let i = 0; i < 100; i++) {
        const result = await routeRequest(request, router, undefined, undefined, undefined, undefined, undefined, store)
        expect(result.models.at(-1)).toMatchObject({ model: 'm1', unhealthy: true })
        expect(result.models.filter(m => m.unhealthy)).toHaveLength(1)
      }
    })
  })

  describe('two health-demoted candidates (ROUT-985)', () => {
    it('the one over the rate only (smoothed score > 0) goes ahead of the one in cooldown (point 0)', async () => {
      mockModels([makeModel('m1'), makeModel('m2'), makeModel('m3')])
      mockIsAllowed.mockResolvedValue(true)
      mockHealthPolicy.mockResolvedValue({
        routing: [{ model: 'm1', point: 0 }, { model: 'm2', point: 0.3 }, { model: 'm3', point: 1 }],
        demotes: ['m1', 'm2'],
      })
      const router = makeRouter(['m1', 'm2', 'm3'], [{ type: 'health', enabled: true }])
      const result = await routeRequest(request, router)
      expect(result.models.map(m => m.model)).toEqual(['m3', 'm2', 'm1'])
      expect(result.models.filter(m => m.unhealthy).map(m => m.model)).toEqual(['m2', 'm1'])
    })
  })

  describe('demoted candidates and decision-model ranking (ROUT-985)', () => {
    it('asks the decision model once, on the non-demoted group only', async () => {
      mockModels([makeModel('m1'), makeModel('m2'), makeModel('m3')])
      mockIsAllowed.mockResolvedValue(true)
      mockCheapestPolicy.mockResolvedValue({ routing: [{ model: 'm1', point: 1 }, { model: 'm2', point: 0.5 }, { model: 'm3', point: 0.2 }] })
      const store = new InMemoryResilienceStore()
      for (let i = 0; i < 5; i++) store.record({ level: 'connection', id: 'conn-m1' }, { category: 'server' })
      const spy = vi.spyOn(RANKING_MAP, 'decision-model')
      const router = { ...makeRouter(['m1', 'm2', 'm3'], [{ type: 'cheapest', enabled: true }]), rankingAlgorithm: 'decision-model' as const }

      const result = await routeRequest(request, router, undefined, undefined, undefined, undefined, undefined, store)

      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0]![0].scoringCandidates.map(c => c.model.id)).toEqual(['m2', 'm3'])
      expect(result.models.at(-1)?.model).toBe('m1')
      spy.mockRestore()
    })
  })

  describe('profile resolution + selector wiring', () => {
    it('(a) differentiating policies: the model with the highest weighted-mean policy score still wins, weights are rank-based', async () => {
      mockModels([makeModel('m1'), makeModel('m2'), makeModel('m3')])
      mockIsAllowed.mockResolvedValue(true)
      mockCheapestPolicy.mockResolvedValue({
        routing: [
          { model: 'm1', point: 0.9 },
          { model: 'm2', point: 0.5 },
          { model: 'm3', point: 0.1 },
        ],
      })

      const router = makeRouter(['m1', 'm2', 'm3'], [{ type: 'cheapest', enabled: true }])
      const result = await routeRequest(request, router)

      // Default profile has no profileId set → ephemeral default (selector: 'argmax'), ordering by score desc.
      expect(result.models.map(m => m.model)).toEqual(['m1', 'm2', 'm3'])
      // Rank-based weight: winner N, runner-up N-1, ... for N=3 scoring candidates.
      expect(result.models[0]!.weight).toBe(3)
      expect(result.models[1]!.weight).toBe(2)
      expect(result.models[2]!.weight).toBe(1)
    })

    it('(b) all-abstain: winner is picked by argmaxSelector\'s uniform-random branch, deterministic under a mocked Math.random', async () => {
      mockModels([makeModel('m1'), makeModel('m2'), makeModel('m3')])
      mockIsAllowed.mockResolvedValue(true)

      // argmaxSelector's allAbstained branch: idx = floor(rng() * n). rng=0.5, n=3 -> idx=1 -> m2 picked first.
      const spy = vi.spyOn(Math, 'random').mockReturnValue(0.5)
      const router = makeRouter(['m1', 'm2', 'm3'], [{ type: 'cheapest', enabled: false }])
      const result = await routeRequest(request, router)
      spy.mockRestore()

      expect(result.models).toHaveLength(3)
      expect(result.models[0]!.model).toBe('m2')
    })

    it('(c) single-candidate bypass short-circuits before any profile/selector trace is emitted', async () => {
      mockModels([makeModel('m1')])
      mockIsAllowed.mockResolvedValue(true)

      const emit = vi.fn()
      const router = makeRouter(['m1'])
      const result = await routeRequest(request, router, undefined, emit)

      expect(result.models).toEqual([{ model: 'm1', weight: 1 }])
      const messages = emit.mock.calls.map((c: any) => c[0].message)
      expect(messages).not.toContain('router:profile')
    })

    it('emits router:profile trace entry with the resolved custom profile id/selector/fallbackStrategy', async () => {
      mockModels([makeModel('m1'), makeModel('m2')])
      mockIsAllowed.mockResolvedValue(true)
      mockCheapestPolicy.mockResolvedValue({
        routing: [{ model: 'm1', point: 0.8 }, { model: 'm2', point: 0.4 }],
      })

      const emit = vi.fn()
      const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
      const result = await routeRequest(request, router, undefined, emit)

      const profileCall = emit.mock.calls.find((c: any) => c[0].message === 'router:profile')
      expect(profileCall).toBeDefined()
      expect(profileCall![0].details).toEqual({
        profileId: 'custom',
        selector: 'argmax',
        fallbackStrategy: 'next-best',
        rankingAlgorithm: 'default',
      })
      // Also present in the returned trace array (not just via emit).
      expect(result.trace.find(e => e.message === 'router:profile')).toBeDefined()
    })

    it('returns the profile fallbackStrategy so the retry loop can honour it', async () => {
      mockModels([makeModel('m1')])
      mockIsAllowed.mockResolvedValue(true)
      mockCheapestPolicy.mockResolvedValue({ routing: [{ model: 'm1', point: 0.8 }] })
      const result = await routeRequest(request, makeRouter(['m1'], [{ type: 'cheapest', enabled: true }]))
      expect(result.fallbackStrategy).toBe('next-best')
    })

    describe('ranking algorithm (ROUT-298)', () => {
      const twoModels = () => {
        mockModels([makeModel('m1'), makeModel('m2')])
        mockIsAllowed.mockResolvedValue(true)
        mockCheapestPolicy.mockResolvedValue({
          routing: [{ model: 'm1', point: 0.8 }, { model: 'm2', point: 0.4 }],
        })
      }

      it('router:recap and router:profile carry rankingAlgorithm=default, rankingSource=router for an inline router', async () => {
        twoModels()
        const emit = vi.fn()
        const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
        const result = await routeRequest(request, router, undefined, emit)

        const recap = result.trace.find(e => e.message === 'router:recap')!
        expect(recap.details['rankingAlgorithm']).toBe('default')
        expect(recap.details['rankingSource']).toBe('router')
        expect((recap.details['final'] as { model: string }[]).map(f => f.model)).toEqual(['m1', 'm2'])
        expect(result.trace.find(e => e.message === 'router:profile')!.details['rankingAlgorithm']).toBe('default')
      })

      it('trace message order is unchanged by the ranking refactor', async () => {
        twoModels()
        const router = makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }])
        const result = await routeRequest(request, router)
        expect(result.trace.map(e => e.message)).toEqual([
          'router:intake', 'router:policies', 'router:profile', 'policy:result:cheapest', 'router:recap', 'router:result',
        ])
      })

      it('a bound routing profile wins over the router value and reports rankingSource=profile', async () => {
        mockIsAllowed.mockResolvedValue(true)
        mockCheapestPolicy.mockResolvedValue({ routing: [{ model: 'm1', point: 0.8 }, { model: 'm2', point: 0.4 }] })
        const { instances, connections } = splitModelsIntoInstancesConnections([makeModel('m1'), makeModel('m2')])
        mockReadConfig.mockImplementation(async (key: string) => {
          if (key === 'connections') return connections as never
          if (key === 'instances') return instances as never
          if (key === 'profiles') return [{
            id: 'prof-1', kind: 'routing', version: 1, label: 'P', builtin: false,
            policies: [{ type: 'cheapest', enabled: true }], selector: 'argmax', fallbackStrategy: 'next-best',
            rankingAlgorithm: 'default',
          }] as never
          return [] as never
        })
        const router = { ...makeRouter(['m1', 'm2']), routingProfileId: 'prof-1' }
        const result = await routeRequest(request, router)
        const recap = result.trace.find(e => e.message === 'router:recap')!
        expect(recap.details['rankingSource']).toBe('profile')
        expect(recap.details['rankingAlgorithm']).toBe('default')
        expect(result.trace.find(e => e.message === 'router:profile')!.details['profileId']).toBe('prof-1')
      })

      it('an unknown stored algorithm id still serves the request with default and warns', async () => {
        twoModels()
        const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
        const router = { ...makeRouter(['m1', 'm2'], [{ type: 'cheapest', enabled: true }]), rankingAlgorithm: 'jev' as never }
        const result = await routeRequest(request, router, log)
        expect(result.models.map(m => m.model)).toEqual(['m1', 'm2'])
        expect(result.trace.find(e => e.message === 'router:recap')!.details['rankingAlgorithm']).toBe('default')
        expect(log.warn).toHaveBeenCalledWith({ rankingAlgorithm: 'jev' }, 'routing: unknown ranking algorithm, falling back to default')
      })
    })
  })

  describe('passthrough sentinel exclusion (PR-E, AC8)', () => {
    it('never reaches a policy\'s candidates on a mixed sentinel+real-model list', async () => {
      mockModels([makeModel('m1'), makeModel('m2')])
      mockIsAllowed.mockResolvedValue(true)
      mockCheapestPolicy.mockResolvedValue({
        routing: [{ model: 'm1', point: 0.9 }, { model: 'm2', point: 0.3 }],
      })

      const router = makeRouter([PASSTHROUGH_MODEL_ID, 'm1', 'm2'], [{ type: 'cheapest', enabled: true }])
      const result = await routeRequest(request, router)

      const call = mockCheapestPolicy.mock.calls[0]![0] as { candidates: { model: ModelConfig }[] }
      expect(call.candidates.map(c => c.model.id)).toEqual(['m1', 'm2'])
      expect(call.candidates.map(c => c.model.id)).not.toContain(PASSTHROUGH_MODEL_ID)
      expect(result.models.map(m => m.model)).not.toContain(PASSTHROUGH_MODEL_ID)
    })

    it('never counts the sentinel toward missingModelIds', async () => {
      mockModels([makeModel('m1')])
      mockIsAllowed.mockResolvedValue(true)
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

      const router = makeRouter([PASSTHROUGH_MODEL_ID, 'm1'])
      await routeRequest(request, router, log)

      expect(log.warn).not.toHaveBeenCalled()
    })

    it('does not throw no_models_available when a sentinel-only list also has a real model', async () => {
      mockModels([makeModel('m1')])
      mockIsAllowed.mockResolvedValue(true)

      const router = makeRouter([PASSTHROUGH_MODEL_ID, 'm1'])
      const result = await routeRequest(request, router)

      expect(result.models).toEqual([{ model: 'm1', weight: 1 }])
      expect(mockIsAllowed).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: PASSTHROUGH_MODEL_ID }),
        expect.anything(),
        expect.anything(),
      )
    })
  })
})

describe('routeRequest: compactorActive for the context policy (ROUT-757)', () => {
  const step = (enabled: boolean) => ({ id: 'condense' as const, enabled })
  async function seen(compactor: RouterConfig['compactor']): Promise<unknown> {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    vi.mocked(contextPolicy).mockResolvedValue({ routing: [{ model: 'm1', point: 1 }, { model: 'm2', point: 1 }] })
    const router = { ...makeRouter(['m1', 'm2'], [{ type: 'context', enabled: true, config: { allowCompaction: true } }]), ...(compactor !== undefined ? { compactor } : {}) }
    await routeRequest(request, router)
    return vi.mocked(contextPolicy).mock.calls[0]![0].compactorActive
  }

  it('is false without a compactor, in mode never, or with no enabled step', async () => {
    expect(await seen(undefined)).toBe(false)
    vi.clearAllMocks()
    expect(await seen({ enabled: true, mode: 'never', policies: [step(true)] })).toBe(false)
    vi.clearAllMocks()
    expect(await seen({ enabled: true, mode: 'if-needed', policies: [step(false)] })).toBe(false)
  })

  it('is true when the mode is not never and a step is enabled', async () => {
    expect(await seen({ enabled: true, mode: 'if-needed', policies: [step(true)] })).toBe(true)
  })

  it('is false when the saved compactor is switched off (enabled:false), whatever its mode and steps (ROUT-926)', async () => {
    expect(await seen({ enabled: false, mode: 'always', policies: [step(true)] })).toBe(false)
  })
})

describe('decision policy trace (ROUT-894)', () => {
  it('returns the policy entries in the result trace (route preview), with score and confidence per candidate', async () => {
    mockModels([makeModel('a'), makeModel('b')])
    const emit = vi.fn()
    // No decision model configured: the policy abstains and says why.
    const result = await routeRequest(request, makeRouter(['a', 'b'], [{ type: 'decision', enabled: true }]), undefined, emit)
    const entry = result.trace.find(e => e.message === 'decision-policy:result')
    expect(entry?.details).toMatchObject({ abstained: true, reason: 'skipped' })
    expect(emit.mock.calls.filter((c: any) => c[0].message === 'decision-policy:result')).toHaveLength(1)
  })

  it('flags the recap when no policy gave a score, so no surface shows a made-up ranking (ROUT-996)', async () => {
    mockModels([makeModel('a'), makeModel('b')])
    const result = await routeRequest(request, makeRouter(['a', 'b'], [{ type: 'decision', enabled: true }]))
    expect(result.trace.find(e => e.message === 'router:recap')?.details).toMatchObject({ noScore: true })
  })

  it('no flag when another policy tells the candidates apart (ROUT-996)', async () => {
    mockModels([makeModel('a'), makeModel('b')])
    mockLlmPolicy.mockImplementation(async () => ({ routing: [{ model: 'a', point: 1 }, { model: 'b', point: 0.2 }] }))
    mockIsAllowed.mockResolvedValue(true)
    const result = await routeRequest(request, makeRouter(['a', 'b'], [{ type: 'decision', enabled: true }, { type: 'llm', enabled: true }]))
    expect(result.trace.find(e => e.message === 'router:recap')?.details).not.toHaveProperty('noScore')
  })
})

describe('returned trace of the llm and decision policies (shared emitDecision) carries no prompt text (ROUT-1118)', () => {
  const CANARY = 'PROMPT-CANARY-1118'
  const policyEmitting = (type: 'llm' | 'decision') => async (input: any) => {
    input.emit?.({ panel: 'request', message: 'model:request', details: { callType: 'routing', model: 'judge' }, content: { system: `guide for ${CANARY}`, messages: [{ role: 'user', content: CANARY }] } })
    input.emit?.({ panel: 'router-response', message: `${type}-policy:attempt`, details: { model: 'judge', outcome: 'ok' } })
    return { routing: [{ model: 'a', point: 1 }, { model: 'b', point: 0.5 }] }
  }

  it('llm policy: entries reach the returned trace without content, the live stream keeps the whole entry', async () => {
    mockModels([makeModel('a'), makeModel('b')])
    mockIsAllowed.mockResolvedValue(true)
    mockLlmPolicy.mockImplementation(policyEmitting('llm'))
    const emit = vi.fn()
    const result = await routeRequest(request, makeRouter(['a', 'b'], [{ type: 'llm', enabled: true }]), undefined, emit)
    expect(result.trace.map(e => e.message)).toEqual(expect.arrayContaining(['model:request', 'llm-policy:attempt']))
    expect(result.trace.some(e => 'content' in e)).toBe(false)
    expect(JSON.stringify(result.trace)).not.toContain(CANARY)
    // The live stream is gated by publishTrace (router opt-in), not here: it still receives the text.
    expect(emit.mock.calls.find((c: any) => c[0].message === 'model:request')?.[0].content).toBeDefined()
  })

  it('without a live emit (route_preview) the returned trace still has no prompt text', async () => {
    mockModels([makeModel('a'), makeModel('b')])
    mockIsAllowed.mockResolvedValue(true)
    mockLlmPolicy.mockImplementation(policyEmitting('llm'))
    const result = await routeRequest({ ...request, messages: [{ role: 'user', content: CANARY }] }, makeRouter(['a', 'b'], [{ type: 'llm', enabled: true }]))
    expect(result.trace.some(e => e.message === 'llm-policy:attempt')).toBe(true)
    expect(JSON.stringify(result.trace)).not.toContain(CANARY)
  })
})

describe('yielding excludes (ROUT-895)', () => {
  it('applies a yielding exclude while a candidate survives, and says so', async () => {
    mockModels([makeModel('m1'), makeModel('m2'), makeModel('m3')])
    mockIsAllowed.mockResolvedValue(true)
    mockCapabilityPolicy.mockResolvedValue({ routing: [{ model: 'm1', point: 1 }], excludes: ['m2'], yieldingExcludes: true })
    const result = await routeRequest(request, makeRouter(['m1', 'm2', 'm3'], [{ type: 'capability', enabled: true }]))
    expect(result.models.map(m => m.model)).toEqual(expect.arrayContaining(['m1', 'm3']))
    expect(result.models.map(m => m.model)).not.toContain('m2')
    expect(result.trace.map(e => e.message)).not.toContain('router:excludes-ignored')
  })

  it('ignores a yielding exclude that would remove every candidate, and keeps serving; the trace says so', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCapabilityPolicy.mockResolvedValue({ routing: [], excludes: ['m1', 'm2'], yieldingExcludes: true })
    const emitted: { message: string; details: Record<string, unknown> }[] = []
    const result = await routeRequest(request, makeRouter(['m1', 'm2'], [{ type: 'capability', enabled: true }]), undefined, e => { emitted.push(e as never) })
    expect(result.models.map(m => m.model).sort()).toEqual(['m1', 'm2'])
    expect(emitted.map(e => e.message)).toContain('router:excludes-ignored')
    expect(result.trace.find(e => e.message === 'router:excludes-ignored')?.details).toEqual({ policy: 'capability', models: ['m1', 'm2'], reason: 'would_exclude_all' })
  })

  it('a yielding exclude is judged after the hard excludes of other policies: what they left is never emptied', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true)
    mockCapabilityPolicy.mockResolvedValue({ routing: [], excludes: ['m1'] })
    mockFairnessPolicy.mockResolvedValue({ routing: [], excludes: ['m2'], yieldingExcludes: true })
    const result = await routeRequest(request, makeRouter(['m1', 'm2'], [{ type: 'capability', enabled: true }, { type: 'fairness', enabled: true }]))
    expect(result.models.map(m => m.model)).toEqual(['m2'])
    expect(result.trace.find(e => e.message === 'router:excludes-ignored')?.details).toMatchObject({ policy: 'fairness', models: ['m2'] })
  })
})

describe('routeRequest — accessory requests (ROUT-1110)', () => {
  it('tells the policies the request is accessory, from the mark on its trace', async () => {
    mockModels([makeModel('m1'), makeModel('m2')])
    mockIsAllowed.mockResolvedValue(true as never)
    mockLlmPolicy.mockResolvedValue({ routing: [{ model: 'm1', point: 1 }, { model: 'm2', point: 0 }] })
    openTrace('t-aux')
    setTraceAuxiliary('t-aux', 'title')
    openTrace('t-work')
    const router = makeRouter(['m1', 'm2'], [{ type: 'llm', enabled: true, config: { routingModelId: 'm1' } }])
    await routeRequest(request, router, undefined, undefined, undefined, 't-aux')
    await routeRequest(request, router, undefined, undefined, undefined, 't-work')
    expect(mockLlmPolicy.mock.calls.map(c => c[0].auxiliary)).toEqual(['title', undefined])
    resetTraceStore()
  })
})

describe('quota last resort (ROUT-1059)', () => {
  const quotaRouter = (modelIds: string[], extra: Partial<RouterConfig> = {}, policies: any[] = []): RouterConfig => ({ ...makeRouter(modelIds, policies), ...extra })
  // A deterministic score: the first model is the favourite (ties between models would be broken at random).
  const favourFirst = (ids: string[]) => mockCheapestPolicy.mockResolvedValue({ routing: ids.map((model, i) => ({ model, point: 0.9 - i * 0.4 })) } as never)

  it('a subscription model goes last while a pay-per-use model is available (Claude listed first)', async () => {
    mockModels([makeModel('claude', 'anthropic-oauth'), makeModel('deepseek', 'custom'), makeModel('ollama', 'ollama')])
    mockIsAllowed.mockResolvedValue(true)
    favourFirst(['claude', 'deepseek', 'ollama'])

    const result = await routeRequest(request, quotaRouter(['claude', 'deepseek', 'ollama'], { quotaLastResort: true }, [{ type: 'cheapest', enabled: true }]))

    expect(result.models.map(m => m.model)).toEqual(['deepseek', 'ollama', 'claude'])
  })

  it('weights decrease strictly over the merged list, so the candidate loop tries every kept model before a demoted one', async () => {
    mockModels([makeModel('claude', 'anthropic-oauth'), makeModel('copilot', 'github-copilot'), makeModel('deepseek', 'custom')])
    mockIsAllowed.mockResolvedValue(true)
    favourFirst(['claude', 'copilot', 'deepseek'])

    const result = await routeRequest(request, quotaRouter(['claude', 'copilot', 'deepseek'], { quotaLastResort: true }, [{ type: 'cheapest', enabled: true }]))

    expect(result.models[0]!.model).toBe('deepseek')
    const tried: string[] = []
    await runCandidateLoop(result.models, async (c) => { tried.push(c.model); return false }, () => {})
    expect(tried).toEqual(result.models.map(m => m.model))
    expect(tried[0]).toBe('deepseek')
  })

  it('without the flag the order is unchanged (absent = false, existing routers do not move)', async () => {
    mockModels([makeModel('claude', 'anthropic-oauth'), makeModel('deepseek', 'custom')])
    mockIsAllowed.mockResolvedValue(true)
    favourFirst(['claude', 'deepseek'])

    const result = await routeRequest(request, quotaRouter(['claude', 'deepseek'], {}, [{ type: 'cheapest', enabled: true }]))

    expect(result.models.map(m => m.model)).toEqual(['claude', 'deepseek'])
  })

  it('a model the request names explicitly is not demoted, and wins when the policy prefers it', async () => {
    mockModels([makeModel('claude', 'anthropic-oauth'), makeModel('deepseek', 'custom')])
    mockIsAllowed.mockResolvedValue(true)
    const emit = vi.fn()

    const result = await routeRequest({ ...request, model: 'claude' }, quotaRouter(['claude', 'deepseek'], { quotaLastResort: true }, [{ type: 'model-preference', enabled: true }]), undefined, emit)

    expect(result.models[0]!.model).toBe('claude')
    expect(emit.mock.calls.map((c: any) => c[0]).find((e: any) => e.message === 'router:quota-model')).toBeUndefined()
  })

  it('a quota model named by its upstream name (no connection prefix) is not demoted either (ROUT-1029)', async () => {
    mockModels([{ ...makeModel('anthropic-oauth/claude-sonnet-5-5', 'anthropic-oauth'), upstreamModelId: 'claude-sonnet-5-5' }, makeModel('deepseek', 'custom')])
    mockIsAllowed.mockResolvedValue(true)
    const emit = vi.fn()

    const result = await routeRequest({ ...request, model: 'claude-sonnet-5-5' }, quotaRouter(['anthropic-oauth/claude-sonnet-5-5', 'deepseek'], { quotaLastResort: true }, [{ type: 'model-preference', enabled: true }]), undefined, emit)

    expect(result.models[0]!.model).toBe('anthropic-oauth/claude-sonnet-5-5')
    expect(emit.mock.calls.map((c: any) => c[0]).find((e: any) => e.message === 'router:quota-model')).toBeUndefined()
  })

  it('a quota model that the request does not name is still demoted under the same policy', async () => {
    mockModels([makeModel('claude', 'anthropic-oauth'), makeModel('deepseek', 'custom')])
    mockIsAllowed.mockResolvedValue(true)
    const emit = vi.fn()

    const result = await routeRequest({ ...request, model: 'deepseek' }, quotaRouter(['claude', 'deepseek'], { quotaLastResort: true }, [{ type: 'model-preference', enabled: true }]), undefined, emit)

    expect(result.models[0]!.model).toBe('deepseek')
    expect(emit.mock.calls.map((c: any) => c[0]).find((e: any) => e.message === 'router:quota-model')?.details.model).toBe('claude')
  })

  it('when only quota models remain they are served, never removed', async () => {
    mockModels([makeModel('claude', 'anthropic-oauth'), makeModel('copilot', 'github-copilot')])
    mockIsAllowed.mockResolvedValue(true)

    const result = await routeRequest(request, quotaRouter(['claude', 'copilot'], { quotaLastResort: true }))

    expect(result.models.map(m => m.model).sort()).toEqual(['claude', 'copilot'])
  })

  it('traces router:quota-model with the model, its connection and the reason', async () => {
    mockModels([makeModel('claude', 'anthropic-oauth'), makeModel('deepseek', 'custom')])
    mockIsAllowed.mockResolvedValue(true)
    const emit = vi.fn()

    await routeRequest(request, quotaRouter(['claude', 'deepseek'], { quotaLastResort: true }), undefined, emit)

    const entry = emit.mock.calls.map((c: any) => c[0]).find((e: any) => e.message === 'router:quota-model')
    expect(entry?.details).toEqual({ model: 'claude', connection: 'conn-claude', reason: 'subscription' })
    const demotes = emit.mock.calls.map((c: any) => c[0]).find((e: any) => e.message === 'router:demotes')
    expect(demotes?.details.demoted).toEqual({ claude: ['quota-last-resort'] })
  })

  it('a connection with quotaBased false is pay-per-use even on a subscription provider', async () => {
    mockModels([makeModel('claude', 'anthropic-oauth'), makeModel('deepseek', 'custom')])
    mockIsAllowed.mockResolvedValue(true)
    const connections = [
      { id: 'conn-claude', providerId: 'anthropic-oauth', label: 'c', credentials: {}, enabled: true, quotaBased: false },
      { id: 'conn-deepseek', providerId: 'custom', label: 'd', credentials: {}, enabled: true },
    ]
    const { instances } = splitModelsIntoInstancesConnections([makeModel('claude', 'anthropic-oauth'), makeModel('deepseek', 'custom')])
    mockReadConfig.mockImplementation(async (key: string) => (key === 'connections' ? connections : key === 'instances' ? instances : []) as never)

    const emit = vi.fn()
    const result = await routeRequest(request, quotaRouter(['claude', 'deepseek'], { quotaLastResort: true }), undefined, emit)

    const messages = emit.mock.calls.map((c: any) => c[0].message)
    expect(messages).not.toContain('router:quota-model')
    expect(messages).not.toContain('router:demotes')
    expect(result.models.map(m => m.model).sort()).toEqual(['claude', 'deepseek'])
  })
})

describe('quota-throttle under quota last resort (ROUT-1349)', () => {
  const CHEAPEST = { type: 'cheapest', enabled: true }
  const THROTTLE = { type: 'quota-throttle', enabled: true }
  const quotaRouter = (modelIds: string[], policies: any[] = [CHEAPEST, THROTTLE]): RouterConfig => ({ ...makeRouter(modelIds, policies), quotaLastResort: true })
  const favour = (ids: string[]) => mockCheapestPolicy.mockResolvedValue({ routing: ids.map((model, i) => ({ model, point: 0.9 - i * 0.2 })) } as never)
  const throttle = (...ids: string[]) => vi.mocked(quotaThrottlePolicy).mockResolvedValue({ routing: [], demotes: ids } as never)
  const claude = () => makeModel('claude', 'anthropic-oauth')
  const copilot = () => makeModel('copilot', 'github-copilot')
  const deepseek = () => makeModel('deepseek', 'custom')
  // Two models of one subscription connection.
  const sameConnection = (extra: ModelConfig[] = []) => {
    const models = [makeModel('opus', 'anthropic-oauth'), makeModel('sonnet', 'anthropic-oauth'), ...extra]
    const { instances, connections } = splitModelsIntoInstancesConnections(models)
    const shared = instances.map(i => (i.connectionId === 'conn-sonnet' ? { ...i, connectionId: 'conn-opus' } : i))
    mockReadConfig.mockImplementation(async (key: string) => (key === 'connections' ? connections : key === 'instances' ? shared : []) as never)
  }
  const order = async (router: RouterConfig, req: any = request, emit?: (e: any) => void) => {
    mockIsAllowed.mockResolvedValue(true)
    return (await routeRequest(req, router, undefined, emit)).models.map(m => m.model)
  }

  it('a throttled quota model goes after the other quota model', async () => {
    mockModels([claude(), copilot()])
    favour(['claude', 'copilot'])
    throttle('claude')
    expect(await order(quotaRouter(['claude', 'copilot']))).toEqual(['copilot', 'claude'])
  })

  it('pay-per-use first, then the quota models, the throttled one last', async () => {
    mockModels([claude(), copilot(), deepseek()])
    favour(['claude', 'copilot', 'deepseek'])
    throttle('claude')
    expect(await order(quotaRouter(['claude', 'copilot', 'deepseek']))).toEqual(['deepseek', 'copilot', 'claude'])
  })

  it('all quota models throttled: same order as without the policy, nothing lost', async () => {
    mockModels([claude(), copilot()])
    favour(['claude', 'copilot'])
    throttle('claude', 'copilot')
    expect(await order(quotaRouter(['claude', 'copilot']))).toEqual(['claude', 'copilot'])
  })

  it('with nothing in the kept group the throttled model is shown as demoted, in the result and in the recap', async () => {
    mockModels([claude(), copilot()])
    favour(['claude', 'copilot'])
    throttle('claude')
    const emit = vi.fn()
    await order(quotaRouter(['claude', 'copilot']), request, emit)
    const entry = (message: string) => emit.mock.calls.map((c: any) => c[0]).find((e: any) => e.message === message).details
    for (const message of ['router:result', 'router:recap']) {
      expect(entry(message).final.map((f: any) => [f.model, f.demoted ?? false])).toEqual([['copilot', false], ['claude', true]])
    }
  })

  it('a model demoted by health stays behind the throttled one', async () => {
    mockModels([claude(), copilot(), makeModel('codex', 'openai-oauth')])
    favour(['codex', 'claude', 'copilot'])
    mockHealthPolicy.mockResolvedValue({ routing: [], demotes: ['codex'] } as never)
    throttle('claude')
    expect(await order(quotaRouter(['codex', 'claude', 'copilot'], [CHEAPEST, THROTTLE, { type: 'health', enabled: true }]))).toEqual(['copilot', 'claude', 'codex'])
  })

  it('another demotion does not stop a quota model from being the alternative (quota-reserve)', async () => {
    mockModels([claude(), copilot()])
    favour(['claude', 'copilot'])
    throttle('claude')
    vi.mocked(quotaReservePolicy).mockResolvedValue({ routing: [], demotes: ['copilot'] } as never)
    expect(await order(quotaRouter(['claude', 'copilot'], [CHEAPEST, THROTTLE, { type: 'quota-reserve', enabled: true }]))).toEqual(['copilot', 'claude'])
  })

  it('quota-reserve alone keeps the order of today', async () => {
    mockModels([claude(), copilot()])
    favour(['claude', 'copilot'])
    vi.mocked(quotaReservePolicy).mockResolvedValue({ routing: [], demotes: ['claude'] } as never)
    expect(await order(quotaRouter(['claude', 'copilot'], [CHEAPEST, { type: 'quota-reserve', enabled: true }]))).toEqual(['claude', 'copilot'])
  })

  it('two models of one connection, one not admitted, no other quota connection: order of today', async () => {
    sameConnection()
    favour(['opus', 'sonnet'])
    throttle('opus')
    expect(await order(quotaRouter(['opus', 'sonnet']))).toEqual(['opus', 'sonnet'])
  })

  it('the same two models plus another quota connection: the one not admitted goes after both', async () => {
    sameConnection([copilot()])
    favour(['opus', 'sonnet', 'copilot'])
    throttle('opus')
    expect(await order(quotaRouter(['opus', 'sonnet', 'copilot']))).toEqual(['sonnet', 'copilot', 'opus'])
  })

  it('no quota alternative: a demoted pay-per-use model changes nothing', async () => {
    mockModels([claude(), deepseek()])
    favour(['claude', 'deepseek'])
    throttle('claude')
    mockFairnessPolicy.mockResolvedValue({ routing: [], demotes: ['deepseek'] } as never)
    expect(await order(quotaRouter(['claude', 'deepseek'], [CHEAPEST, THROTTLE, { type: 'fairness', enabled: true }]))).toEqual(['claude', 'deepseek'])
  })

  it('a throttled model the client names keeps the order of today', async () => {
    mockModels([claude(), copilot()])
    favour(['claude', 'copilot'])
    throttle('claude')
    expect(await order(quotaRouter(['claude', 'copilot']), { ...request, model: 'claude' })).toEqual(['claude', 'copilot'])
  })
})
