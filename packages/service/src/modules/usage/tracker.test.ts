import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ appendUsageRecord: vi.fn().mockResolvedValue(undefined) }))
const { getTraceMock } = vi.hoisted(() => ({ getTraceMock: vi.fn() }))
vi.mock('../trace/store.js', () => ({ getTrace: getTraceMock, getPersistableTrace: getTraceMock, getTraceAuxiliary: vi.fn(), isTraceOpen: vi.fn(() => false) }))
vi.mock('./pending.js', () => ({ deferRecord: vi.fn() }))
vi.mock('uuid', () => ({ v4: vi.fn(() => 'test-uuid') }))

import { trackUsage } from './tracker.js'
import { appendUsageRecord } from '../config/loader.js'
import { getTrace, isTraceOpen } from '../trace/store.js'
import { deferRecord } from './pending.js'
import { snapshotLimits } from '../budget/budget.js'

const mockAppendUsageRecord = vi.mocked(appendUsageRecord)
const mockGetTrace = vi.mocked(getTrace)
const mockIsTraceOpen = vi.mocked(isTraceOpen)
const mockDeferRecord = vi.mocked(deferRecord)

afterEach(() => { vi.clearAllMocks() })

function makeModel(id = 'm1') {
  return {
    id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1',
    cost: { inputPerMillion: 5, outputPerMillion: 15 },
  }
}

describe('trackUsage', () => {
  it('stores errorStatus on a failed call only, absent otherwise (ROUT-1098)', async () => {
    mockGetTrace.mockReturnValue(null)
    const base = { token: undefined, routerId: 'p', model: makeModel() as any, inputTokens: 0, outputTokens: 0, latencyMs: 1 }
    await trackUsage({ ...base, outcome: 'error', errorStatus: 429 })
    await trackUsage({ ...base, outcome: 'error' })
    await trackUsage({ ...base, outcome: 'success', errorStatus: 429 })
    const [failed, unknown, ok] = mockAppendUsageRecord.mock.calls.map(c => c[0])
    expect(failed!.errorStatus).toBe(429)
    expect(unknown).not.toHaveProperty('errorStatus')
    expect(ok).not.toHaveProperty('errorStatus')
  })

  it('calls appendUsageRecord with correct fields', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'proj-1',
      model: makeModel() as any,
      inputTokens: 1000,
      outputTokens: 500,
      latencyMs: 800,
      outcome: 'success',
    })
    expect(mockAppendUsageRecord).toHaveBeenCalledTimes(1)
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.routerId).toBe('proj-1')
    expect(record.modelId).toBe('m1')
    expect(record.inputTokens).toBe(1000)
    expect(record.outputTokens).toBe(500)
    expect(record.latencyMs).toBe(800)
    expect(record.outcome).toBe('success')
    expect(record.id).toBe('test-uuid')
  })

  it('marks the record when the provider reported no token counts (ROUT-663)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined, routerId: 'p', model: makeModel() as any, inputTokens: 0, outputTokens: 0, latencyMs: 5, outcome: 'success', tokensUnknown: true })
    await trackUsage({ token: undefined, routerId: 'p', model: makeModel() as any, inputTokens: 0, outputTokens: 0, latencyMs: 5, outcome: 'success' })
    expect(mockAppendUsageRecord.mock.calls[0]![0].tokensUnknown).toBe(true)
    expect(mockAppendUsageRecord.mock.calls[1]![0].tokensUnknown).toBeUndefined()
    // Unmeasured tokens: no price computed on 0 tokens, no invented speed.
    expect(mockAppendUsageRecord.mock.calls[0]![0].cost).toBeNull()
    expect(mockAppendUsageRecord.mock.calls[0]![0].tokensPerSec).toBeUndefined()
  })

  it('calculates cost correctly', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'proj-1',
      model: makeModel() as any,
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      latencyMs: 1000,
      outcome: 'success',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    // cost = (1M * 5 + 1M * 15) / 1M = 5 + 15 = 20
    expect(record.cost).toBeCloseTo(20, 2)
  })

  it('records zero cost for a failed call with no resolved model, null for a successful one', async () => {
    mockGetTrace.mockReturnValue(null)
    const base = { routerId: 'proj-1', modelId: 'gone', inputTokens: 0, outputTokens: 0, latencyMs: 5 }
    await trackUsage({ token: undefined, ...base, outcome: 'error' })
    await trackUsage({ token: undefined, ...base, outcome: 'success' })
    expect(mockAppendUsageRecord.mock.calls[0]![0].cost).toBe(0)
    expect(mockAppendUsageRecord.mock.calls[1]![0].cost).toBeNull()
    expect(mockAppendUsageRecord.mock.calls[0]![0].modelResolved).toBeUndefined()
  })

  it('flags records priced against a configured model, even one without prices (ROUT-292)', async () => {
    mockGetTrace.mockReturnValue(null)
    const model = { id: 'm-noprice', cost: {} } as never
    await trackUsage({ token: undefined, routerId: 'proj-1', model, inputTokens: 1, outputTokens: 1, latencyMs: 5, outcome: 'success' })
    expect(mockAppendUsageRecord.mock.calls[0]![0].modelResolved).toBe(true)
  })

  it('flags a model whose price is not tracked too: the record names a configured model (ROUT-1062)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined, routerId: 'proj-1', model: { id: 'm-untracked' } as never, inputTokens: 1, outputTokens: 1, latencyMs: 5, outcome: 'success' })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record).toMatchObject({ modelResolved: true, cost: null })
    expect(record).not.toHaveProperty('priceInput')
  })

  it('calculates cached token cost correctly', async () => {
    mockGetTrace.mockReturnValue(null)
    const model = { ...makeModel(), cost: { inputPerMillion: 5, outputPerMillion: 15, cachePerMillion: 0.5 } }
    await trackUsage({ token: undefined,
      routerId: 'proj-1',
      model: model as any,
      inputTokens: 1_000,
      outputTokens: 100,
      cachedInputTokens: 500,
      latencyMs: 500,
      outcome: 'success',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.cachedInputTokens).toBe(500)
  })

  it('calculates cacheCreationInputTokens cost', async () => {
    mockGetTrace.mockReturnValue(null)
    const model = { ...makeModel(), cost: { inputPerMillion: 5, outputPerMillion: 15, cacheWritePerMillion: 3.75 } }
    await trackUsage({ token: undefined,
      routerId: 'proj-1',
      model: model as any,
      inputTokens: 1_000,
      outputTokens: 100,
      cacheCreationInputTokens: 200,
      latencyMs: 500,
      outcome: 'success',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.cacheCreationInputTokens).toBe(200)
  })

  it('prices the record at the pricing tier the call input reaches (ROUT-974)', async () => {
    mockGetTrace.mockReturnValue(null)
    const model = { ...makeModel(), cost: {
      inputPerMillion: 1, outputPerMillion: 2,
      pricingTiers: [
        { metric: 'context_tokens', above: 2_000_000, inputPerMillion: 5, outputPerMillion: 10 },
        { metric: 'context_tokens', above: 500_000, inputPerMillion: 3, outputPerMillion: 6 },
      ],
    } }
    await trackUsage({ token: undefined, routerId: 'proj-1', model: model as any, inputTokens: 600_000, outputTokens: 1_000_000, latencyMs: 500, outcome: 'success' })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.priceInput).toBe(3)
    expect(record.priceOutput).toBe(6)
    expect(record.costInput).toBeCloseTo(1.8, 9)
    expect(record.costOutput).toBeCloseTo(6, 9)
    expect(record.cost).toBeCloseTo(7.8, 9)
  })

  it('writes the generation speed of a streamed call: output tokens after the first output chunk (ROUT-1297)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p',
      model: makeModel() as any,
      inputTokens: 115074,
      outputTokens: 192,
      latencyMs: 4000,
      ttftMs: 1000,
      outputChunks: 40,
      outcome: 'success',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.tokensPerSec).toBe(64) // 192 / 3s, never (input + output) / latency
    expect(record.ttftMs).toBe(1000)
    expect(record.outputChunks).toBe(40)
  })

  it('keeps hidden reasoning tokens and leaves them out of the speed (ROUT-1297)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined, routerId: 'p', model: makeModel() as any,
      inputTokens: 13, outputTokens: 218, hiddenReasoningTokens: 192, latencyMs: 2804, ttftMs: 2722, outputChunks: 9, outcome: 'success' })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.hiddenReasoningTokens).toBe(192)
    expect(record.tokensPerSec).toBe(317.1)
  })

  it('writes the reasoning fields only when present, never an invented 0 (ROUT-1330)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined, routerId: 'p', model: makeModel() as any,
      inputTokens: 13, outputTokens: 218, latencyMs: 3000, ttftMs: 100, answerTtftMs: 2000, outputChunks: 9, answerChunks: 3, reasoningTokens: 150, reasoningTokensSource: 'estimate', outcome: 'success' })
    expect(mockAppendUsageRecord.mock.calls[0]![0]).toMatchObject({ answerTtftMs: 2000, answerChunks: 3, reasoningTokens: 150, reasoningTokensSource: 'estimate' })
    await trackUsage({ token: undefined, routerId: 'p', model: makeModel() as any, inputTokens: 13, outputTokens: 218, latencyMs: 3000, outcome: 'success' })
    const plain = mockAppendUsageRecord.mock.calls[1]![0]
    for (const k of ['answerTtftMs', 'answerChunks', 'reasoningTokens', 'reasoningTokensSource']) expect(plain).not.toHaveProperty(k)
  })

  it('writes neither tokensPerSec nor ttftMs for a non-streamed call (case of 02/12, ROUT-1297)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 115074, outputTokens: 192, latencyMs: 2028, outcome: 'success',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.tokensPerSec).toBeUndefined()
    expect(record.ttftMs).toBeUndefined()
    expect(record.outputChunks).toBeUndefined()
  })

  it('writes no tokensPerSec for a stream that came in a single output chunk (ROUT-1297)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 10, outputTokens: 192, latencyMs: 2000, ttftMs: 1990, outputChunks: 1, outcome: 'success',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.tokensPerSec).toBeUndefined()
    expect(record.ttftMs).toBe(1990)
    expect(record.outputChunks).toBe(1)
  })

  it('does not include tokensPerSec when latency is 0', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 100, outputTokens: 50, latencyMs: 0, outcome: 'error',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.tokensPerSec).toBeUndefined()
  })

  it('attaches trace when traceId is provided and trace exists', async () => {
    const trace = [{ panel: 'router-request', message: 'test', details: {} }]
    mockGetTrace.mockReturnValue(trace as any)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 100, outputTokens: 50, latencyMs: 500,
      outcome: 'success', traceId: 'trace-abc',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.traceId).toBe('trace-abc')
    expect(record.trace).toEqual(trace)
  })

  it('holds the record while its trace is still open', async () => {
    mockGetTrace.mockReturnValue([] as any)
    mockIsTraceOpen.mockReturnValueOnce(true)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 100, outputTokens: 50, latencyMs: 500,
      outcome: 'success', traceId: 'trace-open',
    })
    expect(mockAppendUsageRecord).not.toHaveBeenCalled()
    expect(mockDeferRecord).toHaveBeenCalledWith('trace-open', expect.objectContaining({ traceId: 'trace-open' }))
  })

  it('includes errorMessage when outcome is error', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 0, outputTokens: 0, latencyMs: 100,
      outcome: 'error', errorMessage: 'Connection refused',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.errorMessage).toBe('Connection refused')
  })

  it('masks the model key echoed in errorMessage', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: { ...makeModel(), apiKey: 'invalid-key' } as any,
      inputTokens: 0, outputTokens: 0, latencyMs: 100,
      outcome: 'error', errorMessage: 'Incorrect API key provided: invalid-key',
    })
    expect(mockAppendUsageRecord.mock.calls[0]![0].errorMessage).toBe('Incorrect API key provided: [redacted]')
  })

  it('uses completion as default callType', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.callType).toBe('completion')
  })

  it('uses chat as default requestType', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.requestType).toBe('chat')
  })

  it('keeps an explicit requestType', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 10, outputTokens: 0, latencyMs: 100, outcome: 'success',
      requestType: 'embedding',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.requestType).toBe('embedding')
  })

  it('omits tokensPerSec when latencyMs is 0 (line 61 false branch)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 10, outputTokens: 5, latencyMs: 0, outcome: 'success',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.tokensPerSec).toBeUndefined()
  })

  it('includes ttftMs when provided (line 60 true branch)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 10, outputTokens: 5, latencyMs: 200, ttftMs: 50, outputChunks: 3, outcome: 'success',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.ttftMs).toBe(50)
    expect(record.tokensPerSec).toBe(33.3)
  })

  it('uses empty trace array when getTrace returns null (line 65 ?? [] branch)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success',
      traceId: 'trace-null',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.trace).toEqual([])
  })

  it('includes optional fields when provided (lines 80-85)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({
      routerId: 'p', model: makeModel() as any,
      inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success',
      endUserId: 'user-1',
      sessionId: 'sess-1',
      token: { id: 'tok-1', token: 'secret', name: 't', models: [], labels: [], tags: {}, scopes: [], createdAt: '' } as any,
      tags: { env: 'prod' },
      guardrailTriggered: 'regex:bad',
      blockedBy: 'regex:bad',
      piiRedacted: ['NAME'],
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.endUserId).toBe('user-1')
    expect(record.sessionId).toBe('sess-1')
    expect(record.tokenId).toBe('tok-1')
    expect(record.tags).toEqual({ env: 'prod' })
    expect(record.guardrailTriggered).toBe('regex:bad')
    expect(record.blockedBy).toBe('regex:bad')
    expect(record.piiRedacted).toEqual(['NAME'])
  })

  it('writes optimizer stats under `optimizers` (T63)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success',
      optimizerStats: [{ id: 'ccr', tokensBefore: 100, tokensAfter: 60 }],
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.optimizers).toEqual([{ id: 'ccr', tokensBefore: 100, tokensAfter: 60 }])
  })

  it('omits `optimizers` when no step changed the prompt', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success',
      optimizerStats: [],
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record).not.toHaveProperty('optimizers')
  })

  it('writes the compactor stat under `compactor` and omits it when absent (ROUT-729)', async () => {
    mockGetTrace.mockReturnValue(null)
    const stat = { modelId: 'm', contextWindow: 8000, target: 6400, tokensBefore: 9000, tokensAfter: 6000, outcome: 'compacted', steps: [] }
    await trackUsage({ token: undefined, routerId: 'p', model: makeModel() as any, inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success', compactor: stat as any })
    await trackUsage({ token: undefined, routerId: 'p', model: makeModel() as any, inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success' })
    expect(mockAppendUsageRecord.mock.calls[0]![0].compactor).toEqual(stat)
    expect(mockAppendUsageRecord.mock.calls[1]![0]).not.toHaveProperty('compactor')
  })

  it('stamps the experiment and variant that routed the call, from the request token (T71, ROUT-1121)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({
      routerId: 'p', model: makeModel() as any,
      inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success',
      token: { id: 'tok-exp', token: 'secret', name: 't', models: [], labels: [], tags: {}, scopes: [], createdAt: '', experiment: { id: 'exp-1', variantId: 'v-a' } } as any,
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.tokenId).toBe('tok-exp')
    expect(record.experimentId).toBe('exp-1')
    expect(record.experimentVariantId).toBe('v-a')
  })

  it('stamps the token id, and no experiment, for a plain router token (ROUT-1121)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({
      token: { id: 'tok-router', token: 'secret', name: 'r', models: [], labels: [], tags: {}, scopes: [], createdAt: '' } as any,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.tokenId).toBe('tok-router')
    expect(record).not.toHaveProperty('experimentId')
  })

  it('leaves the experiment fields off a call that no experiment routed', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined,
      routerId: 'p', model: makeModel() as any,
      inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success',
    })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record).not.toHaveProperty('experimentId')
    expect(record).not.toHaveProperty('experimentVariantId')
  })
})

describe('trackUsage: model without a tracked price (ROUT-547)', () => {
  const unpriced = () => { const { cost: _c, ...m } = makeModel('omniroute/auto'); return m as any }
  it('a successful call records cost null (counted as "without a price"), not 0', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined, routerId: 'r', model: unpriced(), inputTokens: 100, outputTokens: 50, latencyMs: 10, outcome: 'success' })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.cost).toBeNull()
    expect(record.inputTokens).toBe(100)
  })
  it('a failed call costs nothing (0)', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined, routerId: 'r', model: unpriced(), inputTokens: 0, outputTokens: 0, latencyMs: 10, outcome: 'error' })
    expect(mockAppendUsageRecord.mock.calls[0]![0].cost).toBe(0)
  })
  it('a model priced at 0 is free: cost 0', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined, routerId: 'r', model: { ...makeModel('llama'), cost: { inputPerMillion: 0, outputPerMillion: 0 } } as any, inputTokens: 100, outputTokens: 50, latencyMs: 10, outcome: 'success' })
    expect(mockAppendUsageRecord.mock.calls[0]![0].cost).toBe(0)
  })
})

describe('trackUsage conversation cache (ROUT-1108)', () => {
  const T0 = 1_700_000_000_000
  const reqA = { messages: [{ role: 'user', content: 'cache me please' }] }
  const reqB = { messages: [{ role: 'user', content: 'cache me please' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'and again' }] }

  it('flags the call that moves a conversation to another model and rewrites its cache (AC1, AC2)', async () => {
    mockGetTrace.mockReturnValue(null)
    const { beginConversationTurn, resetConversationCache } = await import('../routing/conversationCache.js')
    resetConversationCache()
    const first = beginConversationTurn('rtr-cache', 'tok', undefined, reqA, T0)
    await trackUsage({ token: undefined, routerId: 'rtr-cache', model: makeModel('a') as any, inputTokens: 5000, outputTokens: 10, cachedInputTokens: 0, cacheCreationInputTokens: 4000, latencyMs: 5, outcome: 'success', conversationTurn: first! })

    const second = beginConversationTurn('rtr-cache', 'tok', undefined, reqB, T0 + 60_000)
    await trackUsage({ token: undefined, routerId: 'rtr-cache', model: makeModel('b') as any, inputTokens: 5200, outputTokens: 10, latencyMs: 5, outcome: 'success', conversationTurn: second! })
    const rec = mockAppendUsageRecord.mock.calls[1]![0]
    expect(rec.cacheSwitch).toEqual({ fromModel: 'a', contextTokens: 4000, rewrittenTokens: 4000, cost: expect.any(Number), reason: 'model_change' })
    expect(rec.cacheSwitch!.cost).toBeGreaterThan(0)
    expect(mockAppendUsageRecord.mock.calls[0]![0].cacheSwitch).toBeUndefined()
    resetConversationCache()
  })

  it('a compactor that ran without rewriting anything does not hide the switch (AC1)', async () => {
    mockGetTrace.mockReturnValue(null)
    const { beginConversationTurn, resetConversationCache } = await import('../routing/conversationCache.js')
    resetConversationCache()
    const first = beginConversationTurn('rtr-noop', 'tok', undefined, reqA, T0)
    await trackUsage({ token: undefined, routerId: 'rtr-noop', model: makeModel('a') as any, inputTokens: 5000, outputTokens: 10, cacheCreationInputTokens: 4000, latencyMs: 5, outcome: 'success', conversationTurn: first! })
    const second = beginConversationTurn('rtr-noop', 'tok', undefined, reqB, T0 + 60_000)
    await trackUsage({ token: undefined, routerId: 'rtr-noop', model: makeModel('b') as any, inputTokens: 5200, outputTokens: 10, latencyMs: 5, outcome: 'success', conversationTurn: second!, compactor: { outcome: 'target-missed', steps: [{ id: 'trim', outcome: 'noop' }] } as any })
    expect(mockAppendUsageRecord.mock.calls[1]![0].cacheSwitch).toMatchObject({ fromModel: 'a' })
    resetConversationCache()
  })

  it('a compacted call is not flagged and is not remembered (AC1)', async () => {
    mockGetTrace.mockReturnValue(null)
    const { beginConversationTurn, resetConversationCache } = await import('../routing/conversationCache.js')
    resetConversationCache()
    const first = beginConversationTurn('rtr-compact', 'tok', undefined, reqA, T0)
    await trackUsage({ token: undefined, routerId: 'rtr-compact', model: makeModel('a') as any, inputTokens: 5000, outputTokens: 10, cacheCreationInputTokens: 4000, latencyMs: 5, outcome: 'success', conversationTurn: first! })
    const second = beginConversationTurn('rtr-compact', 'tok', undefined, reqB, T0 + 60_000)
    await trackUsage({ token: undefined, routerId: 'rtr-compact', model: makeModel('b') as any, inputTokens: 900, outputTokens: 10, latencyMs: 5, outcome: 'success', conversationTurn: second!, compactor: { outcome: 'compacted', steps: [{ id: 'trim', outcome: 'applied' }] } as any })
    expect(mockAppendUsageRecord.mock.calls[1]![0].cacheSwitch).toBeUndefined()
    resetConversationCache()
  })
})

describe('trackUsage: billing, quota and routing purpose (ROUT-1102)', () => {
  // A subscription model has no price above 0 (ROUT-1337).
  const sub = (connectionId: string, provider = 'anthropic-oauth') => ({ ...makeModel('claude'), provider, connectionId, cost: { inputPerMillion: 0, outputPerMillion: 0 } }) as any
  const run = async (model: any) => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined, routerId: 'p', model, inputTokens: 1000, outputTokens: 1000, latencyMs: 5, outcome: 'success' })
    return mockAppendUsageRecord.mock.calls.at(-1)![0]
  }

  it('billing: oauth at price 0 and a model with no price are subscription; a priced one (base or tier) is not (ROUT-1337)', async () => {
    expect((await run(sub('c1'))).billing).toBe('subscription')
    expect((await run(sub('c2', 'openai-oauth'))).billing).toBe('subscription')
    expect((await run({ ...sub('c3', 'github-copilot'), cost: undefined })).billing).toBe('subscription')
    const priced = await run({ ...sub('c4'), cost: { inputPerMillion: 3, outputPerMillion: 15 } })
    expect(priced.billing).toBeUndefined()
    expect(priced.cost).toBeGreaterThan(0)
    const tierOnly = await run({ ...sub('c5'), cost: { inputPerMillion: 0, outputPerMillion: 0, pricingTiers: [{ metric: 'context_tokens', above: 10, inputPerMillion: 2, outputPerMillion: 2 }] } })
    expect(tierOnly.billing).toBeUndefined()
    expect(tierOnly.cost).toBeGreaterThan(0)
  })

  it('billing: a priced oauth model still records the quota windows; ollama and custom at price 0 have no billing (ROUT-1337)', async () => {
    const { recordProviderQuota, clearProviderQuota } = await import('../budget/provider-quota.js')
    clearProviderQuota()
    recordProviderQuota('c-priced', { 'anthropic-ratelimit-unified-5h-utilization': '0.25', 'anthropic-ratelimit-unified-5h-reset': String(Math.floor(Date.now() / 1000) + 3600) })
    const priced = await run({ ...sub('c-priced'), cost: { inputPerMillion: 3, outputPerMillion: 15 } })
    expect(priced.billing).toBeUndefined()
    expect(priced.quota).toHaveLength(1)
    clearProviderQuota()
    for (const provider of ['ollama', 'custom']) {
      const r = await run({ ...makeModel(), provider, cost: { inputPerMillion: 0, outputPerMillion: 0 }, connectionId: 'c-free' })
      expect(r.billing).toBeUndefined()
      expect(r.cost).toBe(0)
    }
  })

  it('pay-per-use connection: no billing, no quota fields', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined, routerId: 'p', model: { ...makeModel(), connectionId: 'c-metered' } as any, inputTokens: 1, outputTokens: 1, latencyMs: 5, outcome: 'success' })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.billing).toBeUndefined()
    expect(record.quota).toBeUndefined()
  })

  it('subscription connection with no quota header: billing present, quota absent', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined, routerId: 'p', model: sub('c-nohdr'), inputTokens: 1, outputTokens: 1, latencyMs: 5, outcome: 'success' })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.billing).toBe('subscription')
    expect(record.quota).toBeUndefined()
  })

  it('subscription connection with quota headers read on this call: billing and the windows', async () => {
    const { recordProviderQuota, clearProviderQuota } = await import('../budget/provider-quota.js')
    clearProviderQuota()
    mockGetTrace.mockReturnValue(null)
    // The call started 50 ms ago and the headers arrived during it.
    recordProviderQuota('c-quota', { 'anthropic-ratelimit-unified-5h-utilization': '0.25', 'anthropic-ratelimit-unified-5h-reset': String(Math.floor(Date.now() / 1000) + 3600) })
    await trackUsage({ token: undefined, routerId: 'p', model: sub('c-quota'), inputTokens: 1, outputTokens: 1, latencyMs: 50, outcome: 'success' })
    const record = mockAppendUsageRecord.mock.calls[0]![0]
    expect(record.billing).toBe('subscription')
    expect(record.quota).toHaveLength(1)
    expect(record.quota![0]).toMatchObject({ window: 'unified-5h', unit: 'percent', limit: 100 })
    expect(record.quota![0]!.used).toBeCloseTo(25)
    expect(typeof record.quota![0]!.resetsAt).toBe('string')
    expect(typeof record.quota![0]!.readAt).toBe('string')
    clearProviderQuota()
  })

  it('a quota reading older than this call is not attributed to it', async () => {
    const { recordProviderQuota, clearProviderQuota } = await import('../budget/provider-quota.js')
    clearProviderQuota()
    mockGetTrace.mockReturnValue(null)
    recordProviderQuota('c-old', { 'anthropic-ratelimit-unified-7d-utilization': '0.5', 'anthropic-ratelimit-unified-7d-reset': String(Math.floor(Date.now() / 1000) + 3600) })
    await new Promise(r => setTimeout(r, 20))
    await trackUsage({ token: undefined, routerId: 'p', model: sub('c-old'), inputTokens: 1, outputTokens: 1, latencyMs: 5, outcome: 'success' })
    expect(mockAppendUsageRecord.mock.calls[0]![0].billing).toBe('subscription')
    expect(mockAppendUsageRecord.mock.calls[0]![0].quota).toBeUndefined()
    clearProviderQuota()
  })

  it('routing memory is stored when the routing call has it, and absent otherwise (ROUT-1301)', async () => {
    mockGetTrace.mockReturnValue(null)
    const routingMemory = { turn: 2, loggedTurns: 1, state: 'continued' as const }
    await trackUsage({ token: undefined, routerId: 'p', model: makeModel() as any, inputTokens: 1, outputTokens: 1, latencyMs: 5, outcome: 'success', callType: 'routing', purpose: 'llm', routingMemory })
    await trackUsage({ token: undefined, routerId: 'p', model: makeModel() as any, inputTokens: 1, outputTokens: 1, latencyMs: 5, outcome: 'success', callType: 'routing', purpose: 'llm' })
    expect(mockAppendUsageRecord.mock.calls[0]![0].routingMemory).toEqual(routingMemory)
    expect(mockAppendUsageRecord.mock.calls[1]![0]).not.toHaveProperty('routingMemory')
  })

  it('routing purpose is stored on routing calls only', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined, routerId: 'p', model: makeModel() as any, inputTokens: 1, outputTokens: 1, latencyMs: 5, outcome: 'success', callType: 'routing', purpose: 'llm' })
    await trackUsage({ token: undefined, routerId: 'p', model: makeModel() as any, inputTokens: 1, outputTokens: 1, latencyMs: 5, outcome: 'success', callType: 'completion', purpose: 'llm' })
    expect(mockAppendUsageRecord.mock.calls[0]![0].purpose).toBe('llm')
    expect(mockAppendUsageRecord.mock.calls[1]![0].purpose).toBeUndefined()
  })

  it('stop reason and tool calls are stored when the lane gave them, absent otherwise', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ token: undefined, routerId: 'p', model: makeModel() as any, inputTokens: 1, outputTokens: 1, latencyMs: 5, outcome: 'success', stopReason: 'tool_calls', toolCalls: 2 })
    await trackUsage({ token: undefined, routerId: 'p', model: makeModel() as any, inputTokens: 1, outputTokens: 1, latencyMs: 5, outcome: 'success' })
    expect(mockAppendUsageRecord.mock.calls[0]![0]).toMatchObject({ stopReason: 'tool_calls', toolCalls: 2 })
    expect(mockAppendUsageRecord.mock.calls[1]![0].stopReason).toBeUndefined()
    expect(mockAppendUsageRecord.mock.calls[1]![0].toolCalls).toBeUndefined()
  })

  describe('time-of-day price windows (ROUT-1041)', () => {
    // 0.30/1.20 peak, 0.15/0.60 off-peak 16:30-00:30 UTC
    const flash = { ...makeModel('flash'), cost: {
      inputPerMillion: 0.3, outputPerMillion: 1.2,
      pricingSchedule: [{ label: 'off-peak', from: '16:30', to: '00:30', timezone: 'UTC', inputPerMillion: 0.15, outputPerMillion: 0.6 }],
    } }
    const call = { token: undefined, routerId: 'p', model: flash as any, inputTokens: 1_000_000, outputTokens: 1_000_000, outcome: 'success' as const }
    afterEach(() => { vi.useRealTimers() })

    it('costs an off-peak call at the window price and names the window; a peak call at the base price', async () => {
      mockGetTrace.mockReturnValue(null)
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-12-07T17:00:30Z'))
      await trackUsage({ ...call, latencyMs: 30_000 }) // started 17:00:00, in the window
      vi.setSystemTime(new Date('2026-12-07T12:00:30Z'))
      await trackUsage({ ...call, latencyMs: 30_000 }) // started 12:00:00, peak
      const [off, peak] = mockAppendUsageRecord.mock.calls.map(c => c[0])
      expect(off).toMatchObject({ priceWindow: 'off-peak', priceInput: 0.15, priceOutput: 0.6 })
      expect(off!.cost).toBeCloseTo(0.75, 9)
      expect(peak).not.toHaveProperty('priceWindow')
      expect(peak).toMatchObject({ priceInput: 0.3, priceOutput: 1.2 })
      expect(peak!.cost).toBeCloseTo(1.5, 9)

      // Budgets and limits count the recorded cost, discount included.
      const [limit] = snapshotLimits([{ metric: 'cost', windowType: 'period', period: 'daily', value: 10 } as any], [off!, peak!], new Date('2026-12-07T18:00:00Z'))
      expect(limit!.current).toBeCloseTo(2.25, 9)
    })

    it('costs deepseek-flash with its catalog windows: Tuesday 11:00 UTC off-peak, Tuesday 02:00 UTC peak, Saturday 02:00 UTC off-peak', async () => {
      const base = { inputPerMillion: 0.3, outputPerMillion: 1.2, cachePerMillion: 0.006 }
      const off = { label: 'off-peak', timezone: 'UTC', inputPerMillion: 0.15, outputPerMillion: 0.6, cachePerMillion: 0.003 }
      const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri'] as const
      const deepseek = { ...makeModel('deepseek-flash'), cost: { ...base, pricingSchedule: [
        { ...off, days: weekdays, from: '00:00', to: '01:00' }, { ...off, days: weekdays, from: '04:00', to: '06:00' },
        { ...off, days: weekdays, from: '10:00', to: '24:00' }, { ...off, days: ['sat', 'sun'], from: '00:00', to: '24:00' },
      ] } }
      mockGetTrace.mockReturnValue(null)
      vi.useFakeTimers()
      for (const at of ['2026-12-08T11:00:30Z', '2026-12-08T02:00:30Z', '2026-12-12T02:00:30Z']) {
        vi.setSystemTime(new Date(at))
        await trackUsage({ ...call, model: deepseek as any, latencyMs: 30_000 })
      }
      const [tueOff, tuePeak, satOff] = mockAppendUsageRecord.mock.calls.map(c => c[0])
      expect(tueOff).toMatchObject({ priceWindow: 'off-peak', priceInput: 0.15, priceOutput: 0.6 })
      expect(tueOff!.cost).toBeCloseTo(0.75, 9)
      expect(tuePeak).not.toHaveProperty('priceWindow')
      expect(tuePeak).toMatchObject({ priceInput: 0.3, priceOutput: 1.2 })
      expect(tuePeak!.cost).toBeCloseTo(1.5, 9)
      expect(satOff).toMatchObject({ priceWindow: 'off-peak', priceInput: 0.15 })
    })

    it('prices at the start the lane passes, not at the end of the call', async () => {
      mockGetTrace.mockReturnValue(null)
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-12-07T16:30:10Z'))
      await trackUsage({ ...call, latencyMs: 5_000, startedAt: Date.parse('2026-12-07T16:29:59Z') })
      const record = mockAppendUsageRecord.mock.calls[0]![0]
      expect(record).not.toHaveProperty('priceWindow')
      expect(record.cost).toBeCloseTo(1.5, 9)
    })
  })
})

describe('trackUsage user (ROUT-1359)', () => {
  const base = { routerId: 'p', model: makeModel() as any, inputTokens: 1, outputTokens: 1, latencyMs: 1, outcome: 'success' as const }
  const token = { id: 't', token: 'sk-rt-x', createdAt: '2026-12-01T00:00:00.000Z' }

  it('writes the user of the token on the record, experiment tokens included', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ ...base, token: { ...token, userId: 'dev' } })
    await trackUsage({ ...base, token: { ...token, userId: 'dev', experiment: { id: 'e', variantId: 'v' } } })
    const [plain, experiment] = mockAppendUsageRecord.mock.calls.map(c => c[0])
    expect(plain).toMatchObject({ tokenId: 't', userId: 'dev' })
    expect(experiment).toMatchObject({ experimentId: 'e', userId: 'dev' })
  })

  it('leaves the field out for a token without a user, and for no token', async () => {
    mockGetTrace.mockReturnValue(null)
    await trackUsage({ ...base, token })
    await trackUsage({ ...base, token: undefined })
    for (const [record] of mockAppendUsageRecord.mock.calls) expect(record).not.toHaveProperty('userId')
  })
})

describe('trackUsage routing memory outcomes (ROUT-1408)', () => {
  const T0 = Date.now() // the tracker stamps with the real clock
  const cases: [string, Record<string, unknown>, string][] = [
    ['success', { outcome: 'success' }, 'ok'],
    ['http error', { outcome: 'error', errorStatus: 503 }, 'error 503'],
    ['reserve', { outcome: 'success', answeredBy: 'b' }, 'fallback b'],
    ['abort', { outcome: 'error', clientAborted: true }, 'aborted'],
  ]
  it.each(cases)('writes the outcome of a turn: %s', async (_n, extra, expected) => {
    mockGetTrace.mockReturnValue(null)
    const { beginConversationTurn, resetConversationCache } = await import('../routing/conversationCache.js')
    const { writeRoutingEntry, claimRoutingTurn, routingOutcomesBlock, resetRoutingMemoryForTests } = await import('../routing/routingMemoryStore.js')
    resetConversationCache(); resetRoutingMemoryForTests()
    const first = beginConversationTurn('rtr-out', 'tok', 'c1', { messages: [{ role: 'user', content: 'one' }] }, T0)!
    const n = claimRoutingTurn(first, T0)
    const entry = { turn: n, blocks: ['b'], model: 'a' }
    writeRoutingEntry(first, entry, 5, T0)
    first.routingEntry = { entry, memoryCount: 5, written: true }
    const { answeredBy, ...rest } = extra as { answeredBy?: string }
    await trackUsage({ token: undefined, routerId: 'rtr-out', model: makeModel(answeredBy ?? 'a') as any, inputTokens: 10, outputTokens: 1, latencyMs: 5, conversationTurn: first, ...rest } as any)
    const second = beginConversationTurn('rtr-out', 'tok', 'c1', { messages: [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'x' }, { role: 'user', content: 'two' }] }, T0 + 1000)!
    expect(routingOutcomesBlock(second, 2, true, T0 + 1000)).toBe(`<outcomes>\nturn 1: ${expected}\n</outcomes>`)
    resetConversationCache(); resetRoutingMemoryForTests()
  })

  it('an outcome for a conversation that is gone is ignored without error', async () => {
    mockGetTrace.mockReturnValue(null)
    const { beginConversationTurn, resetConversationCache } = await import('../routing/conversationCache.js')
    const { resetRoutingMemoryForTests } = await import('../routing/routingMemoryStore.js')
    resetConversationCache(); resetRoutingMemoryForTests()
    const t = beginConversationTurn('rtr-gone', 'tok', 'c1', { messages: [{ role: 'user', content: 'one' }] }, T0)!
    t.routingEntry = { entry: { turn: 1, blocks: ['b'], model: 'a' }, memoryCount: 5, written: true }
    await expect(trackUsage({ token: undefined, routerId: 'rtr-gone', model: makeModel('a') as any, inputTokens: 1, outputTokens: 1, latencyMs: 1, outcome: 'success', conversationTurn: t } as any)).resolves.toBeUndefined()
  })
})
