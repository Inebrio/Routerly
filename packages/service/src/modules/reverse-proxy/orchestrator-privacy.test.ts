import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ProcessorRegistry, ServiceContainer, EventBus } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'

// Same boundary as orchestrator-forwarding.test.ts, but the real routing.prepare runs
// so the privacy pre-filter and refusal are exercised end to end.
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
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ChatCompletionResponse, ModelConfig, PrivacyMetadata, RouterConfig } from '@routerly/shared'

const mockLlmChat = vi.mocked(llmChat)
afterEach(() => vi.clearAllMocks())

const fresh = new Date().toISOString().slice(0, 10)
const zero: PrivacyMetadata = { retention: { value: 'zero', source: 'verified', verifiedAt: fresh } }

const model = (id: string): ModelConfig => ({ id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 2 } })

async function seed(models: Array<{ m: ModelConfig; privacy?: PrivacyMetadata }>): Promise<void> {
  const { instances, connections } = splitModelsIntoInstancesConnections(models.map((x) => x.m))
  await writeConfig('connections', connections.map((c, i) => ({ ...c, ...(models[i]!.privacy ? { privacy: models[i]!.privacy } : {}) })))
  await writeConfig('instances', instances)
}

const router = (id: string, modelIds: string[]): RouterConfig => ({ id, name: id, tokens: [], members: [], models: modelIds.map((modelId) => ({ modelId })) })

async function buildPipeline(): Promise<void> {
  const reg = new ProcessorRegistry<ProxyContext>()
  const container = new ServiceContainer()
  container.register(PROXY_PIPELINE, reg)
  await routingModule.register({ container, events: new EventBus() })
  reg.contribute(openaiUpstream)
  reg.contribute(openaiAttempt)
  setProxyPipeline(reg)
}

const ctxFor = (orchestrator: RouterConfig): ProxyContext => ({
  protocol: 'openai', log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, router: orchestrator, routerId: orchestrator.id,
  traceId: `t-${orchestrator.id}`, emit: vi.fn(),
  original: { model: 'x', messages: [{ role: 'user', content: 'hi' }] }, request: { model: 'x', messages: [{ role: 'user', content: 'hi' }] },
  stream: false, passthrough: false,
}) as unknown as ProxyContext

const response = (id: string): ChatCompletionResponse => ({
  id: 'c', object: 'chat.completion', created: 0, model: id,
  choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
})

describe('orchestrator privacy requirements', () => {
  it('when every candidate router is refused for privacy: 503 naming the orchestrator, no model called', async () => {
    await buildPipeline()
    const a = model(`m-${randomUUID()}`); const b = model(`m-${randomUUID()}`)
    await seed([{ m: a }, { m: b }])
    const ra = router(`r-${randomUUID()}`, [a.id]); const rb = router(`r-${randomUUID()}`, [b.id])
    const orch: RouterConfig = { id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', candidates: [{ routerId: ra.id }, { routerId: rb.id }], tokens: [], members: [], models: [], privacyRequirements: { zeroRetention: true } }
    await writeConfig('routers', [orch, ra, rb])

    const ctx = ctxFor(orch)
    await openaiAttempt.run(ctx)

    expect(ctx.result).toEqual({ kind: 'block', status: 503, body: { error: { message: 'No destination of this orchestrator satisfies its privacy requirements.', type: 'server_error' } } })
    expect(mockLlmChat).not.toHaveBeenCalled()
  })

  it('the orchestrator requirement narrows candidates: only the declared model is ever called', async () => {
    await buildPipeline()
    const bad = model(`m-${randomUUID()}`); const good = model(`m-${randomUUID()}`)
    await seed([{ m: bad }, { m: good, privacy: zero }])
    const rbad = router(`r-${randomUUID()}`, [bad.id]); const rgood = router(`r-${randomUUID()}`, [good.id])
    const orch: RouterConfig = { id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', candidates: [{ routerId: rbad.id }, { routerId: rgood.id }], tokens: [], members: [], models: [], privacyRequirements: { zeroRetention: true } }
    await writeConfig('routers', [orch, rbad, rgood])
    mockLlmChat.mockResolvedValue(response(good.id))

    const ctx = ctxFor(orch)
    await openaiAttempt.run(ctx)

    expect(ctx.result).toMatchObject({ kind: 'json' })
    expect(mockLlmChat.mock.calls.map((c) => (c[1] as ModelConfig).id)).toEqual([good.id])
  })

  it('without requirements anywhere the same setup routes normally (backward compatible)', async () => {
    await buildPipeline()
    const a = model(`m-${randomUUID()}`)
    await seed([{ m: a }])
    const ra = router(`r-${randomUUID()}`, [a.id])
    const orch: RouterConfig = { id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', candidates: [{ routerId: ra.id }], tokens: [], members: [], models: [] }
    await writeConfig('routers', [orch, ra])
    mockLlmChat.mockResolvedValue(response(a.id))

    const ctx = ctxFor(orch)
    await openaiAttempt.run(ctx)

    expect(ctx.result).toMatchObject({ kind: 'json' })
  })
})
