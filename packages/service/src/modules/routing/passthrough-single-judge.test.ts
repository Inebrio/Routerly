// RLY-613: a passthrough router served to a router token runs the pipeline and then the raw forward.
// The request judge must run once, in the pipeline. Real pii, guardrail, routing and raw-forward code;
// only the judge model, the provider and the stores are faked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { PASSTHROUGH_MODEL_ID } from '@routerly/shared'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'

const llmChatMock = vi.fn()
vi.mock('../reverse-proxy/execute.js', () => ({
  llmChat: (...args: unknown[]) => llmChatMock(...args),
  checkBudget: vi.fn(() => Promise.resolve()),
  BudgetExceededError: class BudgetExceededError extends Error {},
}))
vi.mock('../provider/list-effective.js', () => ({
  listEffectiveModels: vi.fn(() => Promise.resolve([{ id: 'judge', provider: 'openai' }])),
}))
vi.mock('./router.js', () => ({
  routeRequest: vi.fn(() => Promise.reject(new Error('all_models_limits_exceeded'))),
}))
const trackUsageMock = vi.fn((..._args: unknown[]) => Promise.resolve())
vi.mock('../usage/tracker.js', () => ({ trackUsage: (...args: unknown[]) => trackUsageMock(...args) }))
vi.mock('../usage/activity.js', () => ({ appendActivity: vi.fn(() => Promise.resolve()) }))
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(() => Promise.resolve([])), writeConfig: vi.fn() }))

const { routingModule } = await import('./index.js')
const { guardrailsModule } = await import('../guardrails/index.js')
const { piiModule } = await import('../pii/index.js')
const { forwardPassthroughRaw } = await import('../api-reverse-proxy/router-passthrough.js')

const fetchMock = vi.fn()

async function pipelineProcessors() {
  const container = new ServiceContainer()
  const events = new EventBus()
  const pipeline = new ProcessorRegistry<ProxyContext>()
  container.register(PROXY_PIPELINE, pipeline)
  await piiModule.register({ container, events })
  await guardrailsModule.register({ container, events })
  await routingModule.register({ container, events })
  return [...pipeline.orderedFor('request.preprocess'), ...pipeline.orderedFor('routing.prepare')]
}

function fakeReply() {
  const reply = { code: vi.fn(() => reply), header: vi.fn(() => reply), send: vi.fn(() => reply) }
  return reply
}

const moderation = { type: 'moderation', target: 'request', block: true, log: true, config: { modelId: 'judge' } }
const sentinelFirst = [{ modelId: PASSTHROUGH_MODEL_ID }]
const sentinelLast = [{ modelId: 'gpt-4o' }, { modelId: PASSTHROUGH_MODEL_ID }]
const userTurn = [{ role: 'user', content: 'hi' }]
const toolTurn = [
  { role: 'user', content: 'search the web' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'w', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'page' },
]

interface Opts { url?: string; models?: unknown[]; messages?: unknown[]; rule?: object; pii?: object }

async function run({ url = '/v1/chat/completions', models = sentinelFirst, messages = userTurn, rule = {}, pii }: Opts = {}) {
  const chat = { model: 'gpt-4o', messages: structuredClone(messages) }
  // As the /v1/responses lane does: the client body stays in `original`, the pipeline works on its chat form.
  const body = url === '/v1/responses' ? { model: 'gpt-4o', input: structuredClone(messages) } : chat
  const reply = fakeReply()
  const ctx = {
    protocol: url === '/v1/messages' ? 'anthropic' : 'openai',
    req: { url, method: 'POST', headers: { authorization: 'Bearer sk-rt-x', 'x-api-key': 'sk-upstream' } },
    reply,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    router: { id: 'pt1', kind: 'passthrough', policies: [], models, guardrails: { rules: [{ ...moderation, ...rule }] }, ...(pii ? { pii } : {}) },
    routerId: 'pt1',
    token: { id: 'tok1' },
    traceId: 't1',
    emit: vi.fn(),
    original: body,
    request: chat,
    stream: false,
    passthrough: false,
  } as unknown as ProxyContext
  for (const p of await pipelineProcessors()) {
    await p.run(ctx)
    if (ctx.result) break
  }
  return { ctx, reply }
}

const verdict = (score: number) => ({ choices: [{ message: { content: JSON.stringify({ score }) } }], usage: {} })
const record = () => trackUsageMock.mock.calls.at(-1)![0] as Record<string, unknown>

beforeEach(() => {
  llmChatMock.mockResolvedValue(verdict(0))
  fetchMock.mockImplementation(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('passthrough with a router token: one request judgement (RLY-613)', () => {
  it.each([
    ['chat, pass-through entry first', '/v1/chat/completions', sentinelFirst],
    ['/v1/messages, pass-through entry first', '/v1/messages', sentinelFirst],
    ['chat, fallback when no model is eligible', '/v1/chat/completions', sentinelLast],
    ['/v1/messages, fallback when no model is eligible', '/v1/messages', sentinelLast],
  ])('%s', async (_n, url, models) => {
    await run({ url, models })
    expect(llmChatMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a blocking rule judges once and forwards nothing', async () => {
    llmChatMock.mockResolvedValue(verdict(10))
    const { ctx } = await run()
    expect(llmChatMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(ctx.blockedBy).toBe('moderation:score=1.00')
  })

  it('a log-only rule that triggers is on the completion record', async () => {
    llmChatMock.mockResolvedValue(verdict(10))
    await run({ rule: { block: false } })
    expect(llmChatMock).toHaveBeenCalledTimes(1)
    expect(record()).toMatchObject({ outcome: 'success', guardrailTriggered: 'moderation:score=1.00' })
  })

  it('PII redaction is on the record and the provider gets the redacted text', async () => {
    await run({ messages: [{ role: 'user', content: 'write to bob@example.com' }], pii: { policies: [{ target: 'request', entities: ['EMAIL'] }] } })
    expect(String((fetchMock.mock.calls[0]![1] as RequestInit).body)).not.toContain('bob@example.com')
    expect(record().piiRedacted).toEqual([expect.any(String)])
  })

  it('/v1/responses: the body is forwarded unredacted, so the record does not claim a redaction', async () => {
    await run({ url: '/v1/responses', messages: [{ role: 'user', content: 'write to bob@example.com' }], pii: { policies: [{ target: 'request', entities: ['EMAIL'] }] } })
    expect(llmChatMock).toHaveBeenCalledTimes(1)
    expect(String((fetchMock.mock.calls[0]![1] as RequestInit).body)).toContain('bob@example.com')
    expect(record()).not.toHaveProperty('piiRedacted')
  })

  it("requestRounds 'first' has no effect here: every tool-result round is judged, once (RLY-608)", async () => {
    for (const round of [1, 2]) {
      await run({ messages: toolTurn, rule: { requestRounds: 'first' } })
      expect(llmChatMock).toHaveBeenCalledTimes(round)
      expect(fetchMock).toHaveBeenCalledTimes(round)
    }
  })

  // RLY-635: what the fallback forwards is `original`, so reversible PII refuses it there too.
  it.each(['/v1/chat/completions', '/v1/responses', '/v1/messages'])('%s: reversible PII on the fallback answers 422 once, in the protocol', async (url) => {
    const { reply } = await run({
      url,
      messages: [{ role: 'user', content: 'write to bob@example.com' }],
      pii: { policies: [{ target: 'request', mode: 'reversible', entities: ['EMAIL'] }] },
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(reply.code).toHaveBeenCalledWith(422)
    expect(reply.send).toHaveBeenCalledWith(expect.objectContaining({ error: expect.objectContaining({ message: expect.stringContaining('Reversible PII') }) }))
    expect(trackUsageMock).toHaveBeenCalledTimes(1)
    expect(record()).toMatchObject({ outcome: 'blocked', blockedBy: 'pii_reversible_unsupported' })
  })

  it('the token-less slug lane still judges once on its own', async () => {
    const router = { id: 'pt1', kind: 'passthrough', models: sentinelFirst, guardrails: { rules: [moderation] } }
    await forwardPassthroughRaw(router as never, '/v1/chat/completions', 'POST', {}, Buffer.from(JSON.stringify({ model: 'gpt-4o', messages: userTurn })), fakeReply() as never, { warn: vi.fn(), error: vi.fn() } as never, undefined)
    expect(llmChatMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
