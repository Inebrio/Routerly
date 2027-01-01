import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ProcessorRegistry, ServiceContainer, EventBus } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'

// ROUT-943: an orchestrator's candidate runs the request phases of a direct call (PII, guardrails, optimizers).
// Real processors (pii, guardrails, routing, lanes); only the provider call is mocked.
// A model whose id starts with "over-budget-" is over its limit: the real judge call refuses it (RLY-739).
vi.mock('../budget/budget.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../budget/budget.js')>()
  return { ...actual, isAllowedForRoutingModel: vi.fn(async (...args: Parameters<typeof actual.isAllowedForRoutingModel>) => !args[0].id.startsWith('over-budget-') && actual.isAllowedForRoutingModel(...args)) }
})
vi.mock('./execute.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./execute.js')>()
  return { ...actual, llmChat: vi.fn(), llmStream: vi.fn() }
})

import { openaiAttempt, openaiUpstream } from './lanes/openai.js'
import { runProxy, setProxyPipeline } from './run.js'
import { llmChat, llmStream } from './execute.js'
import { buildRecap } from '../trace/recap.js'
import type { TraceEntry } from '@routerly/shared'
import { forwardToRouter } from '../routing/orchestrate.js'
import type { ProxyContext } from './context.js'
import { writeConfig } from '../config/loader.js'
import { routingModule } from '../routing/index.js'
import { piiModule } from '../pii/index.js'
import { guardrailsModule } from '../guardrails/index.js'
import { rewriteModule, backendFactory } from '../rewrite/index.js'
import { contentSnapshots } from '../trace/snapshots.js'
import { openTrace, setTraceAuxiliary } from '../trace/store.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ChatCompletionResponse, GuardrailConfig, ModelConfig, PiiPolicy, RouterConfig, RewriteConfig, StreamChunk } from '@routerly/shared'

const mockLlmChat = vi.mocked(llmChat)
const mockLlmStream = vi.mocked(llmStream)
const realBackendMake = backendFactory.make
afterEach(() => {
  vi.clearAllMocks()
  backendFactory.make = realBackendMake
})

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
  for (const m of [routingModule, piiModule, guardrailsModule, rewriteModule]) await m.register({ container, events })
  reg.contribute(openaiUpstream)
  reg.contribute(openaiAttempt)
  for (const snapshot of contentSnapshots) reg.contribute(snapshot)
  setProxyPipeline(reg)
  return reg
}

const ctxFor = (orchestrator: RouterConfig, text: string, stream = false): ProxyContext => {
  const body = { model: 'x', messages: [{ role: 'user', content: text }], ...(stream ? { stream: true } : {}) }
  return {
    protocol: 'openai', log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, router: orchestrator, routerId: orchestrator.id,
    traceId: `t-${randomUUID()}`, emit: vi.fn(), captureContent: false,
    original: body, request: body, stream, passthrough: false,
  } as unknown as ProxyContext
}

const response = (id: string, content = 'hi'): ChatCompletionResponse => ({
  id: 'c', object: 'chat.completion', created: 0, model: id,
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
})

/** The text of the messages each provider call received, in call order. */
const sentTexts = (): string[] => mockLlmChat.mock.calls.map((c) => JSON.stringify(c))

/** Runs the orchestrator the way the pipeline does: its own request phase, the candidates, then its own response phase. */
async function runOrchestrator(reg: ProcessorRegistry<ProxyContext>, orch: RouterConfig, ctx: ProxyContext): Promise<void> {
  await reg.runPhase('request.preprocess', ctx)
  if (!ctx.result) await forwardToRouter(orch, ctx, reg)
  if (ctx.result?.kind !== 'block') await reg.runPhase('response.postprocess', ctx)
}

const responsePolicy = (entity: 'EMAIL' | 'PHONE' = 'EMAIL'): PiiPolicy => ({ target: 'response', entities: [entity] })
const responseRule = (pattern: string, block: boolean): GuardrailConfig => ({
  rules: [{ type: 'regex', target: 'response', block, config: { patterns: [pattern] }, blockMessage: 'blocked by response rule' }],
})
const orchestratorOf = (candidates: RouterConfig[], extra: Partial<RouterConfig> = {}): RouterConfig => ({
  id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', candidates: candidates.map((c) => ({ routerId: c.id })), tokens: [], members: [], models: [], ...extra,
})
const streamOf = (...parts: string[]): AsyncIterable<StreamChunk> => (async function* () {
  for (const content of parts) yield { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: { content }, finish_reason: null }] } as StreamChunk
  yield { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] } as StreamChunk
})()
/** Consumes a stream body, returning the text and the finish reasons that went by. */
async function drain(body: unknown): Promise<{ text: string; finish: string[] }> {
  let text = ''
  const finish: string[] = []
  for await (const chunk of body as AsyncIterable<StreamChunk>) {
    const choice = chunk.choices?.[0]
    if (choice?.delta?.content) text += choice.delta.content
    if (choice?.finish_reason) finish.push(choice.finish_reason)
  }
  return { text, finish }
}
const messageOf = (ctx: ProxyContext): string => (ctx.result?.body as ChatCompletionResponse).choices[0]!.message.content as string
const emittedMessages = (ctx: ProxyContext): { message: string; router?: { id: string } }[] =>
  vi.mocked(ctx.emit!).mock.calls.map((c) => c[0] as { message: string; router?: { id: string } })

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

    expect(sentTexts().join('')).toContain('[EMAIL_1]')
    expect(sentTexts().join('')).not.toContain('ada@example.com')
    expect(JSON.stringify(ctx.result)).toContain('ada@example.com')
    const emitted = JSON.stringify(vi.mocked(ctx.emit!).mock.calls)
    expect(emitted).not.toContain('ada@example.com')
  })
  it('PII output of the candidate: the client gets the response redacted, json and stream, traced on the candidate', async () => {
    const reg = await buildPipeline()
    const m = model(`m-${randomUUID()}`)
    await seed([m])
    const a = candidate(`r-${randomUUID()}`, m.id, { securityEnabled: true, pii: { policies: [responsePolicy()] } })
    const orch = orchestratorOf([a])
    await writeConfig('routers', [orch, a])

    mockLlmChat.mockResolvedValueOnce(response(m.id, 'contact bob@example.com'))
    const json = ctxFor(orch, 'hello')
    await runOrchestrator(reg, orch, json)
    expect(messageOf(json)).toBe('contact [EMAIL]')
    expect(emittedMessages(json).find((e) => e.message === 'pii:evaluated' && e.router?.id === a.id)).toBeDefined()

    mockLlmStream.mockResolvedValueOnce({ chunks: streamOf('contact ', 'bob@example.com') } as never)
    const st = ctxFor(orch, 'hello', true)
    await runOrchestrator(reg, orch, st)
    expect((await drain(st.result!.body)).text).toBe('contact [EMAIL]')
    expect(emittedMessages(st).find((e) => e.message === 'pii:evaluated' && e.router?.id === a.id)).toBeDefined()
  })

  it('response guardrail of the candidate, json: content_filter to the client, blocked on the candidate, no other candidate called', async () => {
    const reg = await buildPipeline()
    const m1 = model(`m-${randomUUID()}`); const m2 = model(`m-${randomUUID()}`)
    await seed([m1, m2])
    const a = candidate(`r-${randomUUID()}`, m1.id, { securityEnabled: true, guardrails: responseRule('forbidden', true) })
    const b = candidate(`r-${randomUUID()}`, m2.id)
    const orch = orchestratorOf([a, b])
    await writeConfig('routers', [orch, a, b])
    mockLlmChat.mockResolvedValue(response(m1.id, 'this is forbidden'))

    const ctx = ctxFor(orch, 'hello')
    await runOrchestrator(reg, orch, ctx)

    expect(ctx.result).toMatchObject({ kind: 'block' })
    expect(JSON.stringify(ctx.result!.body)).toContain('content_filter')
    expect(ctx.blockedRouter?.id).toBe(a.id)
    expect(ctx.blockedBy).toBeTruthy()
    expect(mockLlmChat).toHaveBeenCalledTimes(1)
  })

  it('response guardrail of the candidate, stream: the forbidden text is not delivered, content_filter ends the stream, blocked on the candidate', async () => {
    const reg = await buildPipeline()
    const m1 = model(`m-${randomUUID()}`); const m2 = model(`m-${randomUUID()}`)
    await seed([m1, m2])
    const a = candidate(`r-${randomUUID()}`, m1.id, { securityEnabled: true, guardrails: responseRule('forbidden', true) })
    const b = candidate(`r-${randomUUID()}`, m2.id)
    const orch = orchestratorOf([a, b])
    await writeConfig('routers', [orch, a, b])
    mockLlmStream.mockResolvedValueOnce({ chunks: streamOf('this is ', 'forbidden') } as never)

    const ctx = ctxFor(orch, 'hello', true)
    await runOrchestrator(reg, orch, ctx)
    const out = await drain(ctx.result!.body)

    expect(out.text).not.toContain('forbidden')
    expect(out.finish).toContain('content_filter')
    expect(ctx.blockedRouter?.id).toBe(a.id)
    expect(mockLlmStream).toHaveBeenCalledTimes(1)
  })

  it('rewrite of the candidate, json and stream: the answer is rewritten, the rewrite call is attributed to the candidate and the orchestrator', async () => {
    const reg = await buildPipeline()
    const m = model(`m-${randomUUID()}`)
    await seed([m])
    const rewrite: RewriteConfig = { enabled: true, modelId: 'rw-model' }
    const a = candidate(`r-${randomUUID()}`, m.id, { securityEnabled: true, rewrite })
    const orch = orchestratorOf([a])
    await writeConfig('routers', [orch, a])
    const made: ProxyContext[] = []
    backendFactory.make = (_cfg, c) => {
      made.push(c)
      return { id: 'llm', modelId: 'rw-model', estimateCostUsd: async () => 0, rewrite: async ({ text }) => ({ text: text.replace('because', 'since'), model: 'rw-model', inputTokens: 1, outputTokens: 1, costUsd: 0, durationMs: 1 }) }
    }
    const prose = 'The meeting moved to Monday because the room is busy.'

    mockLlmChat.mockResolvedValueOnce(response(m.id, prose))
    const json = ctxFor(orch, 'hello')
    await runOrchestrator(reg, orch, json)
    expect(messageOf(json)).toBe('The meeting moved to Monday since the room is busy.')
    expect(made.at(-1)).toMatchObject({ routerId: a.id, orchestratorId: orch.id })
    expect(emittedMessages(json).find((e) => e.message === 'rewrite:applied')?.router?.id).toBe(a.id)

    mockLlmStream.mockResolvedValueOnce({ chunks: streamOf(prose) } as never)
    const st = ctxFor(orch, 'hello', true)
    await runOrchestrator(reg, orch, st)
    expect((await drain(st.result!.body)).text).toBe('The meeting moved to Monday since the room is busy.')
    expect(made.at(-1)).toMatchObject({ routerId: a.id, orchestratorId: orch.id })
  })

  it('reversible PII on the candidate with a response rule: the client gets the value, the judge and the trace see only placeholders', async () => {
    const reg = await buildPipeline()
    const m = model(`m-${randomUUID()}`)
    await seed([m])
    const a = candidate(`r-${randomUUID()}`, m.id, { securityEnabled: true, pii: { policies: [emailPolicy('reversible')] }, guardrails: responseRule('EMAIL_1', false) })
    const orch = orchestratorOf([a])
    await writeConfig('routers', [orch, a])
    mockLlmChat.mockResolvedValue(response(m.id, 'reply to [EMAIL_1]'))

    const ctx = ctxFor(orch, 'write to ada@example.com')
    await runOrchestrator(reg, orch, ctx)

    expect(messageOf(ctx)).toBe('reply to ada@example.com')
    expect(emittedMessages(ctx).find((e) => e.message === 'guardrail:response-triggered')?.router?.id).toBe(a.id)
    expect(JSON.stringify(vi.mocked(ctx.emit!).mock.calls)).not.toContain('ada@example.com')
  })

  it("the Orchestrator's own response rule applies on top of the candidate's", async () => {
    const reg = await buildPipeline()
    const m = model(`m-${randomUUID()}`)
    await seed([m])
    const a = candidate(`r-${randomUUID()}`, m.id, { securityEnabled: true, pii: { policies: [responsePolicy()] } })
    const orch = orchestratorOf([a], { securityEnabled: true, pii: { policies: [responsePolicy('PHONE')] } })
    await writeConfig('routers', [orch, a])
    mockLlmChat.mockResolvedValueOnce(response(m.id, 'mail bob@example.com or +39 333 1234567'))

    const ctx = ctxFor(orch, 'hello')
    await runOrchestrator(reg, orch, ctx)

    expect(messageOf(ctx)).not.toContain('bob@example.com')
    expect(messageOf(ctx)).not.toContain('333 1234567')
    expect(messageOf(ctx)).toContain('[EMAIL]')
  })

  it('switches off on the candidate and no rewrite: the answer is the one the candidate gave, with no response-phase trace', async () => {
    const reg = await buildPipeline()
    const m = model(`m-${randomUUID()}`)
    await seed([m])
    const a = candidate(`r-${randomUUID()}`, m.id, { pii: { policies: [responsePolicy()] }, guardrails: responseRule('forbidden', true) })
    const orch = orchestratorOf([a])
    await writeConfig('routers', [orch, a])
    const sent = response(m.id, 'mail bob@example.com')
    mockLlmChat.mockResolvedValueOnce(sent)

    const ctx = ctxFor(orch, 'hello')
    await runOrchestrator(reg, orch, ctx)

    expect(ctx.result).toMatchObject({ kind: 'json', body: sent })
    const messages = emittedMessages(ctx).map((e) => e.message)
    expect(messages).not.toContain('pii:evaluated')
    expect(messages).not.toContain('guardrail:triggered')
  })

  it('the answer from the provider is snapshotted once, by the candidate, not again by the orchestrator', async () => {
    const reg = await buildPipeline()
    const m = model(`m-${randomUUID()}`)
    await seed([m])
    const a = candidate(`r-${randomUUID()}`, m.id)
    const orch = orchestratorOf([a])
    await writeConfig('routers', [orch, a])
    mockLlmChat.mockResolvedValueOnce(response(m.id, 'plain answer'))

    const ctx = ctxFor(orch, 'hello')
    ctx.captureContent = true
    await runOrchestrator(reg, orch, ctx)

    const fromProvider = emittedMessages(ctx).filter((e) => e.message === 'content:from-provider')
    expect(fromProvider).toHaveLength(1)
    expect(fromProvider[0]!.router?.id).toBe(a.id)
  })
})

describe('orchestrator and the rule for accessory requests (ROUT-1221)', () => {
  const rule = { enabled: true, serveWith: 'models' as const }
  const accessory = (orch: RouterConfig): ProxyContext => {
    const ctx = ctxFor(orch, 'You are a security monitor for autonomous AI coding agents.')
    openTrace(ctx.traceId)
    setTraceAuxiliary(ctx.traceId, 'classifier')
    ctx.auxiliary = 'classifier'
    return ctx
  }

  it('the candidate with the rule serves with its dedicated model, which is not one of its targets', async () => {
    const reg = await buildPipeline()
    const target = model(`m-${randomUUID()}`); const dedicated = model(`d-${randomUUID()}`)
    await seed([target, dedicated])
    const a = candidate(`r-${randomUUID()}`, target.id, { auxiliaryRequests: { ...rule, modelIds: [dedicated.id] } })
    const orch = orchestratorOf([a])
    await writeConfig('routers', [orch, a])
    mockLlmChat.mockResolvedValue(response(dedicated.id))

    const ctx = accessory(orch)
    await runOrchestrator(reg, orch, ctx)

    expect(ctx.result).toMatchObject({ kind: 'json' })
    expect(mockLlmChat).toHaveBeenCalledTimes(1)
    expect(sentTexts()[0]).toContain(dedicated.id)
  })

  it('what the rule dropped for a candidate that failed is back for the next one, which has no rule', async () => {
    const reg = await buildPipeline()
    const m1 = model(`m-${randomUUID()}`); const dedicated = model(`d-${randomUUID()}`); const m2 = model(`m-${randomUUID()}`)
    await seed([m1, dedicated, m2])
    const a = candidate(`r-${randomUUID()}`, m1.id, { auxiliaryRequests: { ...rule, modelIds: [dedicated.id] } })
    const b = candidate(`r-${randomUUID()}`, m2.id)
    const orch = orchestratorOf([a, b])
    await writeConfig('routers', [orch, a, b])
    mockLlmChat.mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new Error('down')).mockResolvedValue(response(m2.id))

    const ctx = accessory(orch)
    const turn = { key: 'k' } as never; const loop = { continuation: false } as never
    ctx.conversationTurn = turn; ctx.toolLoop = loop
    await runOrchestrator(reg, orch, ctx)

    expect(ctx.result).toMatchObject({ kind: 'json' })
    expect(sentTexts()[2]).toContain(m2.id)
    expect(ctx.conversationTurn).toBe(turn)
    expect(ctx.toolLoop).toBe(loop)
  })
})

// ROUT-947: a moderation refusal of a candidate follows that candidate's "switch model on moderation refusal".
describe('orchestrator candidate moderation refusal (chat/completions)', () => {
  const refusal = () => Object.assign(new Error('400 The response was filtered'), {
    status: 400, headers: {}, error: { message: 'The response was filtered', type: 'content_filter', code: 'content_filter' },
  })

  it.each([false, true])('switch %s on the refusing candidate: the next candidate is tried only when it is on', async (on) => {
    const reg = await buildPipeline()
    const m1 = model(`m-${randomUUID()}`); const m2 = model(`m-${randomUUID()}`)
    await seed([m1, m2])
    const a = candidate(`r-${randomUUID()}`, m1.id, { moderationFallback: on })
    const b = candidate(`r-${randomUUID()}`, m2.id)
    const orch = orchestratorOf([a, b])
    await writeConfig('routers', [orch, a, b])
    mockLlmChat.mockImplementation(async (_body, m) => { if (m.id === m1.id) throw refusal(); return response(m.id) })

    const ctx = ctxFor(orch, 'hello')
    await runOrchestrator(reg, orch, ctx)

    const calledModels = mockLlmChat.mock.calls.map((c) => c[1].id)
    if (on) {
      expect(calledModels).toEqual([m1.id, m2.id])
      expect(ctx.result).toMatchObject({ kind: 'json' })
    } else {
      expect(calledModels).toEqual([m1.id])
      expect(ctx.result).toMatchObject({ kind: 'block', status: 400 })
    }
  })
})

// RLY-739: a judge over its budget is one outcome on the pipeline: 429, recorded as blocked by budget.
describe('guardrail judge over budget', () => {
  const judgeRule = (judgeId: string, target: 'request' | 'response'): GuardrailConfig => ({
    rules: [{ type: 'topic', target, block: true, config: { modelId: judgeId, allowedTopics: 'greetings' } }],
  })
  const overBudget = { error: { message: 'Usage limit exceeded by content-guardrail check.', type: 'insufficient_quota' } }

  async function setup() {
    const reg = await buildPipeline()
    const m1 = model(`m-${randomUUID()}`); const m2 = model(`m-${randomUUID()}`); const j = model(`over-budget-${randomUUID()}`)
    await seed([m1, m2, j])
    // The trace entries of the real provider call, which the recap reads.
    mockLlmChat.mockImplementation(async (_body, m, c) => {
      c.emit?.({ panel: 'response', message: 'model:success', details: { modelId: m.id } })
      return response(m.id, 'forbidden answer')
    })
    const called = (): string[] => mockLlmChat.mock.calls.map((c) => c[1].id)
    return { reg, m1, m2, j, called }
  }
  const secured = (modelId: string, guardrails: GuardrailConfig): RouterConfig =>
    candidate(`r-${randomUUID()}`, modelId, { securityEnabled: true, guardrails })
  const entriesOf = (ctx: ProxyContext): TraceEntry[] => vi.mocked(ctx.emit!).mock.calls.map((c) => c[0] as TraceEntry)
  const recapOf = (ctx: ProxyContext) => buildRecap(entriesOf(ctx), 1).details as { outcome: string; guardrails?: Record<string, unknown> }
  const budgetEntries = (ctx: ProxyContext): TraceEntry[] => entriesOf(ctx).filter((e) => e.details?.rule === 'budget')

  async function direct(router: RouterConfig, reg: ProcessorRegistry<ProxyContext>): Promise<ProxyContext> {
    await writeConfig('routers', [router])
    const ctx = ctxFor(router, 'this is forbidden text')
    await runProxy(reg, ctx)
    return ctx
  }

  it('request, direct router: 429, the provider is never called, the recap says blocked', async () => {
    const { reg, m1, j } = await setup()
    const rules = [...blockRule('forbidden').rules, ...judgeRule(j.id, 'request').rules]
    const ctx = await direct(secured(m1.id, { rules }), reg)

    expect(ctx.result).toEqual({ kind: 'block', status: 429, body: overBudget })
    expect(ctx.blockedBy).toBe('budget')
    expect(mockLlmChat).not.toHaveBeenCalled()
    expect(recapOf(ctx)).toMatchObject({ outcome: 'blocked', guardrails: { blockedBy: 'budget' } })
    expect(recapOf(ctx).guardrails).not.toHaveProperty('rules')
  })

  it('JSON response, direct router: 429 without the text of the model', async () => {
    const { reg, m1, j } = await setup()
    const ctx = await direct(secured(m1.id, judgeRule(j.id, 'response')), reg)

    expect(ctx.result).toEqual({ kind: 'block', status: 429, body: overBudget })
    expect(JSON.stringify(ctx.result!.body)).not.toContain('forbidden')
    expect(ctx.blockedBy).toBe('budget')
    expect(recapOf(ctx).outcome).toBe('blocked')
  })

  it('a candidate skipped on the request: the next one answers, the skip is traced as not blocking and leaves no mark', async () => {
    const { reg, m1, m2, j } = await setup()
    const a = secured(m1.id, judgeRule(j.id, 'request')); const b = candidate(`r-${randomUUID()}`, m2.id)
    const orch = orchestratorOf([a, b])
    await writeConfig('routers', [orch, a, b])
    const ctx = ctxFor(orch, 'hello')
    await runOrchestrator(reg, orch, ctx)

    expect(ctx.result).toMatchObject({ kind: 'json' })
    expect(ctx.blockedBy).toBeUndefined()
    expect(ctx.judgeOverBudget).toBeUndefined()
    expect(budgetEntries(ctx)).toMatchObject([{ router: { id: a.id }, details: { block: false } }])
    expect(recapOf(ctx).outcome).toBe('ok')
    expect(recapOf(ctx).guardrails).toBeUndefined()
  })

  it.each([
    ['every candidate is skipped', false, 'incomplete'],
    ['a candidate fails and the other is skipped', true, 'error'],
  ])('%s: the usual exhaustion, never blocked', async (_name, failing, outcome) => {
    const { reg, m1, m2, j } = await setup()
    mockLlmChat.mockImplementation(async (_body, m, c) => {
      c.emit?.({ panel: 'response', message: 'model:error', details: { modelId: m.id, error: 'down' } })
      throw new Error('down')
    })
    const a = failing ? candidate(`r-${randomUUID()}`, m1.id) : secured(m1.id, judgeRule(j.id, 'request'))
    const b = secured(m2.id, judgeRule(j.id, 'request'))
    const orch = orchestratorOf([a, b])
    await writeConfig('routers', [orch, a, b])
    const ctx = ctxFor(orch, 'hello')
    await runOrchestrator(reg, orch, ctx)

    expect(ctx.blockedBy).toBeUndefined()
    expect(recapOf(ctx).outcome).toBe(outcome)
  })

  it('JSON response of a candidate: final 429 on the candidate, no other candidate called', async () => {
    const { reg, m1, m2, j, called } = await setup()
    const a = secured(m1.id, judgeRule(j.id, 'response')); const b = candidate(`r-${randomUUID()}`, m2.id)
    const orch = orchestratorOf([a, b])
    await writeConfig('routers', [orch, a, b])
    const ctx = ctxFor(orch, 'hello')
    await runOrchestrator(reg, orch, ctx)

    expect(ctx.result).toEqual({ kind: 'block', status: 429, body: overBudget })
    expect(ctx.blockedRouter?.id).toBe(a.id)
    expect(called()).toEqual([m1.id])
    expect(budgetEntries(ctx)).toMatchObject([{ router: { id: a.id }, details: { block: true } }])
  })

  it('a pinned tool round whose judge is over budget is not traced as a failure of the model', async () => {
    const { reg, m1, j } = await setup()
    reg.contribute({ id: 'test.pin', phase: 'routing.prepare', run(ctx) { ctx.toolLoopPinned = m1.id } })
    const a = secured(m1.id, judgeRule(j.id, 'response'))
    const orch = orchestratorOf([a])
    await writeConfig('routers', [orch, a])
    const ctx = ctxFor(orch, 'hello')
    await runOrchestrator(reg, orch, ctx)
    await reg.runPhase('finalize', ctx)

    expect(ctx.result).toMatchObject({ kind: 'block', status: 429 })
    expect(entriesOf(ctx).filter((e) => e.message === 'router:tool-loop')).toEqual([])
  })

  it.each(['request', 'response'] as const)("the Orchestrator's own %s rule over budget: recorded on the orchestrator", async (target) => {
    const { reg, m1, j } = await setup()
    const a = candidate(`r-${randomUUID()}`, m1.id)
    const orch = orchestratorOf([a], { securityEnabled: true, guardrails: judgeRule(j.id, target) })
    await writeConfig('routers', [orch, a])
    const ctx = ctxFor(orch, 'hello')
    await runOrchestrator(reg, orch, ctx)

    expect(ctx.result).toEqual({ kind: 'block', status: 429, body: overBudget })
    expect(ctx.blockedBy).toBe('budget')
    expect(ctx.blockedRouter).toBeUndefined()
    expect(budgetEntries(ctx)).toMatchObject([{ details: { block: true } }])
  })
})
