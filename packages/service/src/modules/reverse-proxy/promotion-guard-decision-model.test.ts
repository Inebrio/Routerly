import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventBus, ProcessorRegistry, ServiceContainer } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'

// ROUT-1051 (test return D1): on a router that inhibits costlier models, a chat-completions request for sonnet
// produced a usage record for opus in the same trace as the sonnet attempt. Only the network leaf is stubbed:
// `routing.prepare` with the promotion guard, the llm routing policy and the attempt loop run for real.
vi.mock('./execute.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./execute.js')>()
  return { ...actual, llmChat: vi.fn(), llmStream: vi.fn() }
})

import { openaiAttempt, openaiUpstream } from './lanes/openai.js'
import { llmChat } from './execute.js'
import { runProxy, setProxyPipeline } from './run.js'
import type { ProxyContext } from './context.js'
import { routingModule } from '../routing/index.js'
import { writeConfig } from '../config/loader.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ChatCompletionResponse, ModelConfig, RouterConfig, TraceEntry } from '@routerly/shared'

const mockLlmChat = vi.mocked(llmChat)
afterEach(() => vi.clearAllMocks())

const model = (name: string, perMillion: number): ModelConfig => ({
  id: `${randomUUID()}/${name}`, name, provider: 'openai', endpoint: 'https://api.openai.com/v1',
  cost: { inputPerMillion: perMillion, outputPerMillion: perMillion },
})
const answer = (m: ModelConfig, content: string) => ({
  id: 'x', object: 'chat.completion', created: 0, model: m.id,
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
} as ChatCompletionResponse)

async function run(inhibitCostlierModels: boolean) {
  const haiku = model('haiku', 1), sonnet = model('sonnet', 3), opus = model('opus', 15)
  // The decision model of the llm policy is the costlier opus, and it scores opus first.
  const router: RouterConfig = {
    id: `r-${randomUUID()}`, name: 'r', tokens: [], members: [], inhibitCostlierModels,
    models: [{ modelId: haiku.id }, { modelId: sonnet.id }, { modelId: opus.id }],
    policies: [{ type: 'llm', enabled: true, config: { routingModelId: opus.id } }],
  }
  const { instances, connections } = splitModelsIntoInstancesConnections([haiku, sonnet, opus])
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  await writeConfig('routers', [router])
  const pipeline = new ProcessorRegistry<ProxyContext>()
  const container = new ServiceContainer()
  container.register(PROXY_PIPELINE, pipeline)
  await routingModule.register({ container, events: new EventBus() })
  pipeline.contribute(openaiUpstream)
  pipeline.contribute(openaiAttempt)
  setProxyPipeline(pipeline)
  mockLlmChat.mockImplementation(async (_req, m, ctx) => ctx.callType === 'routing'
    ? answer(m, JSON.stringify({ routing: [{ model: opus.id, point: 0.95 }, { model: sonnet.id, point: 0.6 }, { model: haiku.id, point: 0.1 }] }))
    : answer(m, 'hi'))
  const trace: TraceEntry[] = []
  const body = { model: sonnet.id, messages: [{ role: 'user', content: 'hi' }] }
  const ctx = {
    protocol: 'openai', log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, router, routerId: router.id,
    traceId: `t-${router.id}`, original: body, request: { ...body }, stream: false, passthrough: false, emit: (e: TraceEntry) => trace.push(e),
  } as unknown as ProxyContext
  await runProxy(pipeline, ctx)
  const calls = mockLlmChat.mock.calls.map((c) => ({ model: c[1].id, callType: c[2].callType }))
  return { sonnet, opus, trace, calls }
}

describe('promotion guard with a costlier decision model (ROUT-1051, D1)', () => {
  it('serves the requested sonnet; opus only answers the routing question, as a routing call', async () => {
    const { sonnet, opus, trace, calls } = await run(true)
    expect(calls.filter((c) => c.callType !== 'routing').map((c) => c.model)).toEqual([sonnet.id])
    // The opus call is the llm policy asking its decision model: billed as routing, never the answer.
    expect(calls.filter((c) => c.callType === 'routing').map((c) => c.model)).toEqual([opus.id])
    expect(trace.find((e) => e.message === 'router:promotion-guard')).toMatchObject({ details: { excluded: [{ model: opus.id, price: 15 }] } })
  })

  it('without the inhibition the same policy promotes to opus', async () => {
    const { opus, calls } = await run(false)
    expect(calls.filter((c) => c.callType !== 'routing').map((c) => c.model)).toEqual([opus.id])
  })
})
