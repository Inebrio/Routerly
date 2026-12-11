import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../../reverse-proxy/execute.js', () => ({
  llmChat: vi.fn(),
  BudgetExceededError: class BudgetExceededError extends Error {},
}))
vi.mock('../routingMemoryStore.js', () => ({ getRoutingHistory: vi.fn(() => []) }))
vi.mock('../../budget/budget.js', () => ({ getLimitUsageSnapshot: vi.fn(async () => []) }))

import { llmPolicy } from './llm.js'
import { inertiaScores, inertiaSettings, rewriteCostOf } from './inertia.js'
import { attachConversationTurn } from '../conversationCache.js'
import { readConfig } from '../../config/loader.js'
import { llmChat } from '../../reverse-proxy/execute.js'
import { splitModelsIntoInstancesConnections } from '../../../test-support/effective-models.js'
import type { ModelConfig, RouterConfig } from '@routerly/shared'
import type { PolicyInput } from './types.js'

afterEach(() => { vi.clearAllMocks() })

const routingModel = { id: 'router-model', name: 'R', provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 3 } } as ModelConfig
const sonnet = { id: 'sonnet', name: 'S', provider: 'anthropic', endpoint: 'https://api.anthropic.com', cost: { inputPerMillion: 3, outputPerMillion: 15, cachePerMillion: 0.3, cacheWritePerMillion: 3.75 } } as ModelConfig
const haiku = { id: 'haiku', name: 'H', provider: 'anthropic', endpoint: 'https://api.anthropic.com', cost: { inputPerMillion: 0.3, outputPerMillion: 1.5, cachePerMillion: 0.03, cacheWritePerMillion: 0.375 } } as ModelConfig
const router: RouterConfig = { id: 'r1', name: 'T', tokens: [], members: [], models: [] }

function setup() {
  const { instances, connections } = splitModelsIntoInstancesConnections([routingModel, sonnet, haiku])
  vi.mocked(readConfig).mockImplementation((async (k: string) => k === 'connections' ? connections : k === 'instances' ? instances : k === 'routers' ? [router] : []) as never)
  vi.mocked(llmChat).mockResolvedValue({ choices: [{ message: { content: JSON.stringify({ routing: [{ model: 'sonnet', point: 0.5 }, { model: 'haiku', point: 0.5 }] }) } }] } as never)
}

async function systemPromptFor(over: Partial<PolicyInput>, ageMs = 60_000, context = 50_000): Promise<{ system: string; user: string; emitted: string[] }> {
  setup()
  const request = { model: 'auto', messages: [{ role: 'user', content: 'next task' }] }
  attachConversationTurn(request, { storeSlot: 's', inputsKey: 'k', ttlMs: 300_000, cached: [{ model: 'sonnet', contextTokens: context, ts: Date.now() - ageMs }] })
  const emitted: string[] = []
  await llmPolicy({ request, candidates: [{ model: sonnet }, { model: haiku }], config: { routingModelId: 'router-model' }, routerId: 'r1', emit: e => emitted.push(e.message), ...over } as PolicyInput)
  const messages = (vi.mocked(llmChat).mock.calls[0]![0] as any).messages
  return { system: messages[0].content as string, user: typeof messages[1].content === 'string' ? messages[1].content : messages[1].content.map((b: any) => b.text).join(''), emitted }
}

describe('llm policy conversation_cache block (ROUT-1202)', () => {
  it('inertia on and a valid cache: the block names the model, age, context and rewrite costs, with the rule', async () => {
    const { user: system, emitted } = await systemPromptFor({ inertia: { config: {} } })
    expect(system).toContain('conversation_cache:')
    expect(system).toContain('model_in_use: "sonnet"')
    expect(system).toContain('cache_age_seconds: 60')
    expect(system).toContain('context_tokens: 50000')
    expect(system).toContain('Stay on the current model; switch only when the gain is clear.')
    expect(emitted).toContain('llm-policy:conversation-cache')
  })

  it('no inertia, expired cache, or an accessory call: the prompt is byte for byte the same', async () => {
    const base = (await systemPromptFor({})).user
    vi.clearAllMocks()
    expect((await systemPromptFor({ inertia: { config: {} } }, 10 * 60_000)).user).toBe(base)
    vi.clearAllMocks()
    expect((await systemPromptFor({ inertia: { config: {} }, auxiliary: 'title' as never })).user).not.toContain('conversation_cache')
    vi.clearAllMocks()
    expect((await systemPromptFor({ inertia: { config: {} } }, 60_000, 0)).user).toBe(base)
    expect(base).not.toContain('conversation_cache')
  })

  it('the rewrite cost in the prompt is the one of the inertia policy', async () => {
    const { user: system } = await systemPromptFor({ inertia: { config: {} } })
    const expected = rewriteCostOf(haiku, 50_000)!
    expect(system).toContain(`"haiku": ${+expected.toFixed(6)}`)
    const scores = inertiaScores({ models: [sonnet, haiku], turn: { storeSlot: 's', inputsKey: 'k', ttlMs: 300_000, cached: [{ model: 'sonnet', contextTokens: 50_000, ts: Date.now() }] }, request: {}, settings: inertiaSettings({}) })
    expect(scores.routing.find(e => e.model === 'haiku')!.detail!.rewriteCost).toBe(+expected.toFixed(6))
  })
})
