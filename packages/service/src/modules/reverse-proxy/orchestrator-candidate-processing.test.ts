import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ProcessorRegistry, ServiceContainer, EventBus } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'

// ROUT-943: an orchestrator's candidate runs the request phases of a direct call (PII, guardrails, optimizers).
// Real processors (pii, guardrails, routing, lanes); only the provider call is mocked.
vi.mock('./execute.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./execute.js')>()
  return { ...actual, llmChat: vi.fn(), llmStream: vi.fn() }
})

import { openaiAttempt, openaiUpstream } from './lanes/openai.js'
import { setProxyPipeline } from './run.js'
import { llmChat } from './execute.js'
import { forwardToRouter } from '../routing/orchestrate.js'
import type { ProxyContext } from './context.js'
import { writeConfig } from '../config/loader.js'
import { routingModule } from '../routing/index.js'
import { piiModule } from '../pii/index.js'
import { guardrailsModule } from '../guardrails/index.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ChatCompletionResponse, GuardrailConfig, ModelConfig, PiiPolicy, RouterConfig } from '@routerly/shared'

const mockLlmChat = vi.mocked(llmChat)
afterEach(() => vi.clearAllMocks())

const model = (id: string): ModelConfig => ({ id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 2 } })

async function seed(models: ModelConfig[]): Promise<void> {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
}

const emailPolicy = (mode?: PiiPolicy['mode']): PiiPolicy => ({ target: 'request', entities: ['EMAIL'], ...(mode ? { mode } : {}) })
const blockRule = (pattern: string): GuardrailConfig => ({
  rules: [{ type: 'regex', target: 'request', block: true, config: { patterns: [pattern] }, blockMessage: 'blocked by test rule' }],
})

/** A plain router on one model, optionally with its own switches and processing. */
function candidate(id: string, modelId: string, extra: Partial<RouterConfig> = {}): RouterConfig {
  return { id, name: id, tokens: [], members: [], models: [{ modelId }], ...extra }
}

async function buildPipeline(): Promise<ProcessorRegistry<ProxyContext>> {
  const reg = new ProcessorRegistry<ProxyContext>()
  const container = new ServiceContainer()
  container.register(PROXY_PIPELINE, reg)
  const events = new EventBus()
  for (const m of [routingModule, piiModule, guardrailsModule]) await m.register({ container, events })
  reg.contribute(openaiUpstream)
  reg.contribute(openaiAttempt)
  setProxyPipeline(reg)
  return reg
}

const ctxFor = (orchestrator: RouterConfig, text: string): ProxyContext => {
  const body = { model: 'x', messages: [{ role: 'user', content: text }] }
  return {
    protocol: 'openai', log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, router: orchestrator, routerId: orchestrator.id,
    traceId: `t-${randomUUID()}`, emit: vi.fn(), captureContent: false,
    original: body, request: body, stream: false, passthrough: false,
  } as unknown as ProxyContext
}

const response = (id: string, content = 'hi'): ChatCompletionResponse => ({
  id: 'c', object: 'chat.completion', created: 0, model: id,
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
})

/** The text of the messages each provider call received, in call order. */
const sentTexts = (): string[] => mockLlmChat.mock.calls.map((c) => JSON.stringify(c))

/** Runs the orchestrator the way the pipeline does: its own request phase, then the candidates. */
async function runOrchestrator(reg: ProcessorRegistry<ProxyContext>, orch: RouterConfig, ctx: ProxyContext): Promise<void> {
  await reg.runPhase('request.preprocess', ctx)
  if (!ctx.result) await forwardToRouter(orch, ctx, reg)
}

describe('orchestrator candidates run their request phases', () => {
  it('a candidate with PII redaction: the provider never sees the email, the trace names the candidate', async () => {
    const reg = await buildPipeline()
    const m = model(`m-${randomUUID()}`)
    await seed([m])
    const a = candidate(`r-${randomUUID()}`, m.id, { securityEnabled: true, pii: { policies: [emailPolicy()] } })
    const orch: RouterConfig = { id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', candidates: [{ routerId: a.id }], tokens: [], members: [], models: [] }
    await writeConfig('routers', [orch, a])
    mockLlmChat.mockResolvedValue(response(m.id))

    const ctx = ctxFor(orch, 'write to ada@example.com')
    await runOrchestrator(reg, orch, ctx)

    expect(ctx.result).toMatchObject({ kind: 'json' })
    expect(sentTexts().join('')).not.toContain('ada@example.com')
    expect(sentTexts().join('')).toContain('[EMAIL]')
    const scrubbed = vi.mocked(ctx.emit!).mock.calls.map((c) => c[0] as { message: string; router?: { id: string } }).filter((e) => e.message === 'pii:scrubbed')
    expect(scrubbed).toHaveLength(1)
    expect(scrubbed[0]!.router?.id).toBe(a.id)
  })

  it('a guardrail block by the candidate is final: the client gets the block, no other candidate is called, the block is recorded on the candidate', async () => {
    const reg = await buildPipeline()
    const m1 = model(`m-${randomUUID()}`); const m2 = model(`m-${randomUUID()}`)
    await seed([m1, m2])
    const a = candidate(`r-${randomUUID()}`, m1.id, { securityEnabled: true, guardrails: blockRule('forbidden') })
    const b = candidate(`r-${randomUUID()}`, m2.id)
    const orch: RouterConfig = { id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', candidates: [{ routerId: a.id }, { routerId: b.id }], tokens: [], members: [], models: [] }
    await writeConfig('routers', [orch, a, b])
    mockLlmChat.mockResolvedValue(response(m2.id))

    const ctx = ctxFor(orch, 'this is forbidden text')
    await runOrchestrator(reg, orch, ctx)

    expect(ctx.result?.kind).toBe('block')
    expect(ctx.blockedBy).toBeTruthy()
    expect(ctx.blockedRouter?.id).toBe(a.id)
    expect(mockLlmChat).not.toHaveBeenCalled()
  })

  it('a candidate that fails gives the next candidate the original text: no redaction and no state left from the first one', async () => {
    const reg = await buildPipeline()
    const m1 = model(`m-${randomUUID()}`); const m2 = model(`m-${randomUUID()}`)
    await seed([m1, m2])
    const a = candidate(`r-${randomUUID()}`, m1.id, { securityEnabled: true, pii: { policies: [emailPolicy()] } })
    const b = candidate(`r-${randomUUID()}`, m2.id)
    const orch: RouterConfig = { id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', candidates: [{ routerId: a.id }, { routerId: b.id }], tokens: [], members: [], models: [] }
    await writeConfig('routers', [orch, a, b])
    mockLlmChat.mockRejectedValueOnce(new Error('upstream down')).mockResolvedValueOnce(response(m2.id))

    const ctx = ctxFor(orch, 'write to ada@example.com')
    await runOrchestrator(reg, orch, ctx)

    expect(ctx.result).toMatchObject({ kind: 'json' })
    expect(sentTexts()).toHaveLength(2)
    expect(sentTexts()[1]).toContain('ada@example.com')
    expect(sentTexts()[1]).not.toContain('[EMAIL]')
    expect(ctx.piiMap).toBeUndefined()
  })

  it('the orchestrator PII and the candidate PII are both applied: the provider sees neither value', async () => {
    const reg = await buildPipeline()
    const m = model(`m-${randomUUID()}`)
    await seed([m])
    const a = candidate(`r-${randomUUID()}`, m.id, { securityEnabled: true, pii: { policies: [emailPolicy()] } })
    const orch: RouterConfig = {
      id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', candidates: [{ routerId: a.id }], tokens: [], members: [], models: [],
      securityEnabled: true, pii: { policies: [{ target: 'request', entities: ['PHONE'] }] },
    }
    await writeConfig('routers', [orch, a])
    mockLlmChat.mockResolvedValue(response(m.id))

    const ctx = ctxFor(orch, 'ada@example.com or +39 333 1234567')
    await runOrchestrator(reg, orch, ctx)

    const sent = sentTexts().join('')
    expect(sent).not.toContain('ada@example.com')
    expect(sent).not.toContain('333 1234567')
    expect(ctx.piiRedacted).toEqual(expect.arrayContaining(['EMAIL', 'PHONE']))
  })

  it('a candidate with its switches off processes nothing: no PII entry, the provider gets the text as sent', async () => {
    const reg = await buildPipeline()
    const m = model(`m-${randomUUID()}`)
    await seed([m])
    const a = candidate(`r-${randomUUID()}`, m.id, { pii: { policies: [emailPolicy()] } })
    const orch: RouterConfig = { id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', candidates: [{ routerId: a.id }], tokens: [], members: [], models: [] }
    await writeConfig('routers', [orch, a])
    mockLlmChat.mockResolvedValue(response(m.id))

    const ctx = ctxFor(orch, 'write to ada@example.com')
    await runOrchestrator(reg, orch, ctx)

    expect(sentTexts().join('')).toContain('ada@example.com')
    const messages = vi.mocked(ctx.emit!).mock.calls.map((c) => (c[0] as { message: string }).message)
    expect(messages).not.toContain('pii:scrubbed')
    expect(messages).not.toContain('pii:evaluated')
  })

  it('reversible PII on the candidate: the provider sees the placeholder, the client gets the value back, the trace does not carry it', async () => {
    const reg = await buildPipeline()
    const m = model(`m-${randomUUID()}`)
    await seed([m])
    const a = candidate(`r-${randomUUID()}`, m.id, { securityEnabled: true, pii: { policies: [emailPolicy('reversible')] } })
    const orch: RouterConfig = { id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', candidates: [{ routerId: a.id }], tokens: [], members: [], models: [] }
    await writeConfig('routers', [orch, a])
    mockLlmChat.mockResolvedValue(response(m.id, 'reply to [EMAIL_1]'))

    const ctx = ctxFor(orch, 'write to ada@example.com')
    await runOrchestrator(reg, orch, ctx)
    await reg.runPhase('response.postprocess', ctx)

    expect(sentTexts().join('')).toContain('[EMAIL_1]')
    expect(sentTexts().join('')).not.toContain('ada@example.com')
    expect(JSON.stringify(ctx.result)).toContain('ada@example.com')
    const emitted = JSON.stringify(vi.mocked(ctx.emit!).mock.calls)
    expect(emitted).not.toContain('ada@example.com')
  })
})
