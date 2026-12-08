import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ProcessorRegistry, ServiceContainer, EventBus } from '../../core/index.js'
import { PROXY_PIPELINE, RESILIENCE_STORE } from '../../core/tokens.js'

// Orchestrator whose child routers are paused by a provider limit (ROUT-1089): the real routing.prepare (real
// routeRequest and resilience filter) runs for each child; only the network leaf llmChat is stubbed.
vi.mock('./execute.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./execute.js')>()
  return { ...actual, llmChat: vi.fn(), llmStream: vi.fn() }
})

import { openaiAttempt, openaiUpstream } from './lanes/openai.js'
import { llmChat } from './execute.js'
import { setProxyPipeline } from './run.js'
import type { ProxyContext } from './context.js'
import { writeConfig } from '../config/loader.js'
import { routingModule } from '../routing/index.js'
import { InMemoryResilienceStore } from '../resilience/store.js'
import { setResilienceStore } from '../resilience/index.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ChatCompletionResponse, ModelConfig, RouterConfig } from '@routerly/shared'

const mockLlmChat = vi.mocked(llmChat)
afterEach(() => { vi.clearAllMocks(); setResilienceStore(undefined) })

const model = (id: string): ModelConfig => ({ id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 2 } })
const router = (id: string, modelId: string): RouterConfig => ({ id, name: id, tokens: [], members: [], models: [{ modelId }] })
const response = (m: string): ChatCompletionResponse => ({
  id: `c-${m}`, object: 'chat.completion', created: 0, model: m,
  choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
})

async function setup(pausedHours: Array<number | null>) {
  const store = new InMemoryResilienceStore()
  setResilienceStore(store)
  const container = new ServiceContainer()
  const reg = new ProcessorRegistry<ProxyContext>()
  container.register(PROXY_PIPELINE, reg)
  container.register(RESILIENCE_STORE, store)
  await routingModule.register({ container, events: new EventBus() })
  reg.contribute(openaiUpstream)
  reg.contribute(openaiAttempt)
  setProxyPipeline(reg)

  const models = pausedHours.map(() => model(`m-${randomUUID()}`))
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  const routers = models.map((m) => router(`r-${randomUUID()}`, m.id))
  const orchestrator: RouterConfig = { id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', candidates: routers.map((r) => ({ routerId: r.id })), tokens: [], members: [], models: [] }
  await writeConfig('routers', [orchestrator, ...routers])
  pausedHours.forEach((h, i) => {
    if (h !== null) store.record({ level: 'connection', id: `conn-${models[i]!.id}` }, { category: 'quota', resetAt: Date.now() + h * 3_600_000, origin: 'provider', reason: 'provider-limit' })
  })
  const ctx = {
    protocol: 'openai', log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, router: orchestrator, routerId: orchestrator.id, traceId: `t-${orchestrator.id}`,
    original: { model: 'auto', messages: [{ role: 'user', content: 'hi' }] },
    request: { model: 'auto', messages: [{ role: 'user', content: 'hi' }] },
    stream: false, passthrough: false,
  } as unknown as ProxyContext
  return { ctx, models }
}

describe('orchestrator and declared provider pauses (ROUT-1089)', () => {
  it('every child router paused: 429 with retry-after at the first reset, the connections named, no upstream call, usage error row', async () => {
    const { ctx, models } = await setup([3, 1])
    await openaiAttempt.run(ctx)

    expect(mockLlmChat).not.toHaveBeenCalled()
    const result = ctx.result as { status: number; headers: Record<string, string>; body: { error: { message: string; code: string } } }
    expect(result.status).toBe(429)
    expect(Number(result.headers['retry-after'])).toBeGreaterThan(3500)
    expect(Number(result.headers['retry-after'])).toBeLessThanOrEqual(3600)
    expect(result.body.error.code).toBe('provider_limit_paused')
    expect(result.body.error.message).toContain(`"${models[0]!.id}"`)
    expect(result.body.error.message).toContain(`"${models[1]!.id}"`)
    expect(ctx.noModelsError).toBe('provider_limit_paused')
    expect(ctx.noModelsStatus).toBe(429)
  })

  it('a paused child and a free one: the free one serves, the paused one is never called, no usage error row', async () => {
    const { ctx, models } = await setup([3, null])
    mockLlmChat.mockResolvedValueOnce(response(models[1]!.id))
    await openaiAttempt.run(ctx)

    expect(ctx.result).toMatchObject({ kind: 'json' })
    expect(mockLlmChat.mock.calls.map((c) => (c[1] as ModelConfig).id)).toEqual([models[1]!.id])
    expect(ctx.noModelsError).toBeUndefined()
  })
})
