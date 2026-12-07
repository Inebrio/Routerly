import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../../reverse-proxy/execute.js', () => ({
  llmChat: vi.fn(),
  BudgetExceededError: class BudgetExceededError extends Error {
    constructor(msg = 'budget') { super(msg); this.name = 'BudgetExceededError' }
  },
}))
vi.mock('../routingMemoryStore.js', () => ({ getRoutingHistory: vi.fn() }))
vi.mock('../../budget/budget.js', () => ({ getLimitUsageSnapshot: vi.fn().mockResolvedValue([]) }))

import { llmPolicy, LlmPolicyUnavailableError } from './llm.js'
import { llmRoutingModels } from '../llm-routing-models.js'
import { readConfig } from '../../config/loader.js'
import { llmChat, BudgetExceededError } from '../../reverse-proxy/execute.js'
import { splitModelsIntoInstancesConnections } from '../../../test-support/effective-models.js'
import type { PolicyInput } from './types.js'
import type { ModelConfig, RouterConfig } from '@routerly/shared'

const mockReadConfig = vi.mocked(readConfig)
const mockLlmChat = vi.mocked(llmChat)

function mockModelsAndRouters(models: ModelConfig[], routers: RouterConfig[]): void {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  mockReadConfig.mockImplementation(async (key: string) => {
    if (key === 'connections') return connections as never
    if (key === 'instances') return instances as never
    if (key === 'routers') return routers as never
    return [] as never
  })
}

afterEach(() => { vi.clearAllMocks() })

const mainModel: ModelConfig = { id: 'main', name: 'Main', provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 3 } }
const reserveModel: ModelConfig = { id: 'reserve', name: 'Reserve', provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 3 } }
const thirdModel: ModelConfig = { id: 'third', name: 'Third', provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 3 } }
const candidateA: ModelConfig = { id: 'candidate-a', name: 'A', provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 3 } }
const candidateB: ModelConfig = { id: 'candidate-b', name: 'B', provider: 'anthropic', endpoint: 'https://api.anthropic.com', cost: { inputPerMillion: 5, outputPerMillion: 15 } }
const ALL_MODELS = [mainModel, reserveModel, thirdModel, candidateA, candidateB]

const baseRouter: RouterConfig = { id: 'proj-1', name: 'Test', tokens: [], members: [], models: [] }

function input(config: unknown, router: Partial<RouterConfig> = {}): PolicyInput {
  mockModelsAndRouters(ALL_MODELS, [{ ...baseRouter, ...router }])
  return {
    request: { model: 'auto', messages: [{ role: 'user', content: 'What is 2+2?' }] },
    candidates: [{ model: candidateA }, { model: candidateB }],
    config,
    routerId: 'proj-1',
  } as unknown as PolicyInput
}

const good = (model: string) => ({ choices: [{ message: { content: JSON.stringify({ routing: [{ model, point: 0.9 }] }) } }] })
const notJson = { choices: [{ message: { content: 'I think candidate-a is best.' } }] }
const noCandidate = { choices: [{ message: { content: JSON.stringify({ routing: [{ model: 'someone-else', point: 0.9 }] }) } }] }

/** A call that never answers and rejects when its signal aborts, as a slow upstream does. */
const hangUntilAborted = (): void => {
  mockLlmChat.mockImplementationOnce((_req, _model, ctx) => new Promise((_resolve, reject) => {
    ctx.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  }) as never)
}

describe('llm policy: reserves (ROUT-1118)', () => {
  it('a 429 on the main model hands the scoring to the first reserve', async () => {
    mockLlmChat
      .mockRejectedValueOnce(new Error('429 Too Many Requests'))
      .mockResolvedValueOnce(good('candidate-a') as never)
    const emit = vi.fn()
    const out = await llmPolicy(input({ routingModelId: 'main', fallbackModelIds: ['reserve'] }) as never)
    expect(out.routing.map(r => r.model)).toEqual(['candidate-a'])
    expect(mockLlmChat).toHaveBeenCalledTimes(2)
    expect(mockLlmChat.mock.calls[1]?.[0].model).toBe('reserve')
  })

  it('a non-JSON answer on the main model is not repaired there: the reserve answers', async () => {
    mockLlmChat
      .mockResolvedValueOnce(notJson as never)
      .mockResolvedValueOnce(good('candidate-a') as never)
    const out = await llmPolicy(input({ routingModelId: 'main', fallbackModelIds: ['reserve'] }) as never)
    expect(out.routing[0]?.model).toBe('candidate-a')
    // main + reserve only: no repair call on the main model (repair runs on the last model of the chain)
    expect(mockLlmChat).toHaveBeenCalledTimes(2)
  })

  it('an answer that names no candidate is unusable and the reserve takes over', async () => {
    mockLlmChat
      .mockResolvedValueOnce(noCandidate as never)
      .mockResolvedValueOnce(good('candidate-b') as never)
    const out = await llmPolicy(input({ routingModelId: 'main', fallbackModelIds: ['reserve'] }) as never)
    expect(out.routing.map(r => r.model)).toEqual(['candidate-b'])
  })

  it('a partial answer keeps the valid entries and drops the foreign ones', async () => {
    mockLlmChat.mockResolvedValueOnce({ choices: [{ message: { content: JSON.stringify({ routing: [
      { model: 'candidate-a', point: 0.8 }, { model: 'someone-else', point: 0.9 },
    ] }) } }] } as never)
    const out = await llmPolicy(input({ routingModelId: 'main' }) as never)
    expect(out.routing).toEqual([{ model: 'candidate-a', point: 0.8 }])
  })

  it('repairs the answer of the last model of the chain when it is not JSON', async () => {
    mockLlmChat
      .mockRejectedValueOnce(new Error('500'))
      .mockResolvedValueOnce(notJson as never)
      .mockResolvedValueOnce(good('candidate-a') as never)
    const out = await llmPolicy(input({ routingModelId: 'main', fallbackModelIds: ['reserve'] }) as never)
    expect(out.routing[0]?.model).toBe('candidate-a')
    expect(mockLlmChat).toHaveBeenCalledTimes(3)
  })

  it('when every model fails the error lists each attempt with its reason and emits llm-policy:unavailable', async () => {
    mockLlmChat
      .mockRejectedValueOnce(new Error('429 main'))
      .mockRejectedValueOnce(new BudgetExceededError('reserve'))
      .mockResolvedValueOnce(notJson as never)
    const emit = vi.fn()
    let caught: unknown
    await llmPolicy({ ...input({ routingModelId: 'main', fallbackModelIds: ['reserve', 'third'] }), emit } as never)
      .catch((e: unknown) => { caught = e })
    expect(caught).toBeInstanceOf(LlmPolicyUnavailableError)
    const err = caught as LlmPolicyUnavailableError
    expect(err.attempts.map(a => [a.model, a.status, a.code])).toEqual([
      ['main', 'failed', 'upstream_error'],
      ['reserve', 'skipped', 'budget_exhausted'],
      ['third', 'failed', 'unusable_answer'],
    ])
    expect(err.message).toContain('main (upstream_error: 429 main)')
    expect(err.message).toContain('reserve (budget_exhausted)')
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      message: 'llm-policy:skip',
      details: { modelId: 'reserve', reason: 'budget exhausted' },
    }))
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ message: 'llm-policy:unavailable' }))
  })

  it('a main model that does not answer in time is aborted and the reserve answers within the budget', async () => {
    hangUntilAborted()
    mockLlmChat.mockResolvedValueOnce(good('candidate-a') as never)
    const started = Date.now()
    const out = await llmPolicy(input({ routingModelId: 'main', fallbackModelIds: ['reserve'], timeoutMs: 1000 }) as never)
    expect(out.routing[0]?.model).toBe('candidate-a')
    // two models share 1000 ms: the main one gets 500 ms, the reserve the rest
    expect(Date.now() - started).toBeLessThan(1000)
    expect(mockLlmChat.mock.calls[0]?.[2].signal).toBeDefined()
  })

  it('the reserve that answers records its position (routingReserve 1) in the call context', async () => {
    mockLlmChat
      .mockRejectedValueOnce(new Error('500'))
      .mockResolvedValueOnce(good('candidate-a') as never)
    await llmPolicy(input({ routingModelId: 'main', fallbackModelIds: ['reserve'] }) as never)
    expect(mockLlmChat.mock.calls[0]?.[2].routingReserve).toBeUndefined()
    expect(mockLlmChat.mock.calls[1]?.[2].routingReserve).toBe(1)
  })

  it('emits llm-policy:result with the attempts when a reserve serves', async () => {
    mockLlmChat
      .mockRejectedValueOnce(new Error('500'))
      .mockResolvedValueOnce(good('candidate-a') as never)
    const emit = vi.fn()
    await llmPolicy({ ...input({ routingModelId: 'main', fallbackModelIds: ['reserve'] }), emit } as never)
    const result = emit.mock.calls.map(c => c[0]).find(e => e.message === 'llm-policy:result')
    expect(result.details.model).toBe('reserve')
    expect(result.details.reserve).toBe(1)
    expect(result.details.attempts.map((a: { status: string }) => a.status)).toEqual(['failed', 'ok'])
    // no prompt text in the trace
    expect(JSON.stringify(result)).not.toContain('What is 2+2?')
  })

  it('an unknown reserve is skipped with not_found and the next one answers', async () => {
    mockLlmChat.mockResolvedValueOnce(good('candidate-a') as never)
    const out = await llmPolicy(input({ routingModelId: 'missing', fallbackModelIds: ['reserve'] }) as never)
    expect(out.routing[0]?.model).toBe('candidate-a')
    expect(mockLlmChat).toHaveBeenCalledTimes(1)
  })
})

describe('llm policy: one precedence (ROUT-1118)', () => {
  it('the policy model wins over the router model', async () => {
    mockLlmChat.mockResolvedValueOnce(good('candidate-a') as never)
    await llmPolicy(input({ routingModelId: 'reserve' }, { routingModelId: 'main' }) as never)
    expect(mockLlmChat.mock.calls[0]?.[0].model).toBe('reserve')
  })

  it('without a policy model the router model is used, with the router reserves', async () => {
    mockLlmChat
      .mockRejectedValueOnce(new Error('500'))
      .mockResolvedValueOnce(good('candidate-a') as never)
    await llmPolicy(input({}, { routingModelId: 'main', fallbackRoutingModelIds: ['reserve'] }) as never)
    expect(mockLlmChat.mock.calls.map(c => c[0].model)).toEqual(['main', 'reserve'])
  })

  it('the policy reserves replace the router reserves, an empty list means none', async () => {
    mockLlmChat.mockRejectedValueOnce(new Error('500'))
    await expect(llmPolicy(input({ routingModelId: 'main', fallbackModelIds: [] }, { routingModelId: 'main', fallbackRoutingModelIds: ['reserve'] }) as never)).rejects.toThrow('all models failed')
    expect(mockLlmChat).toHaveBeenCalledTimes(1)
  })

  it('throws when neither the policy nor the router names a routing model', async () => {
    await expect(llmPolicy(input({}, {}) as never)).rejects.toThrow('routingModelId not configured')
  })
})

describe('llmRoutingModels', () => {
  it('reports the policy as source when it names its own model, the router otherwise', () => {
    expect(llmRoutingModels({ routingModelId: 'p' }, { routingModelId: 'r' })).toEqual({ model: 'p', fallbackModelIds: [], timeoutMs: undefined, source: 'policy' })
    expect(llmRoutingModels({}, { routingModelId: 'r', fallbackRoutingModelIds: ['f'] })).toEqual({ model: 'r', fallbackModelIds: ['f'], timeoutMs: undefined, source: 'router' })
  })

  it('treats an empty model id as absent and keeps an explicit empty reserve list', () => {
    expect(llmRoutingModels({ routingModelId: '' }, { routingModelId: 'r', fallbackRoutingModelIds: ['f'] })).toMatchObject({ model: 'r', source: 'router' })
    expect(llmRoutingModels({ fallbackModelIds: [] }, { fallbackRoutingModelIds: ['f'] }).fallbackModelIds).toEqual([])
  })

  it('never lists the main model among its reserves and lists each reserve once, so what is exposed is what runs', () => {
    expect(llmRoutingModels({ routingModelId: 'm', fallbackModelIds: ['m', 'f', 'f', 'g'] }, undefined).fallbackModelIds).toEqual(['f', 'g'])
    // Profile-bound case seen on the box: the router's reserve is the policy's main model.
    expect(llmRoutingModels({ routingModelId: 'res-ok' }, { routingModelId: 'r', fallbackRoutingModelIds: ['res-ok'] }).fallbackModelIds).toEqual([])
  })

  it('reads timeoutMs only when it is a number', () => {
    expect(llmRoutingModels({ timeoutMs: 2000 }, undefined).timeoutMs).toBe(2000)
    expect(llmRoutingModels({ timeoutMs: '2000' }, undefined).timeoutMs).toBeUndefined()
  })
})
