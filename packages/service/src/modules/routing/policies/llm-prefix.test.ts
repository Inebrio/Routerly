import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'

const { anthropicCreate, openaiCreate } = vi.hoisted(() => {
  const anthropicCreate = vi.fn(); const openaiCreate = vi.fn()
  return { anthropicCreate, openaiCreate }
})
vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn().mockImplementation(function (this: any) {
    this.messages = { create: (...a: unknown[]) => { const p = Promise.resolve(anthropicCreate(...a)); return Object.assign(p, { withResponse: async () => ({ data: await p, response: { headers: new Headers() } }) }) } }
  }),
}))
vi.mock('openai', () => ({ default: class { chat = { completions: { create: (...a: unknown[]) => { const p = Promise.resolve(openaiCreate(...a)); return Object.assign(p, { withResponse: async () => ({ data: await p, response: { headers: new Headers() } }) }) } } } } }))
vi.mock('../../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../../reverse-proxy/execute.js', () => ({ llmChat: vi.fn(), BudgetExceededError: class extends Error {} }))
vi.mock('../routingMemoryStore.js', () => ({ getRoutingHistory: vi.fn(() => []) }))
vi.mock('../../budget/budget.js', () => ({ getLimitUsageSnapshot: vi.fn(async () => []) }))

import { llmPolicy } from './llm.js'
import { attachConversationTurn } from '../conversationCache.js'
import { readConfig } from '../../config/loader.js'
import { llmChat } from '../../reverse-proxy/execute.js'
import { getLimitUsageSnapshot } from '../../budget/budget.js'
import { AnthropicAdapter } from '../../provider/anthropic.js'
import { OpenAIAdapter } from '../../provider/openai.js'
import { BedrockAdapter } from '../../provider/bedrock.js'
import { splitModelsIntoInstancesConnections } from '../../../test-support/effective-models.js'
import type { ModelConfig, RouterConfig } from '@routerly/shared'
import type { PolicyInput } from './types.js'

afterEach(() => { vi.clearAllMocks() })

const haikuRouter = { id: 'router-haiku', name: 'RH', provider: 'anthropic', endpoint: 'https://api.anthropic.com', apiKey: 'k', cost: { inputPerMillion: 1, outputPerMillion: 5 } } as ModelConfig
const gptRouter = { id: 'router-gpt', name: 'RG', provider: 'openai', endpoint: 'https://api.openai.com/v1', apiKey: 'k', cost: { inputPerMillion: 1, outputPerMillion: 3 } } as ModelConfig
const sonnet = { id: 'sonnet', name: 'S', provider: 'anthropic', endpoint: 'https://api.anthropic.com', cost: { inputPerMillion: 3, outputPerMillion: 15, cachePerMillion: 0.3, cacheWritePerMillion: 3.75 } } as ModelConfig
const haiku = { id: 'haiku', name: 'H', provider: 'anthropic', endpoint: 'https://api.anthropic.com', cost: { inputPerMillion: 0.3, outputPerMillion: 1.5, cachePerMillion: 0.03, cacheWritePerMillion: 0.375 } } as ModelConfig
const router: RouterConfig = { id: 'r1', name: 'T', tokens: [], members: [], models: [] }
const answer = { choices: [{ message: { content: JSON.stringify({ routing: [{ model: 'sonnet', point: 0.5 }, { model: 'haiku', point: 0.5 }] }) } }] }

/** A real Claude Code request with a cache_control of the client's own on its system. */
function claudeCodeRequest(): any {
  const [first] = JSON.parse(readFileSync(new URL('../../provider/claude-code-requests.fixture.json', import.meta.url), 'utf-8'))
  first.system[first.system.length - 1].cache_control = { type: 'ephemeral' }
  return first
}

async function routingCall(over: Partial<PolicyInput>, request: any, ageMs?: number): Promise<any[]> {
  const { instances, connections } = splitModelsIntoInstancesConnections([haikuRouter, gptRouter, sonnet, haiku])
  vi.mocked(readConfig).mockImplementation((async (k: string) => k === 'connections' ? connections : k === 'instances' ? instances : k === 'routers' ? [router] : []) as never)
  vi.mocked(llmChat).mockResolvedValue(answer as never)
  if (ageMs !== undefined) attachConversationTurn(request, { storeSlot: 's', inputsKey: 'k', ttlMs: 300_000, cached: [{ model: 'sonnet', contextTokens: 50_000, ts: Date.now() - ageMs }] })
  await llmPolicy({ request, candidates: [{ model: sonnet, prompt: 'hard code' }, { model: haiku }], config: { routingModelId: 'router-haiku' }, routerId: 'r1', ...over } as PolicyInput)
  return vi.mocked(llmChat).mock.calls.map(c => c[0])
}
const count = (v: unknown) => JSON.stringify(v).split('"cache_control"').length - 1

describe('llm routing call: stable prefix (ROUT-1299)', () => {
  it('system is byte for byte the same with different limits and cache ages', async () => {
    const a = (await routingCall({ inertia: { config: {} } }, claudeCodeRequest(), 30_000))[0]
    vi.clearAllMocks()
    vi.mocked(getLimitUsageSnapshot).mockResolvedValue([{ metric: 'cost', window: 'daily', value: 10, current: 7, remaining: 3 }] as never)
    const b = (await routingCall({ inertia: { config: {} } }, claudeCodeRequest(), 200_000))[0]
    vi.mocked(getLimitUsageSnapshot).mockResolvedValue([] as never)
    expect(b.messages[0].content).toBe(a.messages[0].content)
    const stateA = a.messages[1].content[1].text, stateB = b.messages[1].content[1].text
    expect(stateA).toContain('cache_age_seconds: 30')
    expect(stateB).toContain('cache_age_seconds: 200')
    expect(stateB).toContain('remaining: 3')
    expect(a.messages[0].content).not.toMatch(/remaining:|cache_age_seconds/)
  })

  it('Anthropic routing model: client system block first with the only marker, then state, then request', async () => {
    const [req] = await routingCall({ inertia: { config: {} } }, claudeCodeRequest(), 30_000)
    const blocks = req.messages[1].content
    expect(blocks).toHaveLength(3)
    expect(blocks[0].text).toContain('<system_prompt>\nsystem block 1')
    expect(blocks[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(blocks[1].text).toContain('<current_state>')
    expect(blocks[2].text).toContain('<request_to_route>')
    expect(count(req)).toBe(1)
    anthropicCreate.mockResolvedValue({ id: 'm', model: 'x', content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })
    await new AnthropicAdapter().chatCompletion(req, haikuRouter)
    const sent = anthropicCreate.mock.calls[0]![0]
    expect(count(sent)).toBe(1)
    expect(sent.messages[0].content[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(count(sent.system)).toBe(0)
  })

  it('empty client system: no block and no marker (the adapter places its automatic ones)', async () => {
    const [req] = await routingCall({}, { model: 'auto', messages: [{ role: 'user', content: 'hi' }] })
    expect(req.messages[1].content).toHaveLength(1)
    expect(count(req)).toBe(0)
  })

  it('OpenAI routing model and reserve: no cache_control in the outgoing body, same text', async () => {
    const anth = (await routingCall({}, claudeCodeRequest()))[0]
    vi.clearAllMocks()
    const [req] = await routingCall({ config: { routingModelId: 'router-gpt' } }, claudeCodeRequest())
    expect(count(req)).toBe(0)
    expect(req.messages[0].content).toBe(anth.messages[0].content)
    expect(typeof req.messages[1].content).toBe('string')
    expect(req.messages[1].content).toBe(anth.messages[1].content.map((b: any) => b.text).join('\n\n'))
    openaiCreate.mockResolvedValue({ id: 'c', choices: [{ index: 0, message: { role: 'assistant', content: '{}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
    await new OpenAIAdapter().chatCompletion(req, gptRouter)
    expect(count(openaiCreate.mock.calls[0]![0])).toBe(0)
  })

  it('reserve on Anthropic after an OpenAI main model gets the marker', async () => {
    const calls = await (async () => {
      const { instances, connections } = splitModelsIntoInstancesConnections([haikuRouter, gptRouter, sonnet, haiku])
      vi.mocked(readConfig).mockImplementation((async (k: string) => k === 'connections' ? connections : k === 'instances' ? instances : k === 'routers' ? [router] : []) as never)
      vi.mocked(llmChat).mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(answer as never)
      await llmPolicy({ request: claudeCodeRequest(), candidates: [{ model: sonnet }, { model: haiku }], config: { routingModelId: 'router-gpt', fallbackModelIds: ['router-haiku'] }, routerId: 'r1' } as PolicyInput)
      return vi.mocked(llmChat).mock.calls.map(c => c[0])
    })()
    expect(calls).toHaveLength(2)
    expect(count(calls[0])).toBe(0)
    expect(count(calls[1])).toBe(1)
  })

  // Several adapters (Bedrock, ChatGPT web) send an array content as JSON text: every non-Anthropic provider gets one string.
  it.each(['openai', 'openai-oauth', 'github-copilot', 'openai-web', 'gemini', 'ollama', 'ollama-cloud', 'custom', 'azure-openai', 'bedrock', 'vertex'])(
    'routing model on %s: one plain string, no cache_control, same text as the Anthropic blocks',
    async provider => {
      const anth = (await routingCall({}, claudeCodeRequest()))[0]
      vi.clearAllMocks()
      const other = { ...gptRouter, id: 'router-other', provider } as ModelConfig
      const { instances, connections } = splitModelsIntoInstancesConnections([other, haikuRouter, sonnet, haiku])
      vi.mocked(readConfig).mockImplementation((async (k: string) => k === 'connections' ? connections : k === 'instances' ? instances : k === 'routers' ? [router] : []) as never)
      vi.mocked(llmChat).mockResolvedValue(answer as never)
      await llmPolicy({ request: claudeCodeRequest(), candidates: [{ model: sonnet, prompt: 'hard code' }, { model: haiku }], config: { routingModelId: 'router-other' }, routerId: 'r1' } as PolicyInput)
      const req = vi.mocked(llmChat).mock.calls[0]![0] as any
      expect(typeof req.messages[1].content).toBe('string')
      expect(count(req)).toBe(0)
      expect(req.messages[1].content).toBe(anth.messages[1].content.map((b: any) => b.text).join('\n\n'))
    },
  )

  it('Bedrock outgoing body carries the plain text, not the JSON of blocks', async () => {
    const [req] = await routingCall({ config: { routingModelId: 'router-gpt' } }, claudeCodeRequest())
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ output: { message: { content: [{ text: '{}' }] } }, stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }) })
    vi.stubGlobal('fetch', fetchMock)
    const model = { id: 'bedrock/x', name: 'B', provider: 'bedrock', endpoint: '', cost: { inputPerMillion: 1, outputPerMillion: 1 }, awsAccessKeyId: 'AKIAIOSFODNN7EXAMPLE', awsSecretAccessKey: 'secret', awsRegion: 'us-east-1' } as ModelConfig
    await new BedrockAdapter().chatCompletion(req, model)
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body)
    const text = body.messages[0].content[0].text as string
    expect(text).toContain('<system_prompt>\nsystem block 1')
    expect(text).toContain('<request_to_route>')
    expect(text).not.toContain('"type":"text"')
    expect(text).not.toContain('\\n')
    vi.unstubAllGlobals()
  })
})
