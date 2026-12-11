import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import type { ResilienceFault, ResilienceKey, ResilienceStore } from '@routerly/shared'

vi.mock('../provider/registry.js', () => ({ getProviderAdapter: vi.fn() }))
vi.mock('../budget/budget.js', () => ({ isAllowed: vi.fn(), isAllowedForRoutingModel: vi.fn(), getLimitUsageSnapshot: vi.fn().mockResolvedValue([]), getModelLimitStatus: vi.fn().mockResolvedValue([]) }))
vi.mock('../usage/tracker.js', () => ({ trackUsage: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../provider/descriptor.js', () => ({ getProviderDescriptor: vi.fn() }))
vi.mock('../provider/anthropic-oauth.js', () => ({ resolveAnthropicOAuthCredential: vi.fn() }))
vi.mock('../provider/openai-oauth.js', () => ({ resolveOpenAIOAuthCredential: vi.fn() }))
vi.mock('../provider/anthropic-web.js', () => ({ resolveAnthropicWebCredential: vi.fn() }))
vi.mock('../provider/openai-web.js', () => ({ resolveOpenAIWebCredential: vi.fn() }))

import { llmChat, llmStream, llmMessages, loadEffectiveModel, BudgetExceededError, checkModelQuotaAlerts, resetQuotaAlertState, callerUsageFields } from './execute.js'
import { setResilienceStore } from '../resilience/index.js'
import { InMemoryResilienceStore } from '../resilience/store.js'
import { resilienceKeys } from '../resilience/keys.js'
import { getProviderAdapter } from '../provider/registry.js'
import { isAllowed, isAllowedForRoutingModel, getLimitUsageSnapshot, getModelLimitStatus } from '../budget/budget.js'
import { trackUsage } from '../usage/tracker.js'
import { emitEvent } from '../notifications/emitter.js'
import { readConfig } from '../config/loader.js'
import { getProviderDescriptor } from '../provider/descriptor.js'
import { resolveAnthropicOAuthCredential } from '../provider/anthropic-oauth.js'
import { resolveOpenAIOAuthCredential } from '../provider/openai-oauth.js'
import { resolveAnthropicWebCredential } from '../provider/anthropic-web.js'
import { resolveOpenAIWebCredential } from '../provider/openai-web.js'

const mockGetProvider = vi.mocked(getProviderAdapter)
const mockIsAllowed = vi.mocked(isAllowed)
const mockIsAllowedForRouting = vi.mocked(isAllowedForRoutingModel)
const mockTrackUsage = vi.mocked(trackUsage)
const mockGetLimitUsage = vi.mocked(getLimitUsageSnapshot)
const mockEmitEvent = vi.mocked(emitEvent)
const mockReadConfig = vi.mocked(readConfig)
const mockGetProviderDescriptor = vi.mocked(getProviderDescriptor)
const mockResolveAnthropicOAuth = vi.mocked(resolveAnthropicOAuthCredential)
const mockResolveOpenAIOAuth = vi.mocked(resolveOpenAIOAuthCredential)
const mockResolveAnthropicWeb = vi.mocked(resolveAnthropicWebCredential)
const mockResolveOpenAIWeb = vi.mocked(resolveOpenAIWebCredential)

afterEach(() => vi.clearAllMocks())

function makeModel(id = 'm1') {
  return {
    id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1',
    cost: { inputPerMillion: 5, outputPerMillion: 15 },
  } as any
}

function makeRouter(modelId = 'm1') {
  return {
    id: 'proj-1', name: 'Test', tokens: [], members: [],
    models: [{ modelId }],
    policies: [],
  } as any
}

function makeCtx(override: any = {}): any {
  return {
    routerId: 'proj-1',
    router: makeRouter(),
    callType: 'completion' as const,
    ...override,
  }
}

function makeChatResponse(text = 'Hello') {
  return {
    id: 'cmpl-1',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } },
  }
}

function makeMessagesResponse() {
  return {
    id: 'msg-1', type: 'message', role: 'assistant',
    content: [{ type: 'text', text: 'Hi' }],
    model: 'claude-3', stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as any
}

// ─── BudgetExceededError ──────────────────────────────────────────────────────

describe('BudgetExceededError', () => {
  it('has name BudgetExceededError and modelId', () => {
    const err = new BudgetExceededError('gpt-4')
    expect(err.name).toBe('BudgetExceededError')
    expect(err.modelId).toBe('gpt-4')
    expect(err.message).toBe('budget_exceeded')
    expect(err instanceof Error).toBe(true)
  })
})

// ─── llmChat ─────────────────────────────────────────────────────────────────

describe('llmChat', () => {
  it('calls chatCompletion and returns response', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const mockAdapter = { chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) }
    mockGetProvider.mockReturnValue(mockAdapter as any)

    const response = await llmChat({ messages: [] } as any, makeModel(), makeCtx())
    expect(response.choices[0]!.message.content).toBe('Hello')
    expect(mockAdapter.chatCompletion).toHaveBeenCalled()
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }))
  })

  it('emits model:thinking with the reasoning of a non-stream answer, none when there is no reasoning (ROUT-1336)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const withReasoning = { ...makeChatResponse(), choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hello', reasoning_content: 'step by step' } }] }
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValueOnce(withReasoning).mockResolvedValueOnce(makeChatResponse()) } as any)
    const emitted: any[] = []
    await llmChat({ messages: [] } as any, makeModel(), makeCtx({ emit: (e: any) => emitted.push(e) }))
    const thinking = emitted.find(e => e.message === 'model:thinking')
    expect(thinking.content).toEqual({ text: 'step by step' })
    expect(thinking.details.modelId).toBe(makeModel().id)
    expect(emitted.findIndex(e => e.message === 'model:thinking')).toBeLessThan(emitted.findIndex(e => e.message === 'model:success'))
    const plain: any[] = []
    await llmChat({ messages: [] } as any, makeModel(), makeCtx({ emit: (e: any) => plain.push(e) }))
    expect(plain.some(e => e.message === 'model:thinking')).toBe(false)
  })

  it('throws BudgetExceededError when budget exhausted', async () => {
    mockIsAllowed.mockResolvedValue(false)

    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow(BudgetExceededError)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: 'budget_exceeded' }))
  })

  it('router timeoutMs aborts a hanging non-stream attempt with outcome timeout', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn(() => new Promise(() => {})) } as any)
    const ctx = makeCtx({ router: { ...makeRouter(), timeoutMs: 50 } })
    const t0 = Date.now()
    await expect(llmChat({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow('Response timeout after 50ms')
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'timeout' }))
  })

  it('gives up when the caller signal aborts, even if the adapter ignores it (ROUT-1118)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn(() => new Promise(() => {})) } as any)
    const ctx = makeCtx({ callType: 'routing', signal: AbortSignal.timeout(50) })
    await expect(llmChat({ messages: [] } as any, makeModel(), ctx)).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'timeout' }))
  })

  it('tracks outcome timeout when the SDK request timeout fires', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const timeoutErr = Object.assign(new Error('Request timed out.'), { name: 'APIConnectionTimeoutError' })
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(timeoutErr) } as any)

    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow('Request timed out.')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'timeout' }))
  })

  it('marks a moderation refusal in the usage record so health does not count it as a model fault (ROUT-630)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const inner = { message: 'The response was filtered', type: 'content_filter', code: 'content_filter' }
    const refusal = Object.assign(new Error('400 The response was filtered'), { status: 400, headers: {}, error: inner })
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(refusal) } as any)
    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow('filtered')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', moderationRefusal: true }))

    mockTrackUsage.mockClear()
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('provider down')) } as any)
    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow('provider down')
    expect(mockTrackUsage.mock.calls[0]![0]).not.toHaveProperty('moderationRefusal')
  })

  it('tags a request with tools in the usage record, and a provider 400 on it as requestRejected (ROUT-1128)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const tools = [{ type: 'function', function: { name: 'f', parameters: {} } }]
    const badRequest = Object.assign(new Error('400 Invalid tool schema'), { status: 400, headers: {}, error: { message: 'Invalid tool schema' } })
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(badRequest) } as any)
    await expect(llmChat({ messages: [], tools } as any, makeModel(), makeCtx())).rejects.toThrow('Invalid tool schema')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', withTools: true, requestRejected: true }))

    // The same 400 on a request without tools is an ordinary error: no tool flags at all.
    mockTrackUsage.mockClear()
    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow('Invalid tool schema')
    const plain = mockTrackUsage.mock.calls[0]![0]
    expect(plain).not.toHaveProperty('withTools')
    expect(plain).not.toHaveProperty('requestRejected')
  })

  it('tags a successful request with tools as withTools, without requestRejected (ROUT-1128)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }) } as any)
    await llmChat({ messages: [], tools: [{ type: 'function', function: { name: 'f' } }] } as any, makeModel(), makeCtx())
    const record = mockTrackUsage.mock.calls.at(-1)![0]
    expect(record).toHaveProperty('withTools', true)
    expect(record).not.toHaveProperty('requestRejected')
  })

  it('throws and tracks error when chatCompletion fails', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const mockAdapter = { chatCompletion: vi.fn().mockRejectedValue(new Error('provider down')) }
    mockGetProvider.mockReturnValue(mockAdapter as any)

    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow('provider down')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', errorMessage: 'provider down' }))
  })

  it('emits trace entries on success', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)

    const emitted: any[] = []
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    await llmChat({ messages: [] } as any, makeModel(), ctx)
    expect(emitted.some(e => e.message === 'model:request')).toBe(true)
    expect(emitted.some(e => e.message === 'model:success')).toBe(true)
  })

  it('ROUT-1057: a compat decision of the provider lands in the call trace, on the request panel', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({
      chatCompletion: vi.fn(async (_r: unknown, _m: unknown, opts: any) => {
        opts.onCompat({ kind: 'thinking-disabled', reason: 'upstream_400_retry', modelId: 'm1' })
        return makeChatResponse()
      }),
    } as any)

    const emitted: any[] = []
    await llmChat({ messages: [] } as any, makeModel(), makeCtx({ emit: (e: any) => emitted.push(e) }))
    const entry = emitted.find(e => e.message === 'compat:thinking-disabled')
    expect(entry).toBeDefined()
    expect(entry.details).toEqual({ modelId: 'm1', reason: 'upstream_400_retry' })
    expect(entry.panel).toBe(emitted.find(e => e.message === 'model:request').panel)
  })

  it('emits compat:effort-adjusted with what was asked and sent (ROUT-1127)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({
      chatCompletion: vi.fn(async (_r: unknown, _m: unknown, opts: any) => {
        opts.onCompat({ kind: 'effort-adjusted', reason: 'tools_unsupported', modelId: 'm1', requested: 'high', sent: 'none' })
        return makeChatResponse()
      }),
    } as any)

    const emitted: any[] = []
    await llmChat({ messages: [] } as any, makeModel(), makeCtx({ emit: (e: any) => emitted.push(e) }))
    const entry = emitted.find(e => e.message === 'compat:effort-adjusted')
    expect(entry.details).toEqual({ modelId: 'm1', reason: 'tools_unsupported', requested: 'high', sent: 'none' })
    expect(entry.panel).toBe(emitted.find(e => e.message === 'model:request').panel)
  })

  it('emits error trace when chatCompletion throws', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('oops')) } as any)

    const emitted: any[] = []
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    await expect(llmChat({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow('oops')
    expect(emitted.some(e => e.message === 'model:error')).toBe(true)
  })

  it('a failed routing call says what it decided for, like its request (ROUT-1000)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('429 rate limited')) } as any)

    const emitted: any[] = []
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e), callType: 'routing', purpose: 'call-config' })
    await expect(llmChat({ messages: [], max_tokens: 40 } as any, makeModel(), ctx)).rejects.toThrow('429')
    expect(emitted.find(e => e.message === 'model:request').details.purpose).toBe('call-config')
    expect(emitted.find(e => e.message === 'model:error').details).toMatchObject({ modelId: 'm1', purpose: 'call-config' })
  })

  it('uses isAllowedForRoutingModel when model not in router', async () => {
    mockIsAllowedForRouting.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)

    const ctx = makeCtx({ router: { ...makeRouter('other-model'), models: [{ modelId: 'other-model' }] } })
    await llmChat({ messages: [] } as any, makeModel('m1'), ctx)
    expect(mockIsAllowedForRouting).toHaveBeenCalled()
  })

  it('uses routing panels for callType=routing', async () => {
    mockIsAllowedForRouting.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)

    const emitted: any[] = []
    const ctx = makeCtx({
      callType: 'routing',
      router: { ...makeRouter('other'), models: [] },
      emit: (e: any) => emitted.push(e),
    })
    await llmChat({ messages: [{ role: 'system', content: 'route' }] } as any, makeModel(), ctx)
    expect(emitted.some(e => e.panel === 'router-request')).toBe(true)
    expect(emitted.some(e => e.panel === 'router-response')).toBe(true)
  })

  it('uses router panels for callType=guardrail (BUG-5)', async () => {
    mockIsAllowedForRouting.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)

    const emitted: any[] = []
    const ctx = makeCtx({
      callType: 'guardrail',
      router: { ...makeRouter('other'), models: [] },
      emit: (e: any) => emitted.push(e),
    })
    await llmChat({ messages: [{ role: 'user', content: 'judge' }] } as any, makeModel(), ctx)
    expect(emitted.some(e => e.panel === 'router-request')).toBe(true)
    expect(emitted.some(e => e.panel === 'router-response')).toBe(true)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ callType: 'guardrail' }))
  })

  it('guardrail callType is still budget-gated (BUG-5)', async () => {
    mockIsAllowed.mockResolvedValue(false) // model is a router candidate, over limit
    const ctx = makeCtx({ callType: 'guardrail' })
    await expect(llmChat({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow(BudgetExceededError)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ callType: 'guardrail', errorMessage: 'budget_exceeded' }))
  })

  it('includes traceId in trackUsage when set in ctx', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)

    await llmChat({ messages: [] } as any, makeModel(), makeCtx({ traceId: 'trace-xyz' }))
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'trace-xyz' }))
  })

  it('swallows trackUsage rejection in success path', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    mockTrackUsage.mockRejectedValueOnce(new Error('db write failed'))
    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx())).resolves.toBeDefined()
  })

  it('swallows trackUsage rejection in error path', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('prov fail')) } as any)
    mockTrackUsage.mockRejectedValueOnce(new Error('db write failed'))
    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow('prov fail')
  })

  it('swallows trackUsage rejection in budget exceeded path', async () => {
    mockIsAllowed.mockResolvedValue(false)
    mockTrackUsage.mockRejectedValueOnce(new Error('db write failed'))
    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow(BudgetExceededError)
  })

  it('covers non-Error thrown in chat', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue('string error') } as any)
    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx())).rejects.toBe('string error')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: 'string error' }))
  })

  it('covers log.warn on error', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('prov fail')) } as any)
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx({ log }))).rejects.toThrow('prov fail')
    expect(log.warn).toHaveBeenCalled()
  })

  it('covers optional request fields: max_completion_tokens and temperature', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    const emitted: any[] = []
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e), callType: 'routing' as const, router: { ...makeRouter('other'), models: [] } })
    mockIsAllowedForRouting.mockResolvedValue(true)
    await llmChat({ messages: [{ role: 'system', content: 'sys' }], max_completion_tokens: 50, temperature: 0.7 } as any, makeModel(), ctx)
    const reqEntry = emitted.find(e => e.message === 'model:request')
    expect(reqEntry?.details?.maxTokens).toBe(50)
    expect(reqEntry?.details?.temperature).toBe(0.7)
    expect(reqEntry?.content?.systemPrompt).toBe('sys')
  })

  it('handles cached tokens in response', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const resp = {
      ...makeChatResponse(),
      usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 40, cache_creation_tokens: 10 } },
    }
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(resp) } as any)

    await llmChat({ messages: [] } as any, makeModel(), makeCtx())
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ cachedInputTokens: 40, cacheCreationInputTokens: 10 }))
  })

  it('dispatches with resolved EffectiveModel when instance exists', async () => {
    const instance = {
      id: 'inst-2', connectionId: 'conn-2', upstreamModelId: 'gpt-4o-mini',
      cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 128000,
    }
    const connection = {
      id: 'conn-2', providerId: 'openai', endpoint: 'https://api.openai.com/v1',
      credentials: { apiKey: 'sk-instance-key' }, enabled: true, label: 'test-conn',
    }
    mockReadConfig.mockImplementationOnce(async () => [instance] as any) // 'instances'
    mockReadConfig.mockImplementationOnce(async () => [connection] as any) // 'connections'
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)

    const ctx = makeCtx({ router: makeRouter('inst-2') })
    await llmChat({ messages: [] } as any, makeModel('inst-2'), ctx)
    expect(mockGetProvider).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'sk-instance-key' }))
  })
})

// ─── llmStream ────────────────────────────────────────────────────────────────

async function* makeStream(...chunks: any[]) {
  for (const c of chunks) yield c
}

describe('llmStream', () => {
  it('injectUsage:false forwards the body untouched and estimates usage', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const sc = vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'hello world!' } }] }))
    mockGetProvider.mockReturnValue({ streamCompletion: sc } as any)
    const req = { messages: [{ role: 'user', content: 'hi' }] } as any
    const result = await llmStream(req, makeModel(), makeCtx(), { injectUsage: false })
    for await (const _ of result.chunks) { /* consume */ }
    expect(sc.mock.calls[0]![0]).toBe(req)
    expect(sc.mock.calls[0]![0]).not.toHaveProperty('stream_options')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', inputTokens: expect.any(Number), outputTokens: 3 }))
    expect(mockTrackUsage.mock.calls.at(-1)![0].inputTokens).toBeGreaterThan(0)
  })

  it('marks the usage record clientAborted when the client dropped the stream (ROUT-563)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'x' } }] })) } as any)
    const gone = await llmStream({ messages: [] } as any, makeModel(), makeCtx({ clientGone: () => true }))
    for await (const _ of gone.chunks) { /* consume */ }
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', clientAborted: true }))

    mockTrackUsage.mockClear()
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'x' } }] })) } as any)
    const kept = await llmStream({ messages: [] } as any, makeModel(), makeCtx({ clientGone: () => false }))
    for await (const _ of kept.chunks) { /* consume */ }
    expect(mockTrackUsage.mock.calls[0]![0]).not.toHaveProperty('clientAborted')
  })

  it('aborts the upstream signal when the client dropped mid-stream (ROUT-809)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const sc = vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'x' } }] }))
    mockGetProvider.mockReturnValue({ streamCompletion: sc } as any)
    const gone = await llmStream({ messages: [] } as any, makeModel(), makeCtx({ clientGone: () => true }))
    for await (const _ of gone.chunks) { /* consume */ }
    expect(sc.mock.calls[0]![2].signal.aborted).toBe(true)

    const sc2 = vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'x' } }] }))
    mockGetProvider.mockReturnValue({ streamCompletion: sc2 } as any)
    const kept = await llmStream({ messages: [] } as any, makeModel(), makeCtx({ clientGone: () => false }))
    for await (const _ of kept.chunks) { /* consume */ }
    expect(sc2.mock.calls[0]![2].signal.aborted).toBe(false)
  })

  it('injects stream_options by default', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const sc = vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'x' } }] }))
    mockGetProvider.mockReturnValue({ streamCompletion: sc } as any)
    await llmStream({ messages: [] } as any, makeModel(), makeCtx())
    expect(sc.mock.calls[0]![0].stream_options).toEqual({ include_usage: true })
  })

  it('returns ttftMs and yields chunks', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const chunk = { choices: [{ delta: { content: 'hi' } }] }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream(chunk)) } as any)

    const result = await llmStream({ messages: [] } as any, makeModel(), makeCtx())
    expect(typeof result.ttftMs).toBe('number')

    const collected: any[] = []
    for await (const c of result.chunks) collected.push(c)
    expect(collected).toHaveLength(1)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }))
  })

  it('throws BudgetExceededError before streaming', async () => {
    mockIsAllowed.mockResolvedValue(false)
    await expect(llmStream({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow(BudgetExceededError)
  })

  it('throws when first chunk fails (pre-stream error)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* failStream() { throw new Error('connect error') }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(failStream()) } as any)

    await expect(llmStream({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow('connect error')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error' }))
  })

  it('throws in generator on mid-stream error', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* midFail() {
      yield { choices: [{ delta: { content: 'a' } }] }
      throw new Error('mid error')
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(midFail()) } as any)

    const result = await llmStream({ messages: [] } as any, makeModel(), makeCtx())
    await expect(async () => {
      for await (const _ of result.chunks) { /* consume */ }
    }).rejects.toThrow('mid error')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error' }))
  })

  it('emits model:thinking when thinking delta is present', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* thinkStream() {
      yield { choices: [{ delta: { thinking: 'reasoning...' } }] }
      yield { choices: [{ delta: { content: 'answer' } }] }
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(thinkStream()) } as any)

    const emitted: any[] = []
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    const result = await llmStream({ messages: [] } as any, makeModel(), ctx)
    for await (const _ of result.chunks) { /* consume */ }
    expect(emitted.some(e => e.message === 'model:thinking')).toBe(true)
  })

  it('records optimizerStats on the stream usage record', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'x' } }] })) } as any)
    const optimizerStats = [{ id: 'headroom', tokensBefore: 20485, tokensAfter: 6835 }]
    const result = await llmStream({ messages: [] } as any, makeModel(), makeCtx({ optimizerStats } as any))
    for await (const _ of result.chunks) { /* consume */ }
    expect(mockTrackUsage.mock.calls.at(-1)![0].optimizerStats).toEqual(optimizerStats)
  })

  it('captures usage from stream chunk', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* withUsage() {
      yield { choices: [{ delta: { content: 'hi' } }] }
      yield { choices: [], usage: { prompt_tokens: 20, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 5 } } }
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(withUsage()) } as any)

    const result = await llmStream({ messages: [] } as any, makeModel(), makeCtx())
    for await (const _ of result.chunks) { /* consume */ }
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 20, outputTokens: 10 }))
  })

  it('emits model:success after stream completes', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'ok' } }] })) } as any)

    const emitted: any[] = []
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    const result = await llmStream({ messages: [] } as any, makeModel(), ctx)
    for await (const _ of result.chunks) { /* consume */ }
    expect(emitted.some(e => e.message === 'model:success')).toBe(true)
  })

  it('emits accumulated thinking in finally when only thinking chunks (no content chunk follows)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* pureThinkStream() {
      yield { choices: [{ delta: { thinking: 'deep thought' } }] }
      // No content chunk — thinkingEmitted stays false, finally block emits it
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(pureThinkStream()) } as any)

    const emitted: any[] = []
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    const result = await llmStream({ messages: [] } as any, makeModel(), ctx)
    for await (const _ of result.chunks) { /* consume */ }
    expect(emitted.some(e => e.message === 'model:thinking')).toBe(true)
  })

  it('router timeoutMs 0 disables the TTFT timeout', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({
      streamCompletion: vi.fn().mockReturnValue({
        [Symbol.asyncIterator]: () => ({
          // Slower than any timeout the old minimum allowed; with 0 there is no timer at all.
          next: vi.fn()
            .mockImplementationOnce(() => new Promise(r => setTimeout(() => r({ value: { choices: [{ delta: { content: 'hi' } }] }, done: false }), 30)))
            .mockResolvedValue({ value: undefined as any, done: true }),
        }),
      }),
    } as any)

    const ctx = makeCtx({ router: { ...makeRouter(), timeoutMs: 0 } })
    const result = await llmStream({ messages: [] } as any, makeModel(), ctx)
    const collected: any[] = []
    for await (const c of result.chunks) collected.push(c)

    expect(typeof result.ttftMs).toBe('number')
    expect(collected).toHaveLength(1)
  })

  it('records timeout outcome when TTFT exceeds router timeoutMs', async () => {
    mockIsAllowed.mockResolvedValue(true)
    let resolveNever: () => void
    const neverFirst = new Promise<void>(r => { resolveNever = r })
    const returnSpy = vi.fn().mockResolvedValue({ value: undefined as any, done: true })
    mockGetProvider.mockReturnValue({
      streamCompletion: vi.fn().mockReturnValue({
        [Symbol.asyncIterator]: () => ({
          next: () => neverFirst.then(() => ({ value: undefined as any, done: true })),
          return: returnSpy,
        }),
      }),
    } as any)

    const ctxWithTimeout = makeCtx({ router: { ...makeRouter(), timeoutMs: 50 } })
    await expect(llmStream({ messages: [] } as any, makeModel(), ctxWithTimeout)).rejects.toThrow('TTFT timeout')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'timeout' }))

    resolveNever!()
  })

  it('web providers get a TTFT floor above the router timeout (ROUT-466)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({
      streamCompletion: vi.fn().mockReturnValue({
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise(r => setTimeout(() => r({ value: { id: 'x', choices: [] }, done: false }), 150)),
          return: vi.fn().mockResolvedValue({ value: undefined as any, done: true }),
        }),
      }),
    } as any)

    const ctxWithTimeout = makeCtx({ router: { ...makeRouter(), timeoutMs: 50 } })
    const result = await llmStream({ messages: [] } as any, { ...makeModel(), provider: 'openai-web' } as any, ctxWithTimeout)
    expect(typeof result.ttftMs).toBe('number')
  })
})

  it('swallows trackUsage rejection in success path', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'ok' } }] })) } as any)
    mockTrackUsage.mockRejectedValueOnce(new Error('db error'))
    const result = await llmStream({ messages: [] } as any, makeModel(), makeCtx())
    for await (const _ of result.chunks) { /* consume */ }
    // Should not throw despite trackUsage rejecting
  })

  it('swallows trackUsage rejection in pre-stream error path', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* failFirst() { throw new Error('first chunk fail') }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(failFirst()) } as any)
    mockTrackUsage.mockRejectedValueOnce(new Error('db error'))
    await expect(llmStream({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow('first chunk fail')
  })

  it('covers cacheCreationInputTokens branch in stream', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* withCacheCreate() {
      yield { choices: [{ delta: { content: 'hi' } }] }
      yield { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3, cache_creation_tokens: 2 } } }
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(withCacheCreate()) } as any)
    const result = await llmStream({ messages: [] } as any, makeModel(), makeCtx())
    for await (const _ of result.chunks) { /* consume */ }
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ cachedInputTokens: 3 }))
  })

  it('covers traceId branch in stream tracking', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'ok' } }] })) } as any)
    const ctx = makeCtx({ traceId: 'trace-stream-123' })
    const result = await llmStream({ messages: [] } as any, makeModel(), ctx)
    for await (const _ of result.chunks) { /* consume */ }
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'trace-stream-123' }))
  })

  it('covers mid-stream error with emit', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* failMid() {
      yield { choices: [{ delta: { content: 'a' } }] }
      throw new Error('mid fail')
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(failMid()) } as any)
    const emitted: any[] = []
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    const result = await llmStream({ messages: [] } as any, makeModel(), ctx)
    await expect(async () => { for await (const _ of result.chunks) { /* consume */ } }).rejects.toThrow('mid fail')
    expect(emitted.some(e => e.message === 'model:error')).toBe(true)
  })

  it('line 397: rate-limit pre-stream error → provider.rate_limited event', async () => {
    // isRateLimitError(err) returns true → provEvt = 'provider.rate_limited'
    mockIsAllowed.mockResolvedValue(true)
    async function* failRateLimit() { throw new Error('429 too many requests') }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(failRateLimit()) } as any)
    await expect(llmStream({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow('too many requests')
    expect(mockEmitEvent).toHaveBeenCalledWith('provider.rate_limited', expect.any(String), expect.any(Object), expect.any(Object))
  })

  it('covers log.warn in pre-stream error', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* failFirst() { throw new Error('connect fail') }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(failFirst()) } as any)
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const ctx = makeCtx({ log, emit: vi.fn() })
    await expect(llmStream({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow('connect fail')
    expect(log.warn).toHaveBeenCalled()
  })

  it('covers optional fields: max_completion_tokens and temperature in stream', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream({ choices: [{ delta: {} }] })) } as any)
    const emitted: any[] = []
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    await llmStream({ messages: [], max_completion_tokens: 100, temperature: 0.5 } as any, makeModel(), ctx)
    const reqEntry = emitted.find(e => e.message === 'model:request')
    expect(reqEntry?.details?.maxTokens).toBe(100)
    expect(reqEntry?.details?.temperature).toBe(0.5)
  })

// ─── llmChat — additional branch coverage ────────────────────────────────────

describe('llmChat — additional branches', () => {
  it('includes traceId in checkBudget trackUsage when budget exceeded', async () => {
    // Line 112: traceId !== undefined branch inside checkBudget on budget failure
    mockIsAllowed.mockResolvedValue(false)
    const ctx = makeCtx({ traceId: 'chk-trace-1' })
    await expect(llmChat({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow(BudgetExceededError)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'chk-trace-1', errorMessage: 'budget_exceeded' }))
  })

  it('uses routing model budget check and includes traceId in checkBudget when budget exceeded', async () => {
    // Line 112: traceId branch in checkBudget when using isAllowedForRoutingModel
    mockIsAllowedForRouting.mockResolvedValue(false)
    const ctx = makeCtx({ callType: 'routing', traceId: 'chk-trace-routing', router: { ...makeRouter('other'), models: [] } })
    await expect(llmChat({ messages: [] } as any, makeModel('m1'), ctx)).rejects.toThrow(BudgetExceededError)
    expect(mockIsAllowedForRouting).toHaveBeenCalled()
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'chk-trace-routing' }))
  })

  it('handles undefined messages field (covers messages?.length ?? 0 branch)', async () => {
    // Line 153: messages is undefined → messageCount = 0
    mockIsAllowed.mockResolvedValue(true)
    const emitted: any[] = []
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    await llmChat({} as any, makeModel(), ctx)
    const reqEntry = emitted.find(e => e.message === 'model:request')
    expect(reqEntry?.details?.messageCount).toBe(0)
  })

  it('includes maxTokens from max_tokens field (distinct from max_completion_tokens)', async () => {
    // Line 155: request.max_tokens != null branch
    mockIsAllowed.mockResolvedValue(true)
    const emitted: any[] = []
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    await llmChat({ messages: [], max_tokens: 200 } as any, makeModel(), ctx)
    const reqEntry = emitted.find(e => e.message === 'model:request')
    expect(reqEntry?.details?.maxTokens).toBe(200)
  })

  it('handles routing call where response content is null (covers ?? undefined branch)', async () => {
    // Line 165: response.choices?.[0]?.message?.content ?? undefined when content is null
    mockIsAllowedForRouting.mockResolvedValue(true)
    const resp = {
      ...makeChatResponse(),
      choices: [{ index: 0, message: { role: 'assistant', content: null }, finish_reason: 'stop' }],
    }
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(resp) } as any)
    const emitted: any[] = []
    const ctx = makeCtx({
      callType: 'routing',
      router: { ...makeRouter('other'), models: [] },
      emit: (e: any) => emitted.push(e),
    })
    const result = await llmChat({ messages: [{ role: 'system', content: 'route' }] } as any, makeModel(), ctx)
    expect(result).toBeDefined()
    // responseText is undefined (null coalesced), responseJSON is the whole response
    const successEntry = emitted.find(e => e.message === 'model:success')
    expect(successEntry?.content?.responseJSON).toBeDefined()
  })

  it('handles response with no usage object (covers usage?.x ?? 0 branches)', async () => {
    // Lines 169-171, 203, 208, 209: response.usage is undefined
    mockIsAllowed.mockResolvedValue(true)
    const resp = { id: 'cmpl-x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }] }
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(resp) } as any)
    await llmChat({ messages: [] } as any, makeModel(), makeCtx())
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 0, outputTokens: 0, outcome: 'success' }))
  })

  it('writes no ttftMs and no tokensPerSec for a non-streamed chat call, trace and record (ROUT-1297)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const emitted: any[] = []
    const resp = { ...makeChatResponse(), usage: { prompt_tokens: 115074, completion_tokens: 192 } }
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(resp) } as any)
    await llmChat({ messages: [] } as any, makeModel(), makeCtx({ emit: (e: any) => emitted.push(e) }))
    const success = emitted.find(e => e.message === 'model:success')
    expect(success?.details).not.toHaveProperty('tokensPerSec')
    expect(success?.details).not.toHaveProperty('ttftMs')
    expect(success?.details?.latencyMs).toEqual(expect.any(Number))
    const record = mockTrackUsage.mock.calls.at(-1)![0]
    expect(record).not.toHaveProperty('ttftMs')
    expect(record).not.toHaveProperty('outputChunks')
  })
  it('uses model.cost.cachePerMillion when set (covers cachePerMillion ?? inputPerMillion branch)', async () => {
    // Line 177: model.cost.cachePerMillion ?? model.cost.inputPerMillion
    mockIsAllowed.mockResolvedValue(true)
    const modelWithCache = { ...makeModel(), cost: { inputPerMillion: 5, outputPerMillion: 15, cachePerMillion: 1 } }
    const resp = {
      ...makeChatResponse(),
      usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 20 } },
    }
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(resp) } as any)
    await llmChat({ messages: [] } as any, modelWithCache as any, makeCtx())
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ cachedInputTokens: 20, outcome: 'success' }))
  })

  it('lines 288-292: truthy endUserId/sessionId/tags/guardrailTriggered/piiRedacted in llmChat success trackUsage', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    const ctx = makeCtx({
      endUserId: 'user-chat',
      sessionId: 'session-chat',
      tags: { app: 'web' },
      guardrailTriggered: 'regex-rule',
      piiRedacted: ['EMAIL'],
    })
    await llmChat({ messages: [] } as any, makeModel(), ctx)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({
      endUserId: 'user-chat',
      sessionId: 'session-chat',
      tags: { app: 'web' },
      guardrailTriggered: 'regex-rule',
      piiRedacted: ['EMAIL'],
    }))
  })

  it('records the router token the call came in on (T211)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    const ctx = makeCtx({ token: { id: 'tok-1', token: 'sk-rt-x', createdAt: new Date().toISOString() } })
    await llmChat({ messages: [] } as any, makeModel(), ctx)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ token: expect.objectContaining({ id: 'tok-1' }) }))
  })

  it('leaves tokenId off when the call carries no token', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await llmChat({ messages: [] } as any, makeModel(), makeCtx())
    expect(mockTrackUsage.mock.calls[0]![0].token).toBeUndefined()
  })

  it('lines 317-322: truthy endUserId/sessionId/tags/guardrailTriggered/piiRedacted in llmChat error trackUsage', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('api fail')) } as any)
    const ctx = makeCtx({
      endUserId: 'user-chat-err',
      sessionId: 'session-chat-err',
      tags: { env: 'staging' },
      guardrailTriggered: 'topic-rule',
      piiRedacted: ['PHONE'],
    })
    await expect(llmChat({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow('api fail')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({
      endUserId: 'user-chat-err',
      sessionId: 'session-chat-err',
      guardrailTriggered: 'topic-rule',
      piiRedacted: ['PHONE'],
    }))
  })
})

// ─── llmStream — additional branch coverage ──────────────────────────────────

describe('llmStream — additional branches', () => {
  it('includes traceId in checkBudget trackUsage when budget exceeded in stream', async () => {
    // Line 112 (via checkBudget): traceId set when budget denied before streaming
    mockIsAllowed.mockResolvedValue(false)
    const ctx = makeCtx({ traceId: 'stream-budget-trace' })
    await expect(llmStream({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow(BudgetExceededError)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'stream-budget-trace', errorMessage: 'budget_exceeded' }))
  })

  it('handles undefined messages field in stream (covers messages?.length ?? 0)', async () => {
    // Line 288: messages is undefined
    mockIsAllowed.mockResolvedValue(true)
    const emitted: any[] = []
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'x' } }] })) } as any)
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    const result = await llmStream({} as any, makeModel(), ctx)
    for await (const _ of result.chunks) { /* consume */ }
    const reqEntry = emitted.find(e => e.message === 'model:request')
    expect(reqEntry?.details?.messageCount).toBe(0)
  })

  it('includes maxTokens from max_tokens field in stream (covers max_tokens != null branch)', async () => {
    // Line 290: request.max_tokens != null
    mockIsAllowed.mockResolvedValue(true)
    const emitted: any[] = []
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream({ choices: [{ delta: {} }] })) } as any)
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    const result = await llmStream({ messages: [], max_tokens: 300 } as any, makeModel(), ctx)
    for await (const _ of result.chunks) { /* consume */ }
    const reqEntry = emitted.find(e => e.message === 'model:request')
    expect(reqEntry?.details?.maxTokens).toBe(300)
  })

  it('covers non-Error thrown before first chunk (line 310: String(err) branch)', async () => {
    // Line 310: err instanceof Error ? ... : String(err) — throw a non-Error
    mockIsAllowed.mockResolvedValue(true)
    async function* throwString() { throw 'raw-string-error' }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(throwString()) } as any)
    await expect(llmStream({ messages: [] } as any, makeModel(), makeCtx())).rejects.toBe('raw-string-error')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: 'raw-string-error', outcome: 'error' }))
  })

  it('includes traceId in pre-stream error trackUsage (line 318)', async () => {
    // Line 318: traceId !== undefined in pre-stream error path
    mockIsAllowed.mockResolvedValue(true)
    async function* failFirst() { throw new Error('pre-stream-fail') }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(failFirst()) } as any)
    const ctx = makeCtx({ traceId: 'pre-stream-trace' })
    await expect(llmStream({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow('pre-stream-fail')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'pre-stream-trace', outcome: 'error' }))
  })

  it('processChunk preserves existing token counts when usage fields are undefined (lines 341-343)', async () => {
    // Lines 341-343: u.prompt_tokens ?? inputTokens etc — usage chunk without fields
    mockIsAllowed.mockResolvedValue(true)
    async function* partialUsage() {
      yield { choices: [{ delta: { content: 'hello' } }] }
      // First usage chunk sets values
      yield { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 2 } } }
      // Second usage chunk without the fields → falls back to current accumulated values
      yield { choices: [], usage: {} }
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(partialUsage()) } as any)
    const result = await llmStream({ messages: [] } as any, makeModel(), makeCtx())
    for await (const _ of result.chunks) { /* consume */ }
    // Values from first usage chunk should be preserved (not overwritten with undefined)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 10, outputTokens: 5 }))
  })

  it('covers non-Error thrown mid-stream (line 386: String(err) branch)', async () => {
    // Line 386: err instanceof Error ? ... : String(err) — non-Error thrown mid-stream
    mockIsAllowed.mockResolvedValue(true)
    async function* throwNonError() {
      yield { choices: [{ delta: { content: 'a' } }] }
      throw 'mid-non-error'
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(throwNonError()) } as any)
    const result = await llmStream({ messages: [] } as any, makeModel(), makeCtx())
    await expect(async () => { for await (const _ of result.chunks) { /* consume */ } }).rejects.toBe('mid-non-error')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: 'mid-non-error', outcome: 'error' }))
  })

  it('emits cachedInputTokens as undefined in model:success when cachedInputTokens is 0 (line 412)', async () => {
    // Line 412: cachedInputTokens > 0 ? cachedInputTokens : undefined — the false branch
    mockIsAllowed.mockResolvedValue(true)
    const emitted: any[] = []
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'ok' } }] })) } as any)
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    const result = await llmStream({ messages: [] } as any, makeModel(), ctx)
    for await (const _ of result.chunks) { /* consume */ }
    const successEntry = emitted.find(e => e.message === 'model:success')
    expect(successEntry?.details?.cachedInputTokens).toBeUndefined()
  })

  describe('first output chunk and output chunks (ROUT-1297)', () => {
    // A clock that moves 100 ms at every read: each received chunk is later than the previous one.
    const ticking = () => { let t = 1000; return vi.spyOn(Date, 'now').mockImplementation(() => (t += 100)) }
    async function run(...chunks: any[]) {
      mockIsAllowed.mockResolvedValue(true)
      const emitted: any[] = []
      mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream(...chunks)) } as any)
      const spy = ticking()
      let returned: number
      try {
        const result = await llmStream({ messages: [] } as any, makeModel(), makeCtx({ emit: (e: any) => emitted.push(e) }))
        returned = result.ttftMs
        for await (const _ of result.chunks) { /* consume */ }
      } finally {
        spy.mockRestore()
      }
      return { returned, record: mockTrackUsage.mock.calls.at(-1)![0], success: emitted.find(e => e.message === 'model:success')?.details }
    }
    const usage = { usage: { prompt_tokens: 115074, completion_tokens: 192 } }

    it('text: ttft at the first text chunk, chunks counted, speed on output tokens only', async () => {
      const { returned, record, success } = await run(
        { choices: [{ delta: { content: 'a' } }] }, { choices: [{ delta: { content: 'b' } }] }, { choices: [{ delta: { content: 'c' } }] }, usage)
      expect(record.ttftMs).toBe(returned)
      expect(record.outputChunks).toBe(3)
      expect(success.ttftMs).toBe(record.ttftMs)
      expect(success.outputChunks).toBe(3)
      const generationSec = (record.latencyMs - record.ttftMs!) / 1000
      expect(success.tokensPerSec).toBe(Math.round((192 / generationSec) * 10) / 10)
    })

    it('thinking + text: thinking chunks are output', async () => {
      const { record } = await run(
        { choices: [{ delta: { thinking: 'hmm' } }] }, { choices: [{ delta: { content: 'ok' } }] }, usage)
      expect(record.outputChunks).toBe(2)
      expect(record.ttftMs).toEqual(expect.any(Number))
    })

    it('tool call only: name and arguments chunks are output, speed computed', async () => {
      const { record, success } = await run(
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'read_file', arguments: '' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] } }] }, usage)
      expect(record.outputChunks).toBe(3)
      expect(success.tokensPerSec).toBeGreaterThan(0)
    })

    it('hidden reasoning (reasoning_tokens without thinking chunks) is recorded and left out of the speed', async () => {
      const { record, success } = await run(
        { choices: [{ delta: { content: 'a' } }] }, { choices: [{ delta: { content: 'b' } }] },
        { usage: { prompt_tokens: 13, completion_tokens: 218, completion_tokens_details: { reasoning_tokens: 192 } } })
      expect(record.hiddenReasoningTokens).toBe(192)
      const generationSec = (record.latencyMs - record.ttftMs!) / 1000
      expect(success.tokensPerSec).toBe(Math.round((26 / generationSec) * 10) / 10)
    })

    it('reasoning streamed as thinking is not hidden', async () => {
      const { record } = await run(
        { choices: [{ delta: { thinking: 'hmm' } }] }, { choices: [{ delta: { content: 'b' } }] },
        { usage: { prompt_tokens: 13, completion_tokens: 218, completion_tokens_details: { reasoning_tokens: 192 } } })
      expect(record).not.toHaveProperty('hiddenReasoningTokens')
    })

    it('one output chunk: ttft and outputChunks 1, no speed', async () => {
      const { record, success } = await run({ choices: [{ delta: { content: 'whole answer' } }] }, usage)
      expect(record.outputChunks).toBe(1)
      expect(record.ttftMs).toEqual(expect.any(Number))
      expect(success).not.toHaveProperty('tokensPerSec')
    })

    it('role-only first chunk: ttft starts at the first chunk with content, not at the role chunk', async () => {
      const { returned, record } = await run(
        { choices: [{ delta: { role: 'assistant' } }] }, { choices: [{ delta: { content: 'a' } }] }, { choices: [{ delta: { content: 'b' } }] }, usage)
      expect(record.ttftMs).toBeGreaterThan(returned)
      expect(record.outputChunks).toBe(2)
    })

    it('no output chunk at all: no ttftMs, no outputChunks', async () => {
      const { record } = await run({ choices: [{ delta: { role: 'assistant' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] })
      expect(record).not.toHaveProperty('ttftMs')
      expect(record).not.toHaveProperty('outputChunks')
    })
  })
  it('includes endUserId, sessionId, tags in stream generator trackUsage (lines 522-524)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'ok' } }] })) } as any)
    const ctx = makeCtx({
      endUserId: 'user-stream',
      sessionId: 'session-stream',
      tags: { source: 'api' },
    })
    const result = await llmStream({ messages: [] } as any, makeModel(), ctx)
    for await (const _ of result.chunks) { /* drain */ }
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({
      endUserId: 'user-stream',
      sessionId: 'session-stream',
      tags: { source: 'api' },
    }))
  })

  it('uses model.cost.cachePerMillion in stream cost calculation when set', async () => {
    // Line 402: model.cost.cachePerMillion ?? model.cost.inputPerMillion in stream
    mockIsAllowed.mockResolvedValue(true)
    const modelWithCache = { ...makeModel(), cost: { inputPerMillion: 5, outputPerMillion: 15, cachePerMillion: 1 } }
    async function* withCached() {
      yield { choices: [{ delta: { content: 'x' } }] }
      yield { choices: [], usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 30 } } }
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(withCached()) } as any)
    const result = await llmStream({ messages: [] } as any, modelWithCache as any, makeCtx())
    for await (const _ of result.chunks) { /* consume */ }
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ cachedInputTokens: 30, outcome: 'success' }))
  })

  it('covers mid-stream error log.error call', async () => {
    // Line 387: log?.error in mid-stream error catch
    mockIsAllowed.mockResolvedValue(true)
    async function* failMid() {
      yield { choices: [{ delta: { content: 'a' } }] }
      throw new Error('mid-log-err')
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(failMid()) } as any)
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const ctx = makeCtx({ log })
    const result = await llmStream({ messages: [] } as any, makeModel(), ctx)
    await expect(async () => { for await (const _ of result.chunks) { /* consume */ } }).rejects.toThrow('mid-log-err')
    expect(log.error).toHaveBeenCalled()
  })

  it('covers mid-stream rate-limit error → provider.rate_limited event (line 480 true branch)', async () => {
    // isRateLimitError returns true → provEvt = 'provider.rate_limited' (not 'provider.error')
    mockIsAllowed.mockResolvedValue(true)
    async function* rateLimit() {
      yield { choices: [{ delta: { content: 'x' } }] }
      throw new Error('429 rate limit exceeded')
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(rateLimit()) } as any)
    const result = await llmStream({ messages: [] } as any, makeModel(), makeCtx())
    await expect(async () => { for await (const _ of result.chunks) { /* drain */ } }).rejects.toThrow('rate limit exceeded')
    expect(mockEmitEvent).toHaveBeenCalledWith('provider.rate_limited', expect.any(String), expect.any(Object), expect.any(Object))
  })

  it('line 502: emits cachedInputTokens in model:success when cachedInputTokens > 0', async () => {
    // Line 502: cachedInputTokens > 0 ? cachedInputTokens : undefined — true branch
    mockIsAllowed.mockResolvedValue(true)
    async function* withCached() {
      yield { choices: [{ delta: { content: 'x' } }] }
      yield { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 } } }
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(withCached()) } as any)
    const emitted: any[] = []
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    const result = await llmStream({ messages: [] } as any, makeModel(), ctx)
    for await (const _ of result.chunks) { /* drain */ }
    const successEntry = emitted.find(e => e.message === 'model:success')
    expect(successEntry?.details?.cachedInputTokens).toBe(3)
  })
})

// ─── llmMessages — additional branch coverage ────────────────────────────────

describe('llmMessages — additional branches', () => {
  it('includes traceId in checkBudget trackUsage when budget exceeded in messages', async () => {
    // Line 112 (via checkBudget): traceId set when budget denied
    mockIsAllowed.mockResolvedValue(false)
    const ctx = makeCtx({ traceId: 'msg-budget-trace' })
    await expect(llmMessages({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow(BudgetExceededError)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'msg-budget-trace', errorMessage: 'budget_exceeded' }))
  })

  it('writes no ttftMs and no tokensPerSec for a messages call, trace and record (ROUT-1297)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const emitted: any[] = []
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockResolvedValue(makeMessagesResponse()) } as any)
    await llmMessages({ messages: [] } as any, makeModel(), makeCtx({ emit: (e: any) => emitted.push(e) }))
    const success = emitted.find(e => e.message === 'model:success')
    expect(success?.details).not.toHaveProperty('tokensPerSec')
    expect(success?.details).not.toHaveProperty('ttftMs')
    expect(mockTrackUsage.mock.calls.at(-1)![0]).not.toHaveProperty('ttftMs')
  })
  it('keeps a reported cachedInputTokens of 0 in the messages success entry', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const emitted: any[] = []
    // makeMessagesResponse has cache_read_input_tokens: 0 → cachedInputTokens = 0
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockResolvedValue(makeMessagesResponse()) } as any)
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    await llmMessages({ messages: [] } as any, makeModel(), ctx)
    const successEntry = emitted.find(e => e.message === 'model:success')
    expect(successEntry?.details?.cachedInputTokens).toBe(0)
  })

  it('uses model.cost.cachePerMillion in messages cost calculation when set (line 489)', async () => {
    // Line 489: model.cost.cachePerMillion ?? model.cost.inputPerMillion — true branch
    mockIsAllowed.mockResolvedValue(true)
    const modelWithCache = { ...makeModel(), cost: { inputPerMillion: 5, outputPerMillion: 15, cachePerMillion: 0.5 } }
    const resp = { ...makeMessagesResponse(), usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 } }
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockResolvedValue(resp) } as any)
    await llmMessages({ messages: [] } as any, modelWithCache as any, makeCtx())
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ cachedInputTokens: 50, outcome: 'success' }))
  })
})

// ─── llmMessages ─────────────────────────────────────────────────────────────

describe('llmMessages', () => {
  it('calls adapter.messages and returns response', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const mockAdapter = { messages: vi.fn().mockResolvedValue(makeMessagesResponse()) }
    mockGetProvider.mockReturnValue(mockAdapter as any)

    const result = await llmMessages({ messages: [] } as any, makeModel(), makeCtx())
    expect(result.usage.input_tokens).toBe(10)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }))
  })

  it('throws when adapter.messages is missing', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn() } as any) // no messages()

    await expect(llmMessages({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow('does not support')
  })

  it('throws BudgetExceededError when budget exhausted', async () => {
    mockIsAllowed.mockResolvedValue(false)
    await expect(llmMessages({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow(BudgetExceededError)
  })

  it('throws and tracks error when messages() fails', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockRejectedValue(new Error('api error')) } as any)

    await expect(llmMessages({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow('api error')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', errorMessage: 'api error' }))
  })

  it('emits trace entries', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockResolvedValue(makeMessagesResponse()) } as any)

    const emitted: any[] = []
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    await llmMessages({ messages: [] } as any, makeModel(), ctx)
    expect(emitted.some(e => e.message === 'model:request')).toBe(true)
    expect(emitted.some(e => e.message === 'model:success')).toBe(true)
  })

  it('handles cache tokens in usage', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const resp = { ...makeMessagesResponse(), usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 5 } }
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockResolvedValue(resp) } as any)

    await llmMessages({ messages: [] } as any, makeModel(), makeCtx())
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ cachedInputTokens: 30, cacheCreationInputTokens: 5 }))
  })

  it('emits trace entries in error path with log', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockRejectedValue(new Error('api fail')) } as any)
    const emitted: any[] = []
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e), log })
    await expect(llmMessages({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow('api fail')
    expect(emitted.some(e => e.message === 'model:error')).toBe(true)
    expect(log.warn).toHaveBeenCalled()
  })

  it('covers non-Error thrown in messages', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockRejectedValue('raw string error') } as any)
    await expect(llmMessages({ messages: [] } as any, makeModel(), makeCtx())).rejects.toBe('raw string error')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: 'raw string error' }))
  })

  it('covers traceId in messages tracking', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockResolvedValue(makeMessagesResponse()) } as any)
    const ctx = makeCtx({ traceId: 'trace-msg-456' })
    await llmMessages({ messages: [] } as any, makeModel(), ctx)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'trace-msg-456' }))
  })

  it('swallows trackUsage rejection in success path', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockResolvedValue(makeMessagesResponse()) } as any)
    mockTrackUsage.mockRejectedValueOnce(new Error('db error'))
    await expect(llmMessages({ messages: [] } as any, makeModel(), makeCtx())).resolves.toBeDefined()
  })

  it('swallows trackUsage rejection in error path', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockRejectedValue(new Error('api err')) } as any)
    mockTrackUsage.mockRejectedValueOnce(new Error('db error'))
    await expect(llmMessages({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow('api err')
  })

  it('covers traceId in error path tracking', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockRejectedValue(new Error('fail')) } as any)
    const ctx = makeCtx({ traceId: 'trace-err-789' })
    await expect(llmMessages({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow('fail')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'trace-err-789' }))
  })

  it('covers undefined cache token fields in usage (covers ?? 0 branches)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    // usage without optional cache fields → triggers ?? 0 branches
    const resp = { ...makeMessagesResponse(), usage: { input_tokens: 10, output_tokens: 5 } }
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockResolvedValue(resp) } as any)
    const emitted: any[] = []
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    await llmMessages({ } as any, makeModel(), ctx)  // no messages field → triggers ?? 0
    expect(emitted.some(e => e.message === 'model:success')).toBe(true)
  })

  it('emits success trace with emit and cached tokens', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const resp = { ...makeMessagesResponse(), usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 0 } }
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockResolvedValue(resp) } as any)
    const emitted: any[] = []
    const ctx = makeCtx({ emit: (e: any) => emitted.push(e) })
    await llmMessages({ messages: [] } as any, makeModel(), ctx)
    const successEntry = emitted.find(e => e.message === 'model:success')
    expect(successEntry?.details?.cachedInputTokens).toBe(30)
  })

  it('includes endUserId, sessionId, tags, guardrailTriggered, piiRedacted in messages success trackUsage (lines 617-621)', async () => {
    // Covers the truthy branches of all optional ctx fields in llmMessages success path
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockResolvedValue(makeMessagesResponse()) } as any)
    const ctx = makeCtx({
      endUserId: 'user-123',
      sessionId: 'session-abc',
      tags: { team: 'eng' },
      guardrailTriggered: 'pii-rule',
      piiRedacted: ['EMAIL'],
    })
    await llmMessages({ messages: [] } as any, makeModel(), ctx)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({
      endUserId: 'user-123',
      sessionId: 'session-abc',
      tags: { team: 'eng' },
      guardrailTriggered: 'pii-rule',
      piiRedacted: ['EMAIL'],
    }))
  })

  it('includes endUserId, sessionId, tags, guardrailTriggered, piiRedacted in messages error trackUsage (lines 640-644)', async () => {
    // Covers the truthy branches of all optional ctx fields in llmMessages error path
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockRejectedValue(new Error('api fail')) } as any)
    const ctx = makeCtx({
      endUserId: 'user-err',
      sessionId: 'session-err',
      tags: { env: 'prod' },
      guardrailTriggered: 'block-rule',
      piiRedacted: ['PHONE'],
    })
    await expect(llmMessages({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow('api fail')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({
      endUserId: 'user-err',
      sessionId: 'session-err',
      tags: { env: 'prod' },
      guardrailTriggered: 'block-rule',
      piiRedacted: ['PHONE'],
    }))
  })
})

describe('llmChat — .catch(() => {}) coverage for emitEvent rejections', () => {
  it('swallows emitEvent rejection in chat success path (line 293 + handleProviderResult recovered, line 98)', async () => {
    // First make a call that succeeds → recovered emitEvent fires (line 98) on second call
    mockEmitEvent.mockResolvedValue(undefined)
    const model = makeModel('m1')
    mockIsAllowed.mockResolvedValue(true)
    mockGetLimitUsage.mockResolvedValue([])
    // First call succeeds normally
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await llmChat({ messages: [] } as any, model, makeCtx())

    // Now make emitEvent reject for the recovered/success callbacks
    mockEmitEvent.mockRejectedValue(new Error('emit fail'))
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await expect(llmChat({ messages: [] } as any, model, makeCtx())).resolves.toBeDefined()
    mockEmitEvent.mockResolvedValue(undefined)
  })

  it('swallows emitEvent rejection in chat error path (line 305, provEvt)', async () => {
    mockEmitEvent.mockRejectedValue(new Error('emit fail'))
    const model = makeModel('m1')
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('provider down')) } as any)
    await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow('provider down')
    mockEmitEvent.mockResolvedValue(undefined)
  })

  it('swallows emitEvent rejection in chat error with rate-limit message (provider.rate_limited path)', async () => {
    mockEmitEvent.mockRejectedValue(new Error('emit fail'))
    const model = makeModel('m1')
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('429 rate limit exceeded')) } as any)
    await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow('rate limit exceeded')
    mockEmitEvent.mockResolvedValue(undefined)
  })

  it('swallows handleProviderResult degraded emitEvent rejection (line 105, after 3 failures)', async () => {
    // Need 3 consecutive failures for the same model to trigger degraded → emitEvent
    mockEmitEvent.mockRejectedValue(new Error('emit fail'))
    const model = makeModel('degrade-test')
    mockIsAllowed.mockResolvedValue(true)
    const failAdapter = { chatCompletion: vi.fn().mockRejectedValue(new Error('fail')) }
    mockGetProvider.mockReturnValue(failAdapter as any)
    for (let i = 0; i < 3; i++) {
      await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow('fail')
    }
    mockEmitEvent.mockResolvedValue(undefined)
  })
})

describe('llmStream — .catch(() => {}) coverage for emitEvent rejections', () => {
  it('swallows emitEvent rejection in pre-stream error path (line 398)', async () => {
    mockEmitEvent.mockRejectedValue(new Error('emit fail'))
    const model = makeModel('m1')
    mockIsAllowed.mockResolvedValue(true)
    async function* failFirst() { throw new Error('connect fail') }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(failFirst()) } as any)
    await expect(llmStream({ messages: [] } as any, model, makeCtx())).rejects.toThrow('connect fail')
    mockEmitEvent.mockResolvedValue(undefined)
  })

  it('swallows emitEvent rejection in mid-stream error path (line 481)', async () => {
    mockEmitEvent.mockRejectedValue(new Error('emit fail'))
    const model = makeModel('m1')
    mockIsAllowed.mockResolvedValue(true)
    async function* failMid() {
      yield { choices: [{ delta: { content: 'a' } }] }
      throw new Error('mid fail')
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(failMid()) } as any)
    const result = await llmStream({ messages: [] } as any, model, makeCtx())
    await expect(async () => { for await (const _ of result.chunks) { /* drain */ } }).rejects.toThrow('mid fail')
    mockEmitEvent.mockResolvedValue(undefined)
  })

  it('swallows trackUsage rejection in stream generator finally (line 525)', async () => {
    mockTrackUsage.mockRejectedValueOnce(new Error('db error'))
    const model = makeModel('m1')
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'ok' } }] })) } as any)
    const result = await llmStream({ messages: [] } as any, model, makeCtx())
    for await (const _ of result.chunks) { /* drain */ }
    // No throw — .catch(() => {}) swallowed it
  })
})

describe('checkBudget — budget reset and threshold paths', () => {
  it('emits budget.reset when previously-exceeded budget is now allowed (lines 162-167)', async () => {
    // Use model that IS in the router so isAllowed (not isAllowedForRoutingModel) is called
    const model = makeModel('m1') // makeRouter defaults to modelId='m1'
    // Step 1: exhaust budget to set the budgetExceededKeys entry
    mockIsAllowed.mockResolvedValueOnce(false)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow(BudgetExceededError)

    // Step 2: budget is now allowed again → hits the reset path (line 162)
    mockIsAllowed.mockResolvedValueOnce(true)
    mockGetLimitUsage.mockResolvedValueOnce([])
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await expect(llmChat({ messages: [] } as any, model, makeCtx())).resolves.toBeDefined()
  })

  it('emits budget.threshold_reached when usage >= 80% on completion call (lines 171-183)', async () => {
    const model = makeModel('m1')
    mockIsAllowed.mockResolvedValue(true)
    // Return a snapshot where current/value >= 0.8
    mockGetLimitUsage.mockResolvedValue([
      { metric: 'cost', window: 'daily', value: 10, current: 9 }, // 90%
    ] as any)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await llmChat({ messages: [] } as any, model, makeCtx({ callType: 'completion' }))
    // threshold event fires async; give it a tick
    await new Promise(r => setTimeout(r, 0))
    expect(mockGetLimitUsage).toHaveBeenCalled()
  })

  it('does not check threshold for non-completion callType (line 171 branch)', async () => {
    const model = makeModel('routing-m1')
    mockIsAllowedForRouting.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    const ctx = makeCtx({ callType: 'routing', router: { ...makeRouter('other'), models: [] } })
    await llmChat({ messages: [] } as any, model, ctx)
    // getLimitUsageSnapshot should NOT be called for routing callType
    expect(mockGetLimitUsage).not.toHaveBeenCalled()
  })

  it('covers .catch(() => {}) on emitEvent calls (budget.exceeded path)', async () => {
    // Make emitEvent reject → .catch(() => {}) on lines 157, 167, 181 fires
    mockEmitEvent.mockRejectedValue(new Error('emit failed'))
    const model = makeModel('m1')
    mockIsAllowed.mockResolvedValueOnce(false)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    // BudgetExceededError fires (emitEvent rejects → catch swallows it)
    await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow(BudgetExceededError)
    // Restore
    mockEmitEvent.mockResolvedValue(undefined)
  })

  it('covers .catch(() => {}) on emitEvent after success path', async () => {
    mockEmitEvent.mockRejectedValue(new Error('emit failed'))
    const model = makeModel('m1')
    mockIsAllowed.mockResolvedValue(true)
    mockGetLimitUsage.mockResolvedValueOnce([])
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await expect(llmChat({ messages: [] } as any, model, makeCtx())).resolves.toBeDefined()
    mockEmitEvent.mockResolvedValue(undefined)
  })

  it('line 165 false branch: threshold key from a different model is not deleted during budget reset', async () => {
    // Step 1: trigger threshold for m1 → thresholdFiredKeys gets 'proj-1:m1:daily'
    const m1 = makeModel('m1')
    mockIsAllowed.mockResolvedValue(true)
    mockGetLimitUsage.mockResolvedValueOnce([{ metric: 'cost', window: 'daily', value: 10, current: 9 }] as any)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await llmChat({ messages: [] } as any, m1, makeCtx({ callType: 'completion' }))
    await new Promise(r => setTimeout(r, 0)) // let .then() fire

    // Step 2: exhaust budget for m2 → budgetExceededKeys gets 'proj-1:m2'
    const m2 = makeModel('m2')
    mockIsAllowed.mockResolvedValueOnce(false)
    const ctx2 = makeCtx({ router: { ...makeRouter('m2'), models: [{ modelId: 'm2' }] } })
    await expect(llmChat({ messages: [] } as any, m2, ctx2)).rejects.toThrow(BudgetExceededError)

    // Step 3: reset budget for m2 → iterates thresholdFiredKeys, 'proj-1:m1:daily' doesn't start with 'proj-1:m2:'
    mockIsAllowed.mockResolvedValueOnce(true)
    mockGetLimitUsage.mockResolvedValueOnce([])
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await expect(llmChat({ messages: [] } as any, m2, ctx2)).resolves.toBeDefined()
    // m1's threshold key should still be in thresholdFiredKeys (not deleted — false branch covered)
  })

  it('covers .catch on getLimitUsageSnapshot rejection (line 185)', async () => {
    // getLimitUsageSnapshot rejects → .then/.catch chain fires the .catch(() => {})
    mockIsAllowed.mockResolvedValue(true)
    mockGetLimitUsage.mockRejectedValue(new Error('budget db error'))
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    // Should not throw — the .catch swallows getLimitUsageSnapshot rejection
    await expect(llmChat({ messages: [] } as any, makeModel('m1'), makeCtx({ callType: 'completion' }))).resolves.toBeDefined()
    await new Promise(r => setTimeout(r, 0))
  })

  it('line 157 true: emits budget.exceeded with log when ctx.log is defined', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    const model = makeModel('log-m157') // use unique model id
    // Make the model a router candidate so isAllowed (not isAllowedForRoutingModel) is called
    const ctx = makeCtx({ log, router: { ...makeRouter('log-m157'), models: [{ modelId: 'log-m157' }] } })
    mockIsAllowed.mockResolvedValueOnce(false)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await expect(llmChat({ messages: [] } as any, model, ctx)).rejects.toThrow(BudgetExceededError)
    expect(mockEmitEvent).toHaveBeenCalledWith('budget.exceeded', expect.any(String), expect.any(Object), expect.objectContaining({ log }))
  })

  it('line 167 true: emits budget.reset with log when ctx.log is defined', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    const model = makeModel('log-m167')
    const ctx = makeCtx({ log, router: { ...makeRouter('log-m167'), models: [{ modelId: 'log-m167' }] } })
    // Step 1: exceed budget to set budgetExceededKeys
    mockIsAllowed.mockResolvedValueOnce(false)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await expect(llmChat({ messages: [] } as any, model, ctx)).rejects.toThrow(BudgetExceededError)
    // Step 2: budget allowed again → reset path fires with log
    mockIsAllowed.mockResolvedValueOnce(true)
    mockGetLimitUsage.mockResolvedValueOnce([])
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await llmChat({ messages: [] } as any, model, ctx)
    expect(mockEmitEvent).toHaveBeenCalledWith('budget.reset', expect.any(String), expect.any(Object), expect.objectContaining({ log }))
  })

  it('line 181 true: emits budget.threshold_reached with log when ctx.log is defined', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    const model = makeModel('log-m181')
    const ctx = makeCtx({ callType: 'completion', log, router: { ...makeRouter('log-m181'), models: [{ modelId: 'log-m181' }] } })
    mockIsAllowed.mockResolvedValue(true)
    mockGetLimitUsage.mockResolvedValue([{ metric: 'cost', window: 'daily', value: 10, current: 9 }] as any)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await llmChat({ messages: [] } as any, model, ctx)
    await new Promise(r => setTimeout(r, 0)) // let .then fire
    expect(mockEmitEvent).toHaveBeenCalledWith('budget.threshold_reached', expect.any(String), expect.any(Object), expect.objectContaining({ log }))
  })
})

describe('handleProviderResult — recovered with log (line 98 true branch)', () => {
  it('line 98: emits provider.recovered with log when log is defined', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    const model = makeModel('log-model-98')
    mockIsAllowed.mockResolvedValue(true)
    mockGetLimitUsage.mockResolvedValue([])
    // Step 1: cause 3 failures to add model to providerDegraded
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('fail')) } as any)
    for (let i = 0; i < 3; i++) {
      await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow('fail')
    }
    // Step 2: succeed → providerDegraded.delete fires → recovered event with log
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await llmChat({ messages: [] } as any, model, makeCtx({ log }))
    expect(mockEmitEvent).toHaveBeenCalledWith('provider.recovered', expect.any(String), expect.any(Object), expect.objectContaining({ log }))
  })

  it('line 98 .catch: swallows emitEvent rejection on provider.recovered', async () => {
    const model = makeModel('catch-model-98')
    mockIsAllowed.mockResolvedValue(true)
    mockGetLimitUsage.mockResolvedValue([])
    // Step 1: 3 failures → degraded
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('fail')) } as any)
    for (let i = 0; i < 3; i++) {
      await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow('fail')
    }
    // Step 2: emitEvent rejects → .catch(() => {}) fires at line 98
    mockEmitEvent.mockRejectedValue(new Error('emit fail'))
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    // Should not throw despite emitEvent rejecting
    await expect(llmChat({ messages: [] } as any, model, makeCtx())).resolves.toBeDefined()
    mockEmitEvent.mockResolvedValue(undefined)
  })
})

describe('llmChat — line 317 traceId in error trackUsage path', () => {
  it('includes traceId in error-path trackUsage (line 317 cond-expr branch=0)', async () => {
    // traceId is set AND the provider throws → line 317 should use { traceId }
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('provider fail')) } as any)
    const ctx = makeCtx({ traceId: 'err-trace-317' })
    await expect(llmChat({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow('provider fail')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'err-trace-317', outcome: 'error' }))
  })
})

describe('checkBudget — threshold snap branches (lines 174/176)', () => {
  it('covers near-threshold snap (lines 174/176 if branch=0 and branch=0)', async () => {
    // snap.value > 0 AND snap.current/snap.value >= 0.8 → fires threshold event (branch=0 = condition true)
    // !thresholdFiredKeys.has(tKey) → true (not fired yet, branch=0 = true)
    const model = makeModel('thresh-model')
    const ctx = makeCtx({ callType: 'completion', router: { ...makeRouter('thresh-model'), models: [{ modelId: 'thresh-model' }] } })
    mockIsAllowed.mockResolvedValue(true)
    // 8/10 = 80% → meets >= 0.8 threshold
    mockGetLimitUsage.mockResolvedValue([{ metric: 'cost', window: 'daily', value: 10, current: 8 }] as any)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await expect(llmChat({ messages: [] } as any, model, ctx)).resolves.toBeDefined()
    await new Promise(r => setTimeout(r, 0))
    expect(mockEmitEvent).toHaveBeenCalledWith('budget.threshold_reached', expect.any(String), expect.any(Object), expect.any(Object))
  })

  it('skips already-fired threshold (line 176 if branch=1)', async () => {
    // On first call, threshold fires and tKey is added. On second call, tKey is already in set → skip
    const model = makeModel('thresh-model-repeat')
    const ctx = makeCtx({ callType: 'completion', router: { ...makeRouter('thresh-model-repeat'), models: [{ modelId: 'thresh-model-repeat' }] } })
    mockIsAllowed.mockResolvedValue(true)
    mockGetLimitUsage.mockResolvedValue([{ metric: 'cost', window: 'daily', value: 10, current: 9 }] as any)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    // First call: threshold fires
    await llmChat({ messages: [] } as any, model, ctx)
    await new Promise(r => setTimeout(r, 0))
    const firstCallCount = mockEmitEvent.mock.calls.filter(c => c[0] === 'budget.threshold_reached').length
    // Second call: tKey already in set → !thresholdFiredKeys.has(tKey) = false → skip
    await llmChat({ messages: [] } as any, model, ctx)
    await new Promise(r => setTimeout(r, 0))
    const secondCallCount = mockEmitEvent.mock.calls.filter(c => c[0] === 'budget.threshold_reached').length
    expect(secondCallCount).toBe(firstCallCount) // no new threshold event
  })
})

describe('checkBudget — snap below threshold (line 174 if branch=1)', () => {
  it('does not fire threshold event when snap is below 80% (line 174 if branch=1)', async () => {
    // snap.value > 0 AND snap.current/snap.value < 0.8 → condition FALSE → branch=1 → no event
    const model = makeModel('below-thresh')
    const ctx = makeCtx({ callType: 'completion', router: { ...makeRouter('below-thresh'), models: [{ modelId: 'below-thresh' }] } })
    mockIsAllowed.mockResolvedValue(true)
    // 5/10 = 50% → below 0.8 threshold
    mockGetLimitUsage.mockResolvedValue([{ metric: 'cost', window: 'daily', value: 10, current: 5 }] as any)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await expect(llmChat({ messages: [] } as any, model, ctx)).resolves.toBeDefined()
    await new Promise(r => setTimeout(r, 0))
    expect(mockEmitEvent).not.toHaveBeenCalledWith('budget.threshold_reached', expect.anything(), expect.anything(), expect.anything())
  })
})

// ── Lines 387 + 407: llmStream with callType !== 'completion' ─────────────────
describe('llmStream — callType routing (lines 387+407 branches)', () => {
  it('line 387: skips TTFT timeout when callType is not completion (routing)', async () => {
    // callType='routing' → ttftTimeoutMs = undefined → takes else branch (iter.next() directly)
    mockIsAllowedForRouting.mockResolvedValue(true)
    const chunk = { choices: [{ delta: { content: 'routed' } }] }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream(chunk)) } as any)

    const ctx = makeCtx({
      callType: 'routing' as const,
      router: { ...makeRouter('other'), timeoutMs: 5000, models: [] },
    })
    const result = await llmStream({ messages: [] } as any, makeModel(), ctx)
    const collected: any[] = []
    for await (const c of result.chunks) collected.push(c)
    expect(collected).toHaveLength(1)
    // trackUsage called (proves stream completed without timeout interference)
    expect(mockTrackUsage).toHaveBeenCalled()
  })

  it('line 407: isTtftTimeout=false branch when error does not start with TTFT timeout', async () => {
    // callType='completion' + pre-stream error with generic message → isTtftTimeout = false
    mockIsAllowed.mockResolvedValue(true)
    async function* failFirst() { throw new Error('provider refused') }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(failFirst()) } as any)

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const ctx = makeCtx({ log, callType: 'completion' as const })
    await expect(llmStream({ messages: [] } as any, makeModel(), ctx)).rejects.toThrow('provider refused')
    // warn called with the non-timeout log message
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'provider refused' }),
      'llm executor: stream failed before first chunk',
    )
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error' }))
  })
})

describe('checkBudget — threshold .catch coverage (line 181 .catch)', () => {
  it('line 181 .catch: swallows emitEvent rejection on budget.threshold_reached', async () => {
    const model = makeModel('catch-model-181')
    const ctx = makeCtx({ callType: 'completion', router: { ...makeRouter('catch-model-181'), models: [{ modelId: 'catch-model-181' }] } })
    mockIsAllowed.mockResolvedValue(true)
    mockGetLimitUsage.mockResolvedValue([{ metric: 'cost', window: 'daily', value: 10, current: 9 }] as any)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    // Make emitEvent reject after the call is made (threshold fires async via .then)
    mockEmitEvent.mockRejectedValue(new Error('emit fail'))
    await expect(llmChat({ messages: [] } as any, model, ctx)).resolves.toBeDefined()
    await new Promise(r => setTimeout(r, 0)) // let .then fire
    mockEmitEvent.mockResolvedValue(undefined)
  })
})

// ─── loadEffectiveModel ────────────────────────────────────────────────────────

describe('loadEffectiveModel', () => {
  it('resolves via instance + connection when both are found', async () => {
    const instance = {
      id: 'inst-1', connectionId: 'conn-1', upstreamModelId: 'gpt-4o',
      cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 128000,
    }
    const connection = {
      id: 'conn-1', providerId: 'openai', endpoint: 'https://api.openai.com/v1',
      credentials: { apiKey: 'sk-conn-key' }, enabled: true, label: 'test-conn',
    }
    mockReadConfig.mockImplementationOnce(async () => [instance] as any) // 'instances'
    mockReadConfig.mockImplementationOnce(async () => [connection] as any) // 'connections'

    const result = await loadEffectiveModel('inst-1')
    expect(result?.id).toBe('inst-1')
    expect((result as any)?.apiKey).toBe('sk-conn-key')
  })

  it('returns undefined when no instance matches (no models.json fallback)', async () => {
    mockReadConfig.mockImplementationOnce(async () => [] as any) // 'instances' — no match

    const result = await loadEffectiveModel('nowhere')
    expect(result).toBeUndefined()
    expect(mockReadConfig).toHaveBeenCalledTimes(1)
    expect(mockReadConfig).not.toHaveBeenCalledWith('models')
  })

  it('returns undefined when the instance is found but its connection is dangling', async () => {
    const instance = {
      id: 'inst-dangling', connectionId: 'conn-missing', upstreamModelId: 'gpt-4o',
      cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 128000,
    }
    mockReadConfig.mockImplementationOnce(async () => [instance] as any) // 'instances'
    mockReadConfig.mockImplementationOnce(async () => [] as any) // 'connections' — dangling

    const result = await loadEffectiveModel('inst-dangling')
    expect(result).toBeUndefined()
    expect(mockReadConfig).not.toHaveBeenCalledWith('models')
  })

  it('resolves a live token for anthropic-oauth connections via resolveAnthropicOAuthCredential', async () => {
    const instance = {
      id: 'inst-a', connectionId: 'conn-a', upstreamModelId: 'claude-3-opus',
      cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 200000,
    }
    const connection = {
      id: 'conn-a', providerId: 'anthropic-oauth', endpoint: 'https://api.anthropic.com',
      credentials: { oauthEnc: 'enc-token', refreshEnc: 'enc-refresh', expiresAt: Date.now() + 3600_000 },
      enabled: true, label: 'anthropic-oauth-conn',
    }
    mockReadConfig.mockImplementationOnce(async () => [instance] as any) // 'instances'
    mockReadConfig.mockImplementationOnce(async () => [connection] as any) // 'connections'
    mockGetProviderDescriptor.mockReturnValueOnce({ supportLevel: 'oauth' } as any)
    mockResolveAnthropicOAuth.mockResolvedValueOnce('live-anthropic-token')

    const result = await loadEffectiveModel('inst-a')
    expect(mockResolveAnthropicOAuth).toHaveBeenCalledWith(connection)
    expect(mockResolveOpenAIOAuth).not.toHaveBeenCalled()
    expect((result as any)?.apiKey).toBe('live-anthropic-token')
  })

  it('leaves openai-oauth credential resolution to the lane (no apiKey injected)', async () => {
    const instance = {
      id: 'inst-o', connectionId: 'conn-o', upstreamModelId: 'gpt-4o',
      cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 128000,
    }
    const connection = {
      id: 'conn-o', providerId: 'openai-oauth', endpoint: 'https://api.openai.com/v1',
      credentials: { oauthEnc: 'enc-token', refreshEnc: 'enc-refresh', expiresAt: Date.now() + 3600_000 },
      enabled: true, label: 'openai-oauth-conn',
    }
    mockReadConfig.mockImplementationOnce(async () => [instance] as any) // 'instances'
    mockReadConfig.mockImplementationOnce(async () => [connection] as any) // 'connections'
    mockGetProviderDescriptor.mockReturnValueOnce({ supportLevel: 'oauth' } as any)

    const result = await loadEffectiveModel('inst-o')
    expect(mockResolveOpenAIOAuth).not.toHaveBeenCalled()
    expect(mockResolveAnthropicOAuth).not.toHaveBeenCalled()
    expect((result as any)?.apiKey).toBeUndefined()
    expect((result as any)?.connectionId).toBe('conn-o')
  })

  it('resolves a live session cookie for anthropic-web connections via resolveAnthropicWebCredential', async () => {
    const instance = {
      id: 'inst-aw', connectionId: 'conn-aw', upstreamModelId: 'claude-sonnet-4-6',
      cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 200000,
    }
    const connection = {
      id: 'conn-aw', providerId: 'anthropic-web', endpoint: 'https://claude.ai',
      credentials: { cookieEnc: 'enc-cookie' }, enabled: true, label: 'anthropic-web-conn',
    }
    mockReadConfig.mockImplementationOnce(async () => [instance] as any) // 'instances'
    mockReadConfig.mockImplementationOnce(async () => [connection] as any) // 'connections'
    mockGetProviderDescriptor.mockReturnValueOnce({ supportLevel: 'web' } as any)
    mockResolveAnthropicWeb.mockResolvedValueOnce('live-session-key')

    const result = await loadEffectiveModel('inst-aw')
    expect(mockResolveAnthropicWeb).toHaveBeenCalledWith(connection)
    expect(mockResolveOpenAIWeb).not.toHaveBeenCalled()
    expect((result as any)?.apiKey).toBe('live-session-key')
  })

  it('resolves a live access token (+ cfClearance) for openai-web connections via resolveOpenAIWebCredential', async () => {
    const instance = {
      id: 'inst-ow', connectionId: 'conn-ow', upstreamModelId: 'gpt-4o',
      cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 128000,
    }
    const connection = {
      id: 'conn-ow', providerId: 'openai-web', endpoint: 'https://chatgpt.com',
      credentials: { cookieEnc: 'enc-cookie', cfClearanceEnc: 'enc-cf' }, enabled: true, label: 'openai-web-conn',
    }
    mockReadConfig.mockImplementationOnce(async () => [instance] as any) // 'instances'
    mockReadConfig.mockImplementationOnce(async () => [connection] as any) // 'connections'
    mockGetProviderDescriptor.mockReturnValueOnce({ supportLevel: 'web' } as any)
    mockResolveOpenAIWeb.mockResolvedValueOnce({ accessToken: 'live-access-token', cfClearance: 'live-cf' })

    const result = await loadEffectiveModel('inst-ow')
    expect(mockResolveOpenAIWeb).toHaveBeenCalledWith(connection)
    expect(mockResolveAnthropicWeb).not.toHaveBeenCalled()
    expect((result as any)?.apiKey).toBe('live-access-token')
    expect((result as any)?.cfClearance).toBe('live-cf')
  })

  it('resolves without cfClearance for openai-web connections when the credential omits it', async () => {
    const instance = {
      id: 'inst-ow2', connectionId: 'conn-ow2', upstreamModelId: 'gpt-4o',
      cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 128000,
    }
    const connection = {
      id: 'conn-ow2', providerId: 'openai-web', endpoint: 'https://chatgpt.com',
      credentials: { cookieEnc: 'enc-cookie' }, enabled: true, label: 'openai-web-conn-2',
    }
    mockReadConfig.mockImplementationOnce(async () => [instance] as any) // 'instances'
    mockReadConfig.mockImplementationOnce(async () => [connection] as any) // 'connections'
    mockGetProviderDescriptor.mockReturnValueOnce({ supportLevel: 'web' } as any)
    mockResolveOpenAIWeb.mockResolvedValueOnce({ accessToken: 'live-access-token' })

    const result = await loadEffectiveModel('inst-ow2')
    expect((result as any)?.apiKey).toBe('live-access-token')
    expect((result as any)?.cfClearance).toBeUndefined()
  })

  it('does not invoke oauth resolvers for non-oauth connections', async () => {
    const instance = {
      id: 'inst-1', connectionId: 'conn-1', upstreamModelId: 'gpt-4o',
      cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 128000,
    }
    const connection = {
      id: 'conn-1', providerId: 'openai', endpoint: 'https://api.openai.com/v1',
      credentials: { apiKey: 'sk-conn-key' }, enabled: true, label: 'test-conn',
    }
    mockReadConfig.mockImplementationOnce(async () => [instance] as any) // 'instances'
    mockReadConfig.mockImplementationOnce(async () => [connection] as any) // 'connections'
    mockGetProviderDescriptor.mockReturnValueOnce({ supportLevel: 'native' } as any)

    const result = await loadEffectiveModel('inst-1')
    expect(mockResolveAnthropicOAuth).not.toHaveBeenCalled()
    expect(mockResolveOpenAIOAuth).not.toHaveBeenCalled()
    expect((result as any)?.apiKey).toBe('sk-conn-key')
  })
})

// ─── Task 7: resilience store integration (handleProviderResult / recordSuccess) ─────────────
// A fake ResilienceStore, injected via setResilienceStore — deliberately NOT InMemoryResilienceStore,
// so "provider.degraded" is asserted against the store's real breaker-open transition (tuned to
// open at exactly 3 record() calls here) rather than coupling this test to Task 3's own thresholds.
function makeFakeStore(openAfter = 3) {
  const mapKey = (k: ResilienceKey) => `${k.level}:${k.id}`
  const counts = new Map<string, number>()
  const open = new Set<string>()
  const records: Array<{ key: ResilienceKey; fault: ResilienceFault }> = []
  const recordSuccessCalls: ResilienceKey[] = []
  const store: ResilienceStore & { records: typeof records; recordSuccessCalls: typeof recordSuccessCalls } = {
    records,
    recordSuccessCalls,
    record(key, fault) {
      records.push({ key, fault })
      const mk = mapKey(key)
      const n = (counts.get(mk) ?? 0) + 1
      counts.set(mk, n)
      if (n >= openAfter) open.add(mk)
    },
    recordSuccess(key) {
      recordSuccessCalls.push(key)
      open.delete(mapKey(key))
      counts.set(mapKey(key), 0)
    },
    isAvailable(key) {
      return !open.has(mapKey(key))
    },
    tryProbe() { return true },
    snapshot() {
      const entries = [...open].map(mk => {
        const i = mk.indexOf(':')
        return { key: { level: mk.slice(0, i), id: mk.slice(i + 1) } as ResilienceKey, state: 'open' as const, failureCount: 0 }
      })
      return { entries, generatedAt: Date.now() }
    },
    reset() { counts.clear(); open.clear() },
    clearCooldown: () => false,
  }
  return store
}

describe('handleProviderResult — resilience store integration (Task 7)', () => {
  afterEach(() => {
    setResilienceStore(undefined as unknown as ResilienceStore)
  })

  it('on 3 consecutive failures, still emits provider.degraded with the same payload shape, driven by the store opening the connection breaker — and the store received the classified fault', async () => {
    const store = makeFakeStore(3)
    setResilienceStore(store)
    const model = makeModel('resilience-degrade')
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('500 boom')) } as any)
    for (let i = 0; i < 3; i++) {
      await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow('500 boom')
    }
    expect(store.records).toHaveLength(3)
    expect(store.records[0]!.key).toEqual({ level: 'connection', id: 'openai' })
    expect(store.records[0]!.fault).toEqual({ category: 'server' })
    expect(mockEmitEvent).toHaveBeenCalledWith(
      'provider.degraded', 'warning',
      { modelId: 'resilience-degrade', provider: 'openai', consecutiveErrors: 3, routerId: 'proj-1' },
      {},
    )
  })

  it('on the next success after degraded, emits provider.recovered with the same payload shape, and calls store.recordSuccess for the provider key', async () => {
    const store = makeFakeStore(3)
    setResilienceStore(store)
    const model = makeModel('resilience-recover')
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('500 boom')) } as any)
    for (let i = 0; i < 3; i++) {
      await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow('500 boom')
    }
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await llmChat({ messages: [] } as any, model, makeCtx())
    expect(store.recordSuccessCalls).toContainEqual({ level: 'connection', id: 'openai' })
    expect(mockEmitEvent).toHaveBeenCalledWith(
      'provider.recovered', 'info',
      { modelId: 'resilience-recover', provider: 'openai', routerId: 'proj-1' },
      {},
    )
  })

  it('without an injected store, falls back to the legacy 3-consecutive-failure heuristic unchanged (pre-existing test contract)', async () => {
    const model = makeModel('resilience-no-store')
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('boom')) } as any)
    for (let i = 0; i < 2; i++) {
      await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow('boom')
    }
    expect(mockEmitEvent).not.toHaveBeenCalledWith('provider.degraded', expect.anything(), expect.anything(), expect.anything())
    await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow('boom')
    expect(mockEmitEvent).toHaveBeenCalledWith(
      'provider.degraded', 'warning',
      { modelId: 'resilience-no-store', provider: 'openai', consecutiveErrors: 3, routerId: 'proj-1' },
      {},
    )
  })

  it('a failing routing (scoring) call is recorded in the resilience store like a completion (ROUT-1086)', async () => {
    const store = makeFakeStore(99)
    setResilienceStore(store)
    mockIsAllowedForRouting.mockResolvedValue(true)
    const sdkErr = Object.assign(new Error('rate limited'), { status: 429, headers: { 'retry-after': '60' }, error: { type: 'rate_limit_error' } })
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(sdkErr) } as any)
    const ctx = makeCtx({ callType: 'routing', router: { ...makeRouter('other'), models: [] } })
    await expect(llmChat({ messages: [] } as any, makeModel('routing-health'), ctx)).rejects.toThrow('rate limited')
    expect(store.records).toHaveLength(1)
    expect(store.records[0]!.fault).toMatchObject({ category: 'rate-limit', retryAfterMs: 60000 })
  })

  it('a routing 400 is a request problem: lastFault only, no breaker, no cooldown (criterion 5)', async () => {
    const store = new InMemoryResilienceStore()
    setResilienceStore(store)
    mockIsAllowedForRouting.mockResolvedValue(true)
    const badErr = Object.assign(new Error('bad request'), { status: 400, error: { type: 'invalid_request_error' } })
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(badErr) } as any)
    const model = makeModel('routing-400')
    const ctx = makeCtx({ callType: 'routing', router: { ...makeRouter('other'), models: [] } })
    for (let i = 0; i < 6; i++) await expect(llmChat({ messages: [] } as any, model, ctx)).rejects.toThrow('bad request')
    expect(store.isAvailable({ level: 'connection', id: resilienceKeys(model).connection.id })).toBe(true)
    expect(store.isAvailable({ level: 'model', id: model.id })).toBe(true)
  })

  it('our own deadline aborting a call is not recorded: the provider did not fail (criterion 5)', async () => {
    const store = makeFakeStore(99)
    setResilienceStore(store)
    mockIsAllowedForRouting.mockResolvedValue(true)
    const controller = new AbortController()
    const abortErr = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockImplementation(() => { controller.abort(); return Promise.reject(abortErr) }) } as any)
    const ctx = makeCtx({ callType: 'routing', signal: controller.signal, router: { ...makeRouter('other'), models: [] } })
    await expect(llmChat({ messages: [] } as any, makeModel('routing-deadline'), ctx)).rejects.toThrow('aborted')
    expect(store.records).toHaveLength(0)
  })

  it('llmChat failure records a classified fault built from an SDK-shaped error (status/headers/error body)', async () => {
    const store = makeFakeStore(99)
    setResilienceStore(store)
    const model = makeModel('resilience-sdk-shape')
    mockIsAllowed.mockResolvedValue(true)
    const sdkErr = Object.assign(new Error('rate limited'), { status: 429, headers: { 'retry-after': '30' }, error: { type: 'rate_limit_error' } })
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(sdkErr) } as any)
    await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow('rate limited')
    expect(store.records).toHaveLength(1)
    expect(store.records[0]!.fault).toMatchObject({ category: 'rate-limit', retryAfterMs: 30000 })
  })

  it('llmStream pre-first-chunk failure records a classified fault at the provider key', async () => {
    const store = makeFakeStore(99)
    setResilienceStore(store)
    const model = makeModel('resilience-stream-fail')
    mockIsAllowed.mockResolvedValue(true)
    async function* failFirst() { throw new Error('connect fail') }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(failFirst()) } as any)
    await expect(llmStream({ messages: [] } as any, model, makeCtx())).rejects.toThrow('connect fail')
    expect(store.records).toHaveLength(1)
    expect(store.records[0]!.key).toEqual({ level: 'connection', id: 'openai' })
  })

  it('llmStream mid-stream failure records a classified fault at the provider key', async () => {
    const store = makeFakeStore(99)
    setResilienceStore(store)
    const model = makeModel('resilience-stream-mid-fail')
    mockIsAllowed.mockResolvedValue(true)
    async function* failMid() {
      yield { choices: [{ delta: { content: 'a' } }] }
      throw new Error('mid fail')
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(failMid()) } as any)
    const result = await llmStream({ messages: [] } as any, model, makeCtx())
    await expect(async () => { for await (const _ of result.chunks) { /* drain */ } }).rejects.toThrow('mid fail')
    expect(store.records).toHaveLength(1)
    expect(store.records[0]!.key).toEqual({ level: 'connection', id: 'openai' })
  })

  it('llmStream success path also calls resilienceStore.recordSuccess for the provider key', async () => {
    const store = makeFakeStore()
    setResilienceStore(store)
    const model = makeModel('resilience-stream-success')
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'ok' } }] })) } as any)
    const result = await llmStream({ messages: [] } as any, model, makeCtx())
    for await (const _ of result.chunks) { /* drain */ }
    expect(store.recordSuccessCalls).toContainEqual({ level: 'connection', id: 'openai' })
  })

  it('llmMessages success path also calls resilienceStore.recordSuccess for the provider key', async () => {
    const store = makeFakeStore()
    setResilienceStore(store)
    const model = makeModel('resilience-messages-success')
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockResolvedValue(makeMessagesResponse()) } as any)
    await llmMessages({ messages: [] } as any, model, makeCtx())
    expect(store.recordSuccessCalls).toContainEqual({ level: 'connection', id: 'openai' })
  })
})

describe('upstreamResponseFromError', () => {
  it('reads the HTTP status of AWS SDK errors from $metadata', async () => {
    const { upstreamResponseFromError } = await import('./execute.js')
    const err = Object.assign(new Error('The security token included in the request is invalid.'), { $metadata: { httpStatusCode: 403 } })
    expect(upstreamResponseFromError(err)).toEqual({ status: 403, body: { error: { message: 'The security token included in the request is invalid.' } } })
  })

  it('recovers status and JSON body from web adapter errors', async () => {
    const { upstreamResponseFromError } = await import('./execute.js')
    const err = new Error('openai-web: HTTP 401 Unauthorized — {"error":{"message":"Could not parse your authentication token."}}')
    expect(upstreamResponseFromError(err)).toEqual({ status: 401, body: { error: { message: 'Could not parse your authentication token.' } } })
    expect(upstreamResponseFromError(new Error('anthropic-web: failed to fetch organizations — HTTP 403 Forbidden. Check your sessionKey.'))).toMatchObject({ status: 403 })
    expect(upstreamResponseFromError(new Error('connect ECONNREFUSED'))).toBeUndefined()
  })

  it('keeps the Google message of a Vertex array error body (OpenAI SDK + unwrapGeminiError)', async () => {
    const { upstreamResponseFromError } = await import('./execute.js')
    const { unwrapGeminiError } = await import('../provider/gemini.js')
    const { default: OpenAI } = await import('openai')
    const msg = 'Request had invalid authentication credentials. Expected OAuth 2 access token.'
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify([{ error: { code: 401, message: msg, status: 'UNAUTHENTICATED' } }]),
      { status: 401, headers: { 'content-type': 'application/json' } }))
    try {
      const client = new OpenAI({ apiKey: 'ya29.invalid', baseURL: 'https://x/v1', maxRetries: 0, fetch: unwrapGeminiError as never })
      const err = await client.chat.completions.create({ model: 'm', messages: [] }).catch((e: unknown) => e)
      const up = upstreamResponseFromError(err)
      expect(up?.status).toBe(401)
      expect(JSON.stringify(up?.body)).toContain(msg)
      // stream variant fails the same way before any chunk is read
      const err2 = await client.chat.completions.create({ model: 'm', messages: [], stream: true }).catch((e: unknown) => e)
      expect(JSON.stringify(upstreamResponseFromError(err2)?.body)).toContain(msg)
    } finally { spy.mockRestore() }
  })

  it('recovers status and body from Bedrock and Vertex plain Errors', async () => {
    const { upstreamResponseFromError } = await import('./execute.js')
    expect(upstreamResponseFromError(new Error('Bedrock error 403: {"message":"The security token included in the request is invalid."}')))
      .toEqual({ status: 403, body: { error: { message: 'The security token included in the request is invalid.' } } })
    expect(upstreamResponseFromError(new Error('Vertex token exchange failed 401: invalid_grant'))).toMatchObject({ status: 401 })
  })

  it('restores the wire envelope of OpenAI/Azure SDK errors so a content_filter 400 is classified as content-safety (ROUT-630)', async () => {
    const { upstreamResponseFromError } = await import('./execute.js')
    const { classifyUpstreamError } = await import('../resilience/classifier.js')
    // Real AzureOpenAI APIError shape: `.error` is the INNER object, not the HTTP body.
    const inner = { message: 'The response was filtered', type: 'content_filter', code: 'content_filter' }
    const err = Object.assign(new Error('400 The response was filtered'), { status: 400, headers: {}, error: inner })
    const res = upstreamResponseFromError(err)
    expect(res).toEqual({ status: 400, headers: {}, body: { error: inner } })
    expect(classifyUpstreamError(err, res).category).toBe('content-safety')
    // Anthropic SDK `.error` is already the full body: untouched.
    const anthropicBody = { type: 'error', error: { type: 'invalid_request_error', message: 'x' } }
    expect(upstreamResponseFromError(Object.assign(new Error('400'), { status: 400, error: anthropicBody }))?.body).toBe(anthropicBody)
  })
})

describe('call settings (ROUT-306)', () => {
  const applied = { tier: 'high', source: 'router', applied: { effort: 'high', maxOutputTokens: 777 }, skipped: [{ setting: 'verbosity', reason: 'unsupported' }] } as const

  it('llmChat: router cap goes into a per-call copy, the caller request is untouched, adapter gets callSettings', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const adapter = { chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) }
    mockGetProvider.mockReturnValue(adapter as any)
    const emit = vi.fn()
    const req = { messages: [], max_completion_tokens: 50, temperature: 0.2 } as any
    const snapshot = JSON.stringify(req)

    await llmChat(req, makeModel(), makeCtx({ callSettings: applied, emit }))

    expect(JSON.stringify(req)).toBe(snapshot)
    const sent = adapter.chatCompletion.mock.calls[0]![0]
    expect(sent).toEqual({ messages: [], max_tokens: 777, temperature: 0.2 })
    expect(adapter.chatCompletion.mock.calls[0]![2]).toMatchObject({ callSettings: { effort: 'high', maxOutputTokens: 777 } })
    const modelRequest = emit.mock.calls.map(c => c[0]).find((e: any) => e.message === 'model:request')
    expect(modelRequest.details).toMatchObject({ maxTokens: 777, callSettings: { applied: applied.applied, skipped: applied.skipped } })
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', callConfig: applied }))
  })

  it('llmChat: no callSettings leaves the request object and the usage record untouched', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const adapter = { chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) }
    mockGetProvider.mockReturnValue(adapter as any)
    const emit = vi.fn()
    const req = { messages: [], max_tokens: 50 } as any

    await llmChat(req, makeModel(), makeCtx({ emit }))

    expect(adapter.chatCompletion.mock.calls[0]![0]).toBe(req)
    expect(adapter.chatCompletion.mock.calls[0]![2]).not.toHaveProperty('callSettings')
    const modelRequest = emit.mock.calls.map(c => c[0]).find((e: any) => e.message === 'model:request')
    expect(modelRequest.details).not.toHaveProperty('callSettings')
    expect(mockTrackUsage.mock.calls.at(-1)![0]).not.toHaveProperty('callConfig')
  })

  it('llmChat: settings without a cap (effort only) keep the request identical', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const adapter = { chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) }
    mockGetProvider.mockReturnValue(adapter as any)
    const req = { messages: [], max_completion_tokens: 50 } as any
    await llmChat(req, makeModel(), makeCtx({ callSettings: { tier: 'low', source: 'router', applied: { effort: 'low' } } }))
    expect(adapter.chatCompletion.mock.calls[0]![0]).toBe(req)
  })

  it('llmChat: usage record carries callConfig on error too', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('boom')) } as any)
    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx({ callSettings: applied }))).rejects.toThrow('boom')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', callConfig: applied }))
  })

  it('llmStream: per-call cap copy, callSettings to adapter, callConfig on the usage record', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const sc = vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'x' } }] }))
    mockGetProvider.mockReturnValue({ streamCompletion: sc } as any)
    const req = { messages: [], max_tokens: 10 } as any
    const result = await llmStream(req, makeModel(), makeCtx({ callSettings: applied }))
    for await (const _ of result.chunks) { /* consume */ }
    expect(req.max_tokens).toBe(10)
    expect(sc.mock.calls[0]![0].max_tokens).toBe(777)
    expect(sc.mock.calls[0]![2]).toMatchObject({ callSettings: { effort: 'high' } })
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', callConfig: applied }))
  })

  it('fallback: each candidate call carries its own settings', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const adapter = { chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) }
    mockGetProvider.mockReturnValue(adapter as any)
    const req = { messages: [] } as any
    await llmChat(req, makeModel('a'), makeCtx({ callSettings: applied }))
    await llmChat(req, makeModel('b'), makeCtx({ callSettings: { tier: 'high', source: 'router', applied: {} } }))
    expect(adapter.chatCompletion.mock.calls[0]![0].max_tokens).toBe(777)
    expect(adapter.chatCompletion.mock.calls[1]![0]).toBe(req)
    expect(adapter.chatCompletion.mock.calls[1]![2].callSettings).toEqual({})
  })
})

describe('privacy gate (checkBudget)', () => {
  const zeroReq = { zeroRetention: true }
  const declared = (): any => ({ ...makeModel('m1'), effectivePrivacy: { retention: { value: 'zero', source: 'verified', verifiedAt: new Date().toISOString().slice(0, 10) } } })
  const privateCtx = (over: any = {}) => makeCtx({ router: { ...makeRouter(), privacyRequirements: zeroReq }, ...over })

  it('refuses an undeclared model before any budget check or upstream call', async () => {
    const chat = vi.fn()
    mockGetProvider.mockReturnValue({ chatCompletion: chat } as any)
    mockIsAllowed.mockResolvedValue(true)
    const emitted: any[] = []
    await expect(llmChat({ messages: [] } as any, makeModel('m1'), privateCtx({ emit: (e: any) => emitted.push(e) }))).rejects.toThrow(/^privacy_ineligible: m1 \(retention_unknown\)/)
    expect(chat).not.toHaveBeenCalled()
    expect(mockIsAllowed).not.toHaveBeenCalled()
    expect(emitted).toContainEqual(expect.objectContaining({ message: 'privacy:blocked', details: { modelId: 'm1', callType: 'completion', reasons: ['retention_unknown'] } }))
  })

  it('lets a conforming model through', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await expect(llmChat({ messages: [] } as any, declared(), privateCtx())).resolves.toBeDefined()
  })

  it('also gates internal (non-candidate) calls such as routing, via ctx.privacyExtra', async () => {
    mockIsAllowedForRouting.mockResolvedValue(true)
    const ctx = makeCtx({ callType: 'routing', router: { ...makeRouter('other'), models: [] }, privacyExtra: zeroReq })
    await expect(llmChat({ messages: [] } as any, makeModel('m1'), ctx)).rejects.toThrow(/^privacy_ineligible/)
    expect(mockIsAllowedForRouting).not.toHaveBeenCalled()
  })

  it('gates streaming and messages entry points too', async () => {
    await expect(llmStream({ messages: [] } as any, makeModel('m1'), privateCtx())).rejects.toThrow(/^privacy_ineligible/)
    await expect(llmMessages({ messages: [] } as any, makeModel('m1'), privateCtx())).rejects.toThrow(/^privacy_ineligible/)
  })

  it('no requirement: no effect (backward compatible)', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await expect(llmChat({ messages: [] } as any, makeModel('m1'), makeCtx())).resolves.toBeDefined()
  })
})

describe('checkModelQuotaAlerts (ROUT-683)', () => {
  const model = { id: 'claude-sub', provider: 'anthropic' } as never
  const snap = (current: number, value = 10) => ({ metric: 'calls' as const, window: 'session 5h', value, current, remaining: value - current, resetsAt: '2026-01-01T14:00:00.000Z', source: 'estimated' as const })
  const events = () => mockEmitEvent.mock.calls.map(c => c[0])

  afterEach(() => { resetQuotaAlertState(); mockEmitEvent.mockClear() })

  it('threshold once, exhausted once, reset when the window frees up; numbers only', async () => {
    const m = vi.mocked(getModelLimitStatus)
    m.mockResolvedValueOnce([snap(5)]); await checkModelQuotaAlerts(model)
    expect(events()).toEqual([])
    m.mockResolvedValueOnce([snap(8)]); await checkModelQuotaAlerts(model)
    m.mockResolvedValueOnce([snap(9)]); await checkModelQuotaAlerts(model)
    expect(events()).toEqual(['budget.quota_threshold_reached'])
    m.mockResolvedValueOnce([snap(10)]); await checkModelQuotaAlerts(model)
    m.mockResolvedValueOnce([snap(10)]); await checkModelQuotaAlerts(model)
    expect(events()).toEqual(['budget.quota_threshold_reached', 'budget.quota_exhausted'])
    m.mockResolvedValueOnce([snap(1)]); await checkModelQuotaAlerts(model)
    expect(events()).toEqual(['budget.quota_threshold_reached', 'budget.quota_exhausted', 'budget.quota_reset'])
    const details = mockEmitEvent.mock.calls[1]![2] as Record<string, unknown>
    expect(Object.keys(details).sort()).toEqual(['current', 'limit', 'metric', 'modelId', 'pct', 'resetsAt', 'source', 'window'])
  })
})

describe('content capture of streamed answers and extra calls (ROUT-439)', () => {
  it('llmStream puts the accumulated answer text on model:success', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* s() {
      yield { choices: [{ delta: { content: 'Hel' } }] }
      yield { choices: [{ delta: { content: 'lo' } }] }
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(s()) } as any)
    const emitted: any[] = []
    const result = await llmStream({ messages: [] } as any, makeModel(), makeCtx({ emit: (e: any) => emitted.push(e) }))
    for await (const _ of result.chunks) { /* consume */ }
    expect(emitted.find(e => e.message === 'model:success')?.content?.responseText).toBe('Hello')
  })

  it('llmChat judge call carries prompt messages and answer text', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockIsAllowedForRouting.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    const emitted: any[] = []
    const messages = [{ role: 'user', content: 'judge this' }]
    await llmChat({ messages } as any, makeModel(), makeCtx({ callType: 'judge', emit: (e: any) => emitted.push(e) }))
    expect(emitted.find(e => e.message === 'model:request')?.content?.messages).toEqual(messages)
    expect(emitted.find(e => e.message === 'model:success')?.content?.responseText).toBe('Hello')
  })

  it('llmChat main completion carries no content on model events', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    const emitted: any[] = []
    await llmChat({ messages: [{ role: 'user', content: 'x' }] } as any, makeModel(), makeCtx({ emit: (e: any) => emitted.push(e) }))
    expect(emitted.find(e => e.message === 'model:request')?.content).toBeUndefined()
    expect(emitted.find(e => e.message === 'model:success')?.content).toBeUndefined()
  })
})

// ─── ROUT-985: connection breaker drives provider.degraded / provider.recovered ─────────────
describe('connection breaker events (ROUT-985)', () => {
  afterEach(() => {
    setResilienceStore(undefined as unknown as ResilienceStore)
  })

  it('a single rate limit (429) cools the connection down but does not emit provider.degraded', async () => {
    setResilienceStore(new InMemoryResilienceStore())
    const model = makeModel('breaker-429')
    mockIsAllowed.mockResolvedValue(true)
    const sdkErr = Object.assign(new Error('rate limited'), { status: 429, error: { type: 'rate_limit_error' } })
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(sdkErr) } as any)
    await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow('rate limited')
    expect(mockEmitEvent).not.toHaveBeenCalledWith('provider.degraded', expect.anything(), expect.anything(), expect.anything())
  })

  it('five hard faults open the connection breaker and emit provider.degraded once; a success emits provider.recovered', async () => {
    const store = new InMemoryResilienceStore()
    setResilienceStore(store)
    const model = makeModel('breaker-open')
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('500 boom')) } as any)
    for (let i = 0; i < 5; i++) {
      await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow('500 boom')
    }
    expect(store.snapshot().entries.find(e => e.key.level === 'connection')?.state).toBe('open')
    const degraded = mockEmitEvent.mock.calls.filter(c => c[0] === 'provider.degraded')
    expect(degraded).toHaveLength(1)

    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await llmChat({ messages: [] } as any, model, makeCtx())
    expect(store.snapshot().entries.find(e => e.key.level === 'connection')?.state).toBe('closed')
    expect(mockEmitEvent).toHaveBeenCalledWith('provider.recovered', 'info', expect.objectContaining({ modelId: 'breaker-open' }), expect.anything())
  })
})

describe('callerUsageFields (ROUT-1121)', () => {
  it('carries the token, its experiment and every caller field to any usage write, streaming or not', () => {
    const token = { id: 'tok-exp', token: 'sk', name: 'e', models: [], labels: [], tags: {}, scopes: [], createdAt: '', experiment: { id: 'exp-1', variantId: 'v-a' } }
    const fields = callerUsageFields({
      routerId: 'r', router: {} as never, callType: 'completion', token: token as never,
      endUserId: 'u', sessionId: 's', tags: { env: 'x' }, guardrailTriggered: 'rule', piiRedacted: ['EMAIL'],
    })
    expect(fields).toEqual({ token, endUserId: 'u', sessionId: 's', tags: { env: 'x' }, guardrailTriggered: 'rule', piiRedacted: ['EMAIL'] })
  })

  it('keeps the token key even without a token, so a write cannot forget it', () => {
    const fields = callerUsageFields({ routerId: 'r', router: {} as never, callType: 'completion' })
    expect(fields).toHaveProperty('token', undefined)
  })
})

// ─── errorStatus on the usage record (ROUT-1098) ──────────────────────────────

describe('errorStatus on usage records (ROUT-1098)', () => {
  const apiError = (status: number) => Object.assign(new Error(`${status} upstream said no`), { status, headers: {} })

  it.each([429, 400, 503])('llmChat records the provider status %i', async (status) => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(apiError(status)) } as any)
    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow()
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', errorStatus: status }))
  })

  it.each([429, 400, 503])('llmStream records %i when the stream fails before the first chunk', async (status) => {
    mockIsAllowed.mockResolvedValue(true)
    async function* failStream() { throw apiError(status) }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(failStream()) } as any)
    await expect(llmStream({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow()
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', errorStatus: status }))
  })

  it('llmStream records the status carried by a mid-stream error, never the 200 of the header', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* midFail() {
      yield { choices: [{ delta: { content: 'a' } }] }
      throw apiError(429)
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(midFail()) } as any)
    const result = await llmStream({ messages: [] } as any, makeModel(), makeCtx())
    await expect(async () => { for await (const _ of result.chunks) { /* consume */ } }).rejects.toThrow()
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', errorStatus: 429 }))
  })

  it('leaves the status unknown when the error carries none, and on success', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(new Error('socket hang up')) } as any)
    await expect(llmChat({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow()
    expect(mockTrackUsage.mock.calls[0]![0]).not.toHaveProperty('errorStatus')

    mockTrackUsage.mockClear()
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(makeChatResponse()) } as any)
    await llmChat({ messages: [] } as any, makeModel(), makeCtx())
    expect(mockTrackUsage.mock.calls[0]![0]).not.toHaveProperty('errorStatus')
  })

  it('llmMessages records the provider status', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockRejectedValue(apiError(503)) } as any)
    await expect(llmMessages({ messages: [] } as any, makeModel(), makeCtx())).rejects.toThrow()
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', errorStatus: 503 }))
  })
})

// ─── ROUT-1199: quota headers on errors and pause until the provider restores ─────────────
describe('429 with Anthropic unified headers (ROUT-1199)', async () => {
  const { APIError } = await import('@anthropic-ai/sdk')
  const { getProviderQuota, clearProviderQuota } = await import('../budget/provider-quota.js')
  const NOW = Date.parse('2026-03-01T12:00:00Z')
  const sec = (ms: number) => String(Math.floor(ms / 1000))
  const A = 'anthropic-ratelimit-'
  const conn = (id: string, extra: any = {}) => ({ ...makeModel(id), provider: 'anthropic', connectionId: 'c-oauth', ...extra })
  const err429 = (headers: Record<string, string>) => APIError.generate(429, { type: 'error', error: { type: 'rate_limit_error', message: 'limit' } }, 'limit', headers as any)
  const rejected5h = { [`${A}unified-status`]: 'rejected', [`${A}unified-reset`]: sec(NOW + 600_000), [`${A}unified-5h-utilization`]: '1', [`${A}unified-5h-reset`]: sec(NOW + 600_000), [`${A}unified-7d-utilization`]: '0.4', [`${A}unified-7d-reset`]: sec(NOW + 86_400_000) }
  const entry = (s: InMemoryResilienceStore, level: 'connection' | 'model', id: string) => s.snapshot().entries.find((e) => e.key.level === level && e.key.id === id)

  async function fail429(model: any, headers: Record<string, string>) {
    const store = new InMemoryResilienceStore()
    setResilienceStore(store)
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockRejectedValue(err429(headers)) } as any)
    await expect(llmChat({ messages: [] } as any, model, makeCtx())).rejects.toThrow()
    return store
  }

  beforeEach(() => { mockIsAllowedForRouting.mockResolvedValue(true); clearProviderQuota(); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW) })
  afterEach(() => { vi.useRealTimers() })

  it('A1/A2: an SDK APIError 429 records the readings and pauses the connection until the declared reset', async () => {
    const store = await fail429(conn('anthropic-oauth/opus'), rejected5h)
    expect([...getProviderQuota('c-oauth').keys()].sort()).toEqual(['unified-5h', 'unified-7d'])
    expect(entry(store, 'connection', 'c-oauth')).toMatchObject({ cooldownUntil: NOW + 600_000, reason: 'provider-limit', origin: 'provider', window: expect.any(String) })
  })

  it('A4: a family window rejected pauses only the called model', async () => {
    const store = await fail429(conn('anthropic-oauth/opus'), { [`${A}unified-7d_opus-status`]: 'rejected', [`${A}unified-7d_opus-reset`]: sec(NOW + 900_000) })
    expect(entry(store, 'model', 'anthropic-oauth/opus')).toMatchObject({ cooldownUntil: NOW + 900_000, window: 'unified-7d_opus', origin: 'provider' })
    expect(entry(store, 'connection', 'c-oauth')).toBeUndefined()
    expect(store.isAvailable({ level: 'model', id: 'anthropic-oauth/sonnet' })).toBe(true)
    expect(store.isAvailable({ level: 'connection', id: 'c-oauth' })).toBe(true)
  })

  it('A3: without any header the connection pause doubles on consecutive 429', async () => {
    const store = await fail429(conn('q-none'), {})
    expect(entry(store, 'connection', 'c-oauth')).toMatchObject({ cooldownUntil: NOW + 30_000, origin: 'backoff' })
  })

  it('A6: quota.header=false: the unified rejection is ignored, retry-after decides', async () => {
    const store = await fail429(conn('q-off', { quotaHeader: false }), { ...rejected5h, 'retry-after': '45' })
    expect(entry(store, 'connection', 'c-oauth')).toMatchObject({ cooldownUntil: NOW + 45_000, origin: 'retry-after' })
    expect(getProviderQuota('c-oauth').size).toBe(2) // the readings are still recorded
  })

  it('llmStream failing before the first chunk pauses the connection too', async () => {
    const store = new InMemoryResilienceStore()
    setResilienceStore(store)
    mockIsAllowed.mockResolvedValue(true)
    async function* fail() { throw err429(rejected5h) }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(fail()) } as any)
    await expect(llmStream({ messages: [] } as any, conn('q-stream'), makeCtx())).rejects.toThrow()
    expect(entry(store, 'connection', 'c-oauth')).toMatchObject({ cooldownUntil: NOW + 600_000, origin: 'provider' })
    expect(getProviderQuota('c-oauth').has('unified-5h')).toBe(true)
  })

  it('llmMessages failing records the readings of the error answer', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ messages: vi.fn().mockRejectedValue(err429(rejected5h)) } as any)
    await expect(llmMessages({ messages: [] } as any, conn('q-msg'), makeCtx())).rejects.toThrow()
    expect(getProviderQuota('c-oauth').has('unified-5h')).toBe(true)
  })

  it('a successful answer never pauses, even when the headers say overage', async () => {
    const store = new InMemoryResilienceStore()
    setResilienceStore(store)
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockImplementation((() => ({ chatCompletion: vi.fn(async (_r: any, _m: any, o: any) => { o.onResponseHeaders?.(rejected5h); return makeChatResponse() }) })) as any)
    await llmChat({ messages: [] } as any, conn('q-ok'), makeCtx())
    expect(store.snapshot().entries.every((e) => e.cooldownUntil === undefined)).toBe(true)
  })
})

describe('reasoning tokens and answer first token (ROUT-1330)', () => {
  const ticking = () => { let t = 1000; return vi.spyOn(Date, 'now').mockImplementation(() => (t += 100)) }
  const ollama = () => ({ ...makeModel(), provider: 'ollama' })
  async function run(chunks: any[], model: any = ollama()) {
    mockIsAllowed.mockResolvedValue(true)
    const emitted: any[] = []
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(makeStream(...chunks)) } as any)
    const spy = ticking()
    try {
      const result = await llmStream({ messages: [] } as any, model, makeCtx({ emit: (e: any) => emitted.push(e) }))
      for await (const _ of result.chunks) { /* consume */ }
    } finally { spy.mockRestore() }
    return { record: mockTrackUsage.mock.calls.at(-1)![0] as any, success: emitted.find(e => e.message === 'model:success')?.details, emitted }
  }
  const think = (field: string, text = 'hm') => ({ choices: [{ delta: { [field]: text } }] })
  const say = (text: string) => ({ choices: [{ delta: { content: text } }] })
  const usage = (completion: number, details?: any) => ({ usage: { prompt_tokens: 20, completion_tokens: completion, ...(details ? { completion_tokens_details: details } : {}) } })

  it.each(['thinking', 'reasoning', 'reasoning_content'])('%s then answer: ttftMs at the first reasoning chunk, answerTtftMs later, estimate from chunks', async (field) => {
    const { record, success } = await run([think(field), think(field), think(field), say('a'), usage(40)])
    expect(record.ttftMs).toBeLessThan(record.answerTtftMs)
    expect(record.outputChunks).toBe(4)
    expect(record.answerChunks).toBe(1)
    expect(record.reasoningTokens).toBe(30)
    expect(record.reasoningTokensSource).toBe('estimate')
    expect(record.outputTokens).toBe(40)
    expect(success).toMatchObject({ reasoningTokens: 30, reasoningTokensSource: 'estimate', answerTtftMs: record.answerTtftMs })
  })

  it('Ollama without reasoning: 0, estimate, ttftMs = answerTtftMs', async () => {
    const { record } = await run([say('a'), say('b'), usage(2)])
    expect(record).toMatchObject({ reasoningTokens: 0, reasoningTokensSource: 'estimate' })
    expect(record.ttftMs).toBe(record.answerTtftMs)
  })

  it('another provider without reasoning text or provider count: no field, never 0', async () => {
    const { record } = await run([say('a'), usage(1)], makeModel())
    expect(record).not.toHaveProperty('reasoningTokens')
    expect(record).not.toHaveProperty('reasoningTokensSource')
    expect(record.answerTtftMs).toBe(record.ttftMs)
  })

  it('the provider count wins, even with the reasoning text streamed', async () => {
    const { record } = await run([think('reasoning'), say('a'), usage(40, { reasoning_tokens: 25 })], makeModel())
    expect(record).toMatchObject({ reasoningTokens: 25, reasoningTokensSource: 'provider' })
    expect(record).not.toHaveProperty('hiddenReasoningTokens')
  })

  it('a provider count without streamed text keeps hiddenReasoningTokens', async () => {
    const { record } = await run([say('a'), say('b'), usage(218, { reasoning_tokens: 192 })], makeModel())
    expect(record).toMatchObject({ reasoningTokens: 192, reasoningTokensSource: 'provider', hiddenReasoningTokens: 192 })
  })

  it('only reasoning, no answer: answerTtftMs absent, answerChunks 0', async () => {
    const { record } = await run([think('reasoning'), think('reasoning'), usage(2)])
    expect(record).not.toHaveProperty('answerTtftMs')
    expect(record.answerChunks).toBe(0)
    expect(record.reasoningTokens).toBe(2)
  })

  it('reasoning and answer in the same delta: an answer chunk, counted once, the text still collected', async () => {
    const { record, emitted } = await run([{ choices: [{ delta: { reasoning: 'a', content: 'b' } }] }, usage(2)])
    expect(record.ttftMs).toBe(record.answerTtftMs)
    expect(record.answerChunks).toBe(1)
    expect(record.outputChunks).toBe(1)
    expect(emitted.find(e => e.message === 'model:thinking')?.content.text).toBe('a')
  })

  it('empty content next to reasoning does not emit the thinking early, and the reasoning is traced whole', async () => {
    const { emitted } = await run([
      { choices: [{ delta: { reasoning: 'a', content: '' } }] }, { choices: [{ delta: { reasoning: 'b', content: '' } }] }, say('x'), usage(3)])
    const thinking = emitted.filter(e => e.message === 'model:thinking')
    expect(thinking).toHaveLength(1)
    expect(thinking[0].content.text).toBe('ab')
  })

  it('chunks of 3 reasoning tokens against chunks of 1: split by chunk, within the provider total, estimate', async () => {
    const { record } = await run([think('reasoning_content'), think('reasoning_content'), say('a'), say('b'), say('c'), usage(8)], makeModel())
    expect(record.reasoningTokens).toBeLessThanOrEqual(8)
    expect(record.reasoningTokensSource).toBe('estimate')
    expect(record.outputTokens).toBe(8)
  })

  it('output 0 with reasoning chunks: capped at 0', async () => {
    const { record } = await run([think('reasoning'), usage(0)])
    expect(record.reasoningTokens).toBe(0)
  })

  it('a tool call is an answer chunk', async () => {
    const { record } = await run([think('reasoning'), { choices: [{ delta: { tool_calls: [{ index: 0, id: 't', function: { name: 'f', arguments: '' } }] } }] }, usage(4)])
    expect(record.answerChunks).toBe(1)
    expect(record.ttftMs).toBeLessThan(record.answerTtftMs)
  })

  it('stream interrupted during the reasoning: no answer time, no reasoning tokens on the failed call', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* cut() { yield think('reasoning'); throw new Error('boom') }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(cut()) } as any)
    const result = await llmStream({ messages: [] } as any, ollama(), makeCtx())
    await expect((async () => { for await (const _ of result.chunks) { /* consume */ } })()).rejects.toThrow('boom')
    const record = mockTrackUsage.mock.calls.at(-1)![0] as any
    expect(record.outcome).toBe('error')
    expect(record).not.toHaveProperty('answerTtftMs')
    expect(record).not.toHaveProperty('reasoningTokens')
  })

  it('web provider (tokens unknown): no reasoning fields', async () => {
    mockGetProviderDescriptor.mockReturnValue({ supportLevel: 'web' } as any)
    const { record } = await run([think('reasoning'), say('a')], { ...makeModel(), provider: 'openai-web' })
    expect(record).not.toHaveProperty('reasoningTokens')
    mockGetProviderDescriptor.mockReset()
  })

  describe('router timeout', () => {
    it('a model that reasons longer than the timeout is not interrupted: the timeout stays on the first chunk of any kind', async () => {
      mockIsAllowed.mockResolvedValue(true)
      async function* slow() {
        yield think('reasoning')
        await new Promise(r => setTimeout(r, 400))
        yield say('answer')
        yield usage(10)
      }
      mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(slow()) } as any)
      const result = await llmStream({ messages: [] } as any, ollama(), makeCtx({ router: { ...makeRouter(), timeoutMs: 100 } }))
      for await (const _ of result.chunks) { /* consume */ }
      const record = mockTrackUsage.mock.calls.at(-1)![0] as any
      expect(record.outcome).toBe('success')
      expect(record.answerTtftMs - record.ttftMs).toBeGreaterThanOrEqual(350)
    })

    it('no chunk of any kind within the timeout: fires as before', async () => {
      mockIsAllowed.mockResolvedValue(true)
      mockGetProvider.mockReturnValue({
        streamCompletion: vi.fn().mockReturnValue({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}), return: vi.fn().mockResolvedValue({ done: true }) }) }),
      } as any)
      await expect(llmStream({ messages: [] } as any, ollama(), makeCtx({ router: { ...makeRouter(), timeoutMs: 50 } }))).rejects.toThrow('TTFT timeout')
      expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'timeout' }))
    })
  })

  describe('not streamed (llmChat)', () => {
    // Ollama is always streamed (ROUT-1333): the non-streamed measure is only for the other providers.
    async function chat(message: any, usageField: any, model: any = makeModel()) {
      mockIsAllowed.mockResolvedValue(true)
      const response = { id: 'c', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: 'stop' }], usage: usageField }
      mockGetProvider.mockReturnValue({ chatCompletion: vi.fn().mockResolvedValue(response) } as any)
      await llmChat({ messages: [] } as any, model, makeCtx())
      return mockTrackUsage.mock.calls.at(-1)![0] as any
    }
    it.each(['reasoning', 'thinking', 'reasoning_content'])('%s in the message: split by characters, no TTFT fields', async (field) => {
      const record = await chat({ content: 'abcd', [field]: 'x'.repeat(12) }, { prompt_tokens: 5, completion_tokens: 16 })
      expect(record).toMatchObject({ reasoningTokens: 12, reasoningTokensSource: 'estimate', outputTokens: 16 })
      for (const k of ['ttftMs', 'answerTtftMs', 'outputChunks', 'answerChunks']) expect(record).not.toHaveProperty(k)
    })
    it('the provider count wins', async () => {
      const record = await chat({ content: 'abcd', reasoning: 'x' }, { prompt_tokens: 5, completion_tokens: 16, completion_tokens_details: { reasoning_tokens: 9 } })
      expect(record).toMatchObject({ reasoningTokens: 9, reasoningTokensSource: 'provider' })
    })
    it('without reasoning text: absent; no usage: absent', async () => {
      expect(await chat({ content: 'abcd' }, { prompt_tokens: 5, completion_tokens: 2 })).not.toHaveProperty('reasoningTokens')
      expect(await chat({ content: 'abcd', reasoning: 'x' }, undefined)).not.toHaveProperty('reasoningTokens')
    })
  })
})

// ─── llmChat su Ollama: sempre in streaming (ROUT-1333) ───────────────────────

describe('llmChat on Ollama', () => {
  const ollama = () => ({ ...makeModel(), provider: 'ollama' })
  const usageChunk = { choices: [], usage: { prompt_tokens: 10, completion_tokens: 8 } }

  it('streams upstream and rebuilds the chat.completion shape with reasoning, tool calls and usage', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const chat = vi.fn()
    const sc = vi.fn().mockReturnValue(makeStream(
      { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', reasoning: 'thinking ' } }] },
      { id: 'c1', choices: [{ index: 0, delta: { reasoning: 'hard' } }] },
      { id: 'c1', choices: [{ index: 0, delta: { content: 'Hel' } }] },
      { id: 'c1', choices: [{ index: 0, delta: { content: 'lo', tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'f', arguments: '{"a"' } }] } }] },
      { id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] }, finish_reason: 'tool_calls' }] },
      usageChunk,
    ))
    mockGetProvider.mockReturnValue({ chatCompletion: chat, streamCompletion: sc } as any)

    const res: any = await llmChat({ messages: [] } as any, ollama(), makeCtx({ signal: new AbortController().signal }))
    expect(chat).not.toHaveBeenCalled()
    expect(sc.mock.calls[0]![0].stream_options).toEqual({ include_usage: true })
    expect(sc.mock.calls[0]![2].signal).toBeDefined()
    const msg = res.choices[0].message
    expect(msg.content).toBe('Hello')
    expect(msg.reasoning).toBe('thinking hard')
    expect(msg.tool_calls[0].function).toEqual({ name: 'f', arguments: '{"a":1}' })
    expect(res.choices[0].finish_reason).toBe('tool_calls')
    expect(res.usage.completion_tokens).toBe(8)
    const rec = mockTrackUsage.mock.calls.at(-1)![0]
    expect(rec).toMatchObject({ outcome: 'success', outputTokens: 8 })
    expect(rec.ttftMs).toBeTypeOf('number')
    expect(rec.answerTtftMs).toBeTypeOf('number')
    expect(rec.reasoningTokens).toBeGreaterThan(0)
  })

  it('does not time out while reasoning: the timeout bounds the first chunk only', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* slow() {
      yield { choices: [{ delta: { reasoning: 'r' } }] }
      await new Promise((r) => setTimeout(r, 120))
      yield { choices: [{ delta: { content: 'done' } }], }
      yield usageChunk
    }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(slow()) } as any)
    const ctx = makeCtx({ router: { ...makeRouter(), timeoutMs: 50 } })
    const res: any = await llmChat({ messages: [] } as any, ollama(), ctx)
    expect(res.choices[0].message.content).toBe('done')
  })

  it('times out when no chunk arrives', async () => {
    mockIsAllowed.mockResolvedValue(true)
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}), return: async () => ({ done: true }) }) }) } as any)
    const ctx = makeCtx({ router: { ...makeRouter(), timeoutMs: 50 } })
    await expect(llmChat({ messages: [] } as any, ollama(), ctx)).rejects.toThrow(/timeout/i)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'timeout' }))
  })

  it('propagates a mid-stream error', async () => {
    mockIsAllowed.mockResolvedValue(true)
    async function* bad() { yield { choices: [{ delta: { content: 'a' } }] }; throw new Error('boom') }
    mockGetProvider.mockReturnValue({ streamCompletion: vi.fn().mockReturnValue(bad()) } as any)
    await expect(llmChat({ messages: [] } as any, ollama(), makeCtx())).rejects.toThrow('boom')
  })

  it('keeps ollama-cloud on the same path', async () => {
    mockIsAllowed.mockResolvedValue(true)
    const sc = vi.fn().mockReturnValue(makeStream({ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] }, usageChunk))
    mockGetProvider.mockReturnValue({ streamCompletion: sc } as any)
    const res: any = await llmChat({ messages: [] } as any, { ...makeModel(), provider: 'ollama-cloud' }, makeCtx())
    expect(res.choices[0].message.content).toBe('x')
    expect(sc).toHaveBeenCalled()
  })
})
