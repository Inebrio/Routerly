import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventBus, ProcessorRegistry, ServiceContainer } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'

// Only the network leaf is stubbed: the orchestrator candidate loop, the real `routing.prepare`
// of each candidate router and the attempt loop run for real.
vi.mock('./execute.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./execute.js')>()
  return { ...actual, llmChat: vi.fn(), llmStream: vi.fn() }
})

import { openaiAttempt, openaiUpstream } from './lanes/openai.js'
import { llmChat } from './execute.js'
import { setProxyPipeline } from './run.js'
import type { ProxyContext } from './context.js'
import { routingModule } from '../routing/index.js'
import { writeConfig, appendUsageRecord } from '../config/loader.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ChatCompletionResponse, ModelConfig, RouterConfig, TraceEntry } from '@routerly/shared'

const mockLlmChat = vi.mocked(llmChat)
afterEach(() => vi.clearAllMocks())

const model = (name: string, perMillion: number, extra: Partial<ModelConfig> = {}): ModelConfig => ({
  id: `${randomUUID()}/${name}`, name, provider: 'openai', endpoint: 'https://api.openai.com/v1',
  cost: { inputPerMillion: perMillion, outputPerMillion: perMillion }, ...extra,
})
const router = (models: ModelConfig[], extra: Partial<RouterConfig> = {}): RouterConfig => {
  const id = `r-${randomUUID()}`
  return { id, name: id, tokens: [], members: [], models: models.map((m) => ({ modelId: m.id })), policies: [], inhibitCostlierModels: true, ...extra }
}

async function run(candidates: RouterConfig[], models: ModelConfig[], requested: string) {
  const orchestrator: RouterConfig = { id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', tokens: [], members: [], models: [], candidates: candidates.map((c) => ({ routerId: c.id })) }
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  await writeConfig('routers', [orchestrator, ...candidates])
  const pipeline = new ProcessorRegistry<ProxyContext>()
  const container = new ServiceContainer()
  container.register(PROXY_PIPELINE, pipeline)
  await routingModule.register({ container, events: new EventBus() })
  pipeline.contribute(openaiUpstream)
  pipeline.contribute(openaiAttempt)
  setProxyPipeline(pipeline)
  mockLlmChat.mockImplementation(async (_req, m) => ({
    id: 'x', object: 'chat.completion', created: 0, model: m.id,
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  } as ChatCompletionResponse))
  const trace: TraceEntry[] = []
  const body = { model: requested, messages: [{ role: 'user', content: 'hi' }] }
  const ctx = {
    protocol: 'openai', log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, router: orchestrator, routerId: orchestrator.id,
    traceId: `t-${orchestrator.id}`, original: body, request: { ...body }, stream: false, passthrough: false, emit: (e: TraceEntry) => trace.push(e),
  } as unknown as ProxyContext
  await openaiAttempt.run(ctx)
  return { ctx, trace, served: mockLlmChat.mock.calls.map((c) => c[1].id) }
}

describe('orchestrator: each candidate router applies its own price ceiling (ROUT-1067)', () => {
  it('never promotes inside a candidate and tags the trace with that router', async () => {
    const sonnet = model('sonnet', 3), opus = model('opus', 15)
    const only = router([sonnet, opus])
    const { served, trace } = await run([only], [sonnet, opus], sonnet.id)
    expect(served).toEqual([sonnet.id])
    expect(trace.find((e) => e.message === 'router:promotion-guard')).toMatchObject({ router: { id: only.id }, details: { excluded: [{ model: opus.id, price: 15 }] } })
  })

  it('moves to the next candidate when the first has nothing within the ceiling; the next obeys its own flag', async () => {
    const sonnet = model('sonnet', 3, { limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 1 }] })
    const opus = model('opus', 15)
    const first = router([sonnet, opus])
    const second = router([sonnet, opus], { inhibitCostlierModels: false })
    // The requested model has already used its one call of the day on the first router.
    await appendUsageRecord({ id: randomUUID(), timestamp: new Date().toISOString(), routerId: first.id, modelId: sonnet.id, inputTokens: 1, outputTokens: 1, cost: 0, latencyMs: 1, outcome: 'success' })
    await appendUsageRecord({ id: randomUUID(), timestamp: new Date().toISOString(), routerId: second.id, modelId: sonnet.id, inputTokens: 1, outputTokens: 1, cost: 0, latencyMs: 1, outcome: 'success' })
    const { served } = await run([first, second], [sonnet, opus], sonnet.id)
    expect(served).toEqual([opus.id])
  })

  it('sets no ceiling in a candidate that does not have the requested model', async () => {
    const sonnet = model('sonnet', 3), opus = model('opus', 15)
    const { served, trace } = await run([router([opus])], [sonnet, opus], sonnet.id)
    expect(served).toEqual([opus.id])
    expect(trace.some((e) => e.message === 'router:promotion-guard')).toBe(false)
  })
})
