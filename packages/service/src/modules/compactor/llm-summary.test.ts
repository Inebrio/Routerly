import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import type { CompactorConfig, Message } from '@routerly/shared'
import type { ProxyContext } from '../reverse-proxy/context.js'

vi.mock('../provider/registry.js', () => ({ getProviderAdapter: vi.fn() }))
vi.mock('../budget/budget.js', () => ({
  isAllowed: vi.fn().mockResolvedValue(true),
  isAllowedForRoutingModel: vi.fn().mockResolvedValue(true),
  getLimitUsageSnapshot: vi.fn().mockResolvedValue([]),
}))
vi.mock('../usage/tracker.js', () => ({ trackUsage: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../provider/list-effective.js', () => ({ listEffectiveModels: vi.fn() }))

import { getProviderAdapter } from '../provider/registry.js'
import { isAllowedForRoutingModel } from '../budget/budget.js'
import { trackUsage } from '../usage/tracker.js'
import { listEffectiveModels } from '../provider/list-effective.js'
import { calculateCost } from '../../lib/cost.js'
import { estimateInputTokens } from '../routing/request-content.js'
import { compactorApply } from './index.js'
import { clearSummaryCache, getSummary, putSummary } from './cache.js'

const SUMMARY_MODEL = {
  id: 'sum',
  name: 'sum',
  provider: 'openai',
  endpoint: 'https://api.openai.com/v1',
  contextWindow: 100_000,
  cost: { inputPerMillion: 3, outputPerMillion: 15 },
} as never

const chatCompletion = vi.fn()
const reply = (content = 'SUMMARY-TEXT') => ({
  id: 'x',
  object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1000, completion_tokens: 200 },
})

beforeEach(() => {
  clearSummaryCache()
  chatCompletion.mockReset().mockResolvedValue(reply())
  vi.mocked(getProviderAdapter).mockReturnValue({ chatCompletion } as never)
  vi.mocked(listEffectiveModels).mockResolvedValue([SUMMARY_MODEL])
})
afterEach(() => {
  vi.clearAllMocks()
  vi.useRealTimers()
})

const big = (n: number, c = 'x') => c.repeat(n)

/** Plain chat: `n` turns of ~600 tokens each. */
function chat(n: number): Message[] {
  const out: Message[] = [{ role: 'system', content: 'be brief' }]
  for (let i = 0; i < n; i++) {
    out.push({ role: 'user', content: `question-${i} ${big(1200)}` })
    out.push({ role: 'assistant', content: `answer-${i} ${big(1200)}` })
  }
  return out
}

/** Anthropic shape, ONE user prompt then `n` tool rounds. */
function anthropicAgent(n: number): Message[] {
  const out: Message[] = [{ role: 'user', content: 'do the job' }]
  for (let i = 0; i < n; i++) {
    out.push({ role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'f', input: { i } }] as never })
    out.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: `result-${i} ${big(2000)}` }] as never })
  }
  return out
}

const cfg = (c: Partial<CompactorConfig> = {}): CompactorConfig => ({
  enabled: true, mode: 'if-needed',
  summaryModelId: 'sum',
  policies: [{ id: 'llm-summary', enabled: true }],
  ...c,
})

interface Opts { messages?: Message[]; window?: number; compactor?: CompactorConfig; conversationId?: string; responses?: boolean }
function mk(o: Opts = {}): ProxyContext {
  const body = { model: 'r', messages: o.messages ?? chat(8) }
  return {
    routerId: 'r',
    router: { id: 'r', kind: 'router', models: [], tokens: [], compactor: o.compactor ?? cfg() },
    token: { id: 'tok' },
    traceId: 'trace-1',
    ...(o.conversationId ? { conversationId: o.conversationId } : {}),
    request: body,
    original: o.responses ? { model: 'r', input: [{ role: 'user', content: 'raw' }] } : body,
    responsesApi: !!o.responses,
    candidates: [{ model: 'a' }, { model: 'b' }],
    attempt: { model: { id: 'a', provider: 'openai', contextWindow: o.window ?? 3000 }, candidate: { model: 'b' } },
    emit: vi.fn(),
    log: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  } as unknown as ProxyContext
}

const entries = (ctx: ProxyContext, kind: string) =>
  (ctx.emit as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).filter((e) => e.message === kind)
const steps = (ctx: ProxyContext) => entries(ctx, 'compactor:step').map((e) => e.details)
const check = (ctx: ProxyContext) => entries(ctx, 'compactor:check')[0].details
const msgs = (ctx: ProxyContext) => ctx.request.messages as Message[]
const text = (m: Message) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
const sentToSummaryModel = (call = 0): string => (chatCompletion.mock.calls[call]![0].messages as Message[]).map(text).join('\n')

describe('llm-summary policy', () => {
  it('OpenAI chat: replaces the oldest turns by one summary merged into the first kept user message', async () => {
    const ctx = mk()
    const before = estimateInputTokens(ctx.request)
    await compactorApply.run(ctx)

    const out = msgs(ctx)
    expect(out[0]).toEqual({ role: 'system', content: 'be brief' }) // system untouched
    expect(out).toHaveLength(1 + 6) // system + the 3 newest turns
    expect(out[1]!.role).toBe('user')
    expect(text(out[1]!)).toMatch(/^\[Summary of earlier conversation\]\nSUMMARY-TEXT\n\nquestion-5/)
    expect(out.slice(2).map(text).join()).toContain('answer-7')
    // roles alternate: no two user turns in a row
    expect(out.slice(1).map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
    // the summary model saw the oldest 5 turns and none of the kept ones
    const sent = sentToSummaryModel()
    expect(sent).toContain('question-0')
    expect(sent).toContain('answer-4')
    expect(sent).not.toContain('question-5')
    expect(estimateInputTokens(ctx.request)).toBeLessThan(before)
    expect(steps(ctx)).toEqual([expect.objectContaining({ id: 'llm-summary', outcome: 'applied', cached: false })])
    expect(check(ctx)).toMatchObject({ outcome: 'compacted' })
  })

  it('records the summary call as its own usage record and in the completion stat', async () => {
    const ctx = mk()
    await compactorApply.run(ctx)

    expect(trackUsage).toHaveBeenCalledTimes(1)
    const rec = vi.mocked(trackUsage).mock.calls[0]![0]
    expect(rec).toMatchObject({ callType: 'compaction', routerId: 'r', outcome: 'success', inputTokens: 1000, outputTokens: 200, traceId: 'trace-1', token: { id: 'tok' } })
    expect(rec).not.toHaveProperty('compactor') // no recursion: the summary call carries no compactor stat of its own

    const cost = calculateCost(1000, 200, SUMMARY_MODEL, new Date(), 0, 0)
    expect(cost).toBeGreaterThan(0)
    expect(ctx.compactor!.summary).toEqual({ modelId: 'sum', costUsd: cost, cached: false, inputTokens: 1000, outputTokens: 200 })
    expect(check(ctx)).toMatchObject({ summary: { modelId: 'sum', costUsd: cost, cached: false } })
  })

  it('does not recurse: the summary call never goes through the pipeline', async () => {
    const ctx = mk()
    await compactorApply.run(ctx)
    expect(entries(ctx, 'compactor:check')).toHaveLength(1)
    expect(chatCompletion).toHaveBeenCalledTimes(1)
    // its trace entries land on the router panels, not on the request panel
    const panels = (ctx.emit as ReturnType<typeof vi.fn>).mock.calls.map((c) => `${c[0].panel}:${c[0].message}`)
    expect(panels).toContain('router-request:model:request')
    expect(panels).toContain('router-response:model:success')
  })

  it('Responses lane: rewrites the chat view that is sent and leaves the raw input alone', async () => {
    const ctx = mk({ responses: true })
    const raw = JSON.stringify(ctx.original)
    await compactorApply.run(ctx)
    expect(text(msgs(ctx)[1]!)).toContain('[Summary of earlier conversation]')
    expect(JSON.stringify(ctx.original)).toBe(raw)
    expect(steps(ctx)[0]).toMatchObject({ id: 'llm-summary', outcome: 'applied' })
  })

  it('Anthropic agent turn: folds the oldest tool rounds into the opening prompt, pairs stay whole', async () => {
    const ctx = mk({ messages: anthropicAgent(10), window: 4000 })
    await compactorApply.run(ctx)

    const out = msgs(ctx)
    expect(out[0]!.role).toBe('user')
    expect(text(out[0]!)).toContain('do the job')
    expect(text(out[0]!)).toContain('[Summary of earlier conversation]\nSUMMARY-TEXT')
    expect(out).toHaveLength(1 + 6) // opening prompt + the 3 newest rounds
    // every tool_use still has its tool_result right after it
    out.forEach((m, i) => {
      const use = Array.isArray(m.content) ? (m.content as Array<{ type?: string; id?: string }>).find((b) => b.type === 'tool_use') : undefined
      if (!use) return
      expect(text(out[i + 1]!)).toContain(`"tool_use_id":"${use.id}"`)
    })
    // the summary model saw the tool calls and their results, labelled
    const sent = sentToSummaryModel()
    expect(sent).toContain('[tool call f({"i":0})]')
    expect(sent).toContain('[tool result result-0')
    expect(sent).not.toContain('result-9')
    expect(steps(ctx)[0]).toMatchObject({ outcome: 'applied' })
  })

  it('OpenAI tool_calls / tool messages are summarized as a unit', async () => {
    const messages: Message[] = [{ role: 'user', content: 'go' }]
    for (let i = 0; i < 8; i++) {
      messages.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'g', arguments: '{"n":1}' } }] })
      messages.push({ role: 'tool', tool_call_id: `c${i}`, content: `out-${i} ${big(2000)}` })
    }
    const ctx = mk({ messages, window: 3000 })
    await compactorApply.run(ctx)
    const out = msgs(ctx)
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant', 'tool'])
    expect(sentToSummaryModel()).toContain('[tool call g({"n":1})]')
    expect(out.filter((m) => m.role === 'tool').map((m) => m.tool_call_id)).toEqual(['c5', 'c6', 'c7'])
  })

  it('honours the step keep', async () => {
    const ctx = mk({ compactor: cfg({ policies: [{ id: 'llm-summary', enabled: true, keep: 1 }] }) })
    await compactorApply.run(ctx)
    expect(msgs(ctx)).toHaveLength(1 + 2)
    expect(text(msgs(ctx)[1]!)).toContain('question-7')
  })

  it('is a noop when there is nothing older than the kept turns', async () => {
    const ctx = mk({ messages: chat(3), window: 500 })
    await compactorApply.run(ctx)
    expect(chatCompletion).not.toHaveBeenCalled()
    expect(steps(ctx)[0]).toMatchObject({ id: 'llm-summary', outcome: 'noop' })
  })
})

describe('llm-summary session cache', () => {
  it('same conversation plus one new turn: cached, 0 cost, no new compaction record', async () => {
    const first = mk({ conversationId: 'conv-1' })
    await compactorApply.run(first)
    expect(chatCompletion).toHaveBeenCalledTimes(1)
    expect(trackUsage).toHaveBeenCalledTimes(1)

    const second = mk({ conversationId: 'conv-1', messages: chat(9), window: 4000 })
    await compactorApply.run(second)

    expect(chatCompletion).toHaveBeenCalledTimes(1)
    expect(trackUsage).toHaveBeenCalledTimes(1)
    expect(steps(second)[0]).toMatchObject({ id: 'llm-summary', outcome: 'applied', cached: true })
    expect(second.compactor!.summary).toEqual({ modelId: 'sum', costUsd: 0, cached: true, inputTokens: 0, outputTokens: 0 })
    expect(text(msgs(second)[1]!)).toContain('[Summary of earlier conversation]\nSUMMARY-TEXT')
    expect(text(msgs(second)[1]!)).toContain('question-5') // the first uncovered turn is kept verbatim
  })

  it('without a conversation id the key is router + token + first message', async () => {
    await compactorApply.run(mk())
    await compactorApply.run(mk({ messages: chat(9), window: 4000 }))
    expect(chatCompletion).toHaveBeenCalledTimes(1)
  })

  it('a different conversation id, or an edited prefix, does not hit', async () => {
    await compactorApply.run(mk({ conversationId: 'conv-1' }))
    await compactorApply.run(mk({ conversationId: 'conv-2' }))
    expect(chatCompletion).toHaveBeenCalledTimes(2)

    const edited = chat(8)
    edited[1] = { role: 'user', content: 'a different first question' }
    await compactorApply.run(mk({ conversationId: 'conv-1', messages: edited }))
    expect(chatCompletion).toHaveBeenCalledTimes(3)
  })

  it.each([['with a conversation id', 'conv-1'], ['keyed by the first message', undefined]])(
    'a switch of summary model is not served the summary of the old one (%s)',
    async (_name, conversationId) => {
      vi.mocked(listEffectiveModels).mockResolvedValue([SUMMARY_MODEL, { ...(SUMMARY_MODEL as object), id: 'sum-2', name: 'sum-2' } as never])
      await compactorApply.run(mk(conversationId ? { conversationId } : {}))
      chatCompletion.mockResolvedValue(reply('NEW-MODEL-SUMMARY'))
      const switched = mk({ ...(conversationId ? { conversationId } : {}), compactor: cfg({ summaryModelId: 'sum-2' }) })
      await compactorApply.run(switched)

      expect(chatCompletion).toHaveBeenCalledTimes(2)
      expect(chatCompletion.mock.calls[1]![0].model).toBe('sum-2')
      expect(steps(switched)[0]).toMatchObject({ outcome: 'applied', cached: false })
      expect(switched.compactor!.summary).toMatchObject({ modelId: 'sum-2', cached: false })
      expect(text(msgs(switched)[1]!)).toContain('NEW-MODEL-SUMMARY')
      expect(text(msgs(switched)[1]!)).not.toContain('SUMMARY-TEXT')
    },
  )

  it('rolling: when the cached summary is not enough, only the messages after it go to the model, on top of it', async () => {
    await compactorApply.run(mk({ conversationId: 'conv-1' })) // covers turns 0-4
    chatCompletion.mockResolvedValue(reply('SUMMARY-2'))
    const grown = mk({ conversationId: 'conv-1', messages: chat(13), window: 3000 }) // cached summary + 8 turns does not fit
    await compactorApply.run(grown)

    expect(chatCompletion).toHaveBeenCalledTimes(2)
    const sent = sentToSummaryModel(1)
    expect(sent).toContain('SUMMARY-TEXT') // the previous summary
    expect(sent).toContain('question-5') // first message after it
    expect(sent).not.toContain('question-0') // already covered
    expect(text(msgs(grown)[1]!)).toContain('SUMMARY-2')
    expect(steps(grown)[0]).toMatchObject({ outcome: 'applied', cached: false })
    expect(trackUsage).toHaveBeenCalledTimes(2)
  })

  it('a fallback attempt reuses the summary of the first one without paying again', async () => {
    const ctx = mk({ conversationId: 'conv-1' })
    await compactorApply.run(ctx)
    ctx.skipAttempt = undefined
    await compactorApply.run(ctx)
    expect(chatCompletion).toHaveBeenCalledTimes(1)
    expect(steps(ctx).at(-1)).toMatchObject({ outcome: 'applied', cached: true })
  })

  it('is bounded: oldest entry is evicted past 1000 conversations, and an entry expires after 6h', () => {
    vi.useFakeTimers()
    const entry = { start: 0, end: 1, hash: 'h', summary: 's' }
    for (let i = 0; i < 1001; i++) putSummary(`k${i}`, entry)
    expect(getSummary('k0')).toBeUndefined()
    expect(getSummary('k1')).toBeDefined()
    expect(getSummary('k1000')).toBeDefined()
    vi.advanceTimersByTime(6 * 60 * 60 * 1000 + 1)
    expect(getSummary('k1000')).toBeUndefined()
  })
})

describe('llm-summary fallback models (ROUT-1042)', () => {
  const withReserve = cfg({ summaryFallbackModelIds: ['sum-2'] })

  beforeEach(() => {
    vi.mocked(listEffectiveModels).mockResolvedValue([SUMMARY_MODEL, { ...(SUMMARY_MODEL as object), id: 'sum-2', name: 'sum-2' } as never])
  })

  it('main model times out: the summary comes from the first reserve, and the trace names it', async () => {
    vi.useFakeTimers()
    chatCompletion.mockImplementation(async (req: { model: string }) => {
      if (req.model === 'sum') return new Promise(() => {}) // hangs: the per-attempt timeout fires
      return reply('FALLBACK-SUMMARY')
    })
    const ctx = mk({ compactor: withReserve })
    const run = compactorApply.run(ctx)
    await vi.advanceTimersByTimeAsync(60_001)
    await run

    expect(chatCompletion).toHaveBeenCalledTimes(2)
    expect(chatCompletion.mock.calls[1]![0].model).toBe('sum-2')
    expect(text(msgs(ctx)[1]!)).toContain('FALLBACK-SUMMARY')
    expect(steps(ctx)[0]).toMatchObject({ id: 'llm-summary', outcome: 'applied', cached: false })
    expect(ctx.compactor!.summary).toMatchObject({ modelId: 'sum-2', cached: false })
    expect(entries(ctx, 'compactor:summary-fallback')[0]!.details).toMatchObject({ modelId: 'sum', reason: 'summary-timeout' })
  })

  it('an error moves on in order: the second reserve produces the summary', async () => {
    vi.mocked(listEffectiveModels).mockResolvedValue([SUMMARY_MODEL, { ...(SUMMARY_MODEL as object), id: 'sum-2', name: 'sum-2' }, { ...(SUMMARY_MODEL as object), id: 'sum-3', name: 'sum-3' }] as never)
    chatCompletion.mockImplementation(async (req: { model: string }) => {
      if (req.model === 'sum') throw new Error('boom')
      if (req.model === 'sum-2') throw new Error('also down')
      return reply('THIRD-MODEL')
    })
    const ctx = mk({ compactor: cfg({ summaryFallbackModelIds: ['sum-2', 'sum-3'] }) })
    await compactorApply.run(ctx)

    expect(chatCompletion).toHaveBeenCalledTimes(3)
    expect(chatCompletion.mock.calls[2]![0].model).toBe('sum-3')
    expect(ctx.compactor!.summary).toMatchObject({ modelId: 'sum-3', cached: false })
    expect(entries(ctx, 'compactor:summary-fallback').map((e) => e.details.modelId)).toEqual(['sum', 'sum-2'])
  })

  it('all reserves fail: step failed with every reason, request unchanged, next policy runs', async () => {
    chatCompletion.mockRejectedValue(new Error('upstream 500'))
    const ctx = mk({ compactor: cfg({ policies: [{ id: 'llm-summary', enabled: true }, { id: 'truncate-oldest', enabled: true }], summaryFallbackModelIds: ['sum-2'] }) })
    await compactorApply.run(ctx)

    expect(chatCompletion).toHaveBeenCalledTimes(2)
    expect(steps(ctx).map((s) => `${s.id}:${s.outcome}`)).toEqual(['llm-summary:failed', 'truncate-oldest:applied'])
    expect(steps(ctx)[0].reason).toContain('sum=upstream 500')
    expect(steps(ctx)[0].reason).toContain('sum-2=upstream 500')
    expect(ctx.compactor!.summary).toBeUndefined()
    expect(vi.mocked(trackUsage).mock.calls.map((c) => c[0].outcome)).toEqual(['error', 'error'])
  })

  it('an empty summary is a model failure: the next reserve is tried', async () => {
    chatCompletion.mockImplementation(async (req: { model: string }) => (req.model === 'sum' ? reply('   ') : reply('OK')))
    const ctx = mk({ compactor: withReserve })
    await compactorApply.run(ctx)
    expect(ctx.compactor!.summary).toMatchObject({ modelId: 'sum-2' })
    expect(entries(ctx, 'compactor:summary-fallback')[0]!.details).toMatchObject({ modelId: 'sum', reason: 'empty-summary' })
  })

  it('the cache is per model: a summary made by the reserve is reused without calling it again', async () => {
    chatCompletion.mockImplementation(async (req: { model: string }) => {
      if (req.model === 'sum') throw new Error('down')
      return reply('RESERVE-SUMMARY')
    })
    const first = mk({ conversationId: 'conv-1', compactor: withReserve })
    await compactorApply.run(first)
    expect(chatCompletion).toHaveBeenCalledTimes(2)

    const second = mk({ conversationId: 'conv-1', compactor: withReserve })
    await compactorApply.run(second)
    expect(chatCompletion).toHaveBeenCalledTimes(3) // only the main model was retried, the reserve hit the cache
    expect(second.compactor!.summary).toMatchObject({ modelId: 'sum-2', cached: true, costUsd: 0 })
    expect(text(msgs(second)[1]!)).toContain('RESERVE-SUMMARY')
  })

  it('the reserves share one overall budget: a third attempt never starts past it', async () => {
    vi.useFakeTimers()
    vi.mocked(listEffectiveModels).mockResolvedValue([SUMMARY_MODEL, { ...(SUMMARY_MODEL as object), id: 'sum-2', name: 'sum-2' }, { ...(SUMMARY_MODEL as object), id: 'sum-3', name: 'sum-3' }] as never)
    chatCompletion.mockReturnValue(new Promise(() => {})) // every model hangs
    const ctx = mk({ compactor: cfg({ summaryFallbackModelIds: ['sum-2', 'sum-3'] }) })
    const run = compactorApply.run(ctx)
    await vi.advanceTimersByTimeAsync(120_001)
    // The run resolving at all is the budget: a third attempt would start its own 60s timer past
    // the advanced window and hang the run forever.
    await run

    // The trace proves the order and the stop: two attempts timed out, the third never started.
    expect(steps(ctx)[0]).toMatchObject({ id: 'llm-summary', outcome: 'failed' })
    expect(steps(ctx)[0].reason).toContain('sum=summary-timeout')
    expect(steps(ctx)[0].reason).toContain('sum-2=summary-timeout')
    expect(steps(ctx)[0].reason).not.toContain('sum-3')
    expect(entries(ctx, 'compactor:summary-fallback').map((e) => e.details.modelId)).toEqual(['sum', 'sum-2'])

    // llmChat's pre-call chain does real config I/O that the fake clock stalls: let the chains it
    // left behind finish on the real event loop, then forget their adapter calls, so they do not
    // land in the next test's counts.
    vi.useRealTimers()
    await new Promise((r) => setTimeout(r, 50))
    chatCompletion.mockClear()
  })

  it('no reserves configured: the single model behaves exactly as before', async () => {
    chatCompletion.mockRejectedValue(new Error('upstream 500'))
    const ctx = mk({ compactor: cfg({ summaryFallbackModelIds: [] }) })
    await compactorApply.run(ctx)
    expect(chatCompletion).toHaveBeenCalledTimes(1)
    expect(steps(ctx)[0]).toMatchObject({ outcome: 'failed', reason: 'upstream 500' })
    expect(entries(ctx, 'compactor:summary-fallback')).toHaveLength(0) // no fallback attempt: nothing to trace
  })
})

describe('llm-summary, summary cut at the output cap (RLY-625)', () => {
  const cut = (content = 'HALF-A-SUMM') => ({ ...reply(content), choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'length' }] })

  it('asks for the answer plus the reasoning headroom', async () => {
    await compactorApply.run(mk())
    expect(chatCompletion.mock.calls[0]![0].max_tokens).toBe(3024)
  })

  it.each(['HALF-A-SUMM', ''])('a cut summary (%j) is not inserted nor cached: messages unchanged, step failed, cost counted', async (content) => {
    chatCompletion.mockResolvedValue(cut(content))
    const ctx = mk({ conversationId: 'conv-1' })
    const original = JSON.stringify(ctx.request.messages)
    await compactorApply.run(ctx)

    expect(JSON.stringify(ctx.request.messages)).toBe(original)
    expect(steps(ctx)[0]).toMatchObject({ id: 'llm-summary', outcome: 'failed', reason: 'truncated-summary' })
    expect(ctx.compactor!.summary).toMatchObject({ modelId: 'sum', cached: false, inputTokens: 1000, outputTokens: 200 })
    expect(ctx.compactor!.summary!.costUsd).toBeGreaterThan(0)

    chatCompletion.mockResolvedValue(reply('WHOLE'))
    const next = mk({ conversationId: 'conv-1' })
    await compactorApply.run(next)
    expect(chatCompletion).toHaveBeenCalledTimes(2)
    expect(text(msgs(next)[1]!)).toContain('WHOLE')
  })

  it('the reserve serves when the main model is cut', async () => {
    vi.mocked(listEffectiveModels).mockResolvedValue([SUMMARY_MODEL, { ...(SUMMARY_MODEL as object), id: 'sum-2', name: 'sum-2' } as never])
    chatCompletion.mockImplementation(async (req: { model: string }) => (req.model === 'sum' ? cut() : reply('FROM-RESERVE')))
    const ctx = mk({ compactor: cfg({ summaryFallbackModelIds: ['sum-2'] }) })
    await compactorApply.run(ctx)
    expect(text(msgs(ctx)[1]!)).toContain('FROM-RESERVE')
    expect(entries(ctx, 'compactor:summary-fallback')[0]!.details).toMatchObject({ modelId: 'sum', reason: 'truncated-summary' })
  })

  it('a small summary model window keeps room for the larger output cap', async () => {
    vi.mocked(listEffectiveModels).mockResolvedValue([{ ...(SUMMARY_MODEL as object), contextWindow: 8000 } as never])
    await compactorApply.run(mk({ messages: chat(30), window: 8000 }))
    const transcript = (chatCompletion.mock.calls[0]![0].messages as Message[])[1]!.content as string
    expect(transcript).toContain('[earlier part omitted]')
    expect(transcript.length).toBeLessThan((8000 - 3024) * 3 + 100)
  })
})

describe('llm-summary fails open', () => {
  const withFallback = cfg({ policies: [{ id: 'llm-summary', enabled: true }, { id: 'truncate-oldest', enabled: true }] })

  it('model error: step failed, the next policy runs, nothing throws', async () => {
    chatCompletion.mockRejectedValue(new Error('upstream 500'))
    const ctx = mk({ compactor: withFallback })
    await expect(compactorApply.run(ctx)).resolves.toBeUndefined()
    expect(steps(ctx).map((s) => `${s.id}:${s.outcome}`)).toEqual(['llm-summary:failed', 'truncate-oldest:applied'])
    expect(steps(ctx)[0].reason).toBe('upstream 500')
    expect(check(ctx)).toMatchObject({ outcome: 'compacted' })
    expect(ctx.skipAttempt).toBeUndefined()
    expect(ctx.compactor!.summary).toBeUndefined()
    expect(vi.mocked(trackUsage).mock.calls[0]![0]).toMatchObject({ callType: 'compaction', outcome: 'error' })
  })

  it('budget refusal of the summary model: step failed, error record, next policy runs', async () => {
    vi.mocked(isAllowedForRoutingModel).mockResolvedValueOnce(false)
    const ctx = mk({ compactor: withFallback })
    await compactorApply.run(ctx)
    expect(chatCompletion).not.toHaveBeenCalled()
    expect(steps(ctx).map((s) => `${s.id}:${s.outcome}`)).toEqual(['llm-summary:failed', 'truncate-oldest:applied'])
    expect(vi.mocked(trackUsage).mock.calls[0]![0]).toMatchObject({ callType: 'compaction', outcome: 'error', errorMessage: 'budget_exceeded' })
  })

  it('timeout: step failed after the bound, next policy runs', async () => {
    vi.useFakeTimers()
    chatCompletion.mockReturnValue(new Promise(() => {}))
    const ctx = mk({ compactor: withFallback })
    const run = compactorApply.run(ctx)
    await vi.advanceTimersByTimeAsync(60_001)
    await run
    expect(steps(ctx)[0]).toMatchObject({ id: 'llm-summary', outcome: 'failed', reason: 'summary-timeout' })
    expect(steps(ctx)[1]).toMatchObject({ id: 'truncate-oldest', outcome: 'applied' })
  })

  it('missing, unknown or empty summary: failed, request unchanged by that step', async () => {
    const noModel = mk({ compactor: cfg({ summaryModelId: undefined as never }) })
    await compactorApply.run(noModel)
    expect(steps(noModel)[0]).toMatchObject({ outcome: 'failed', reason: 'summary-model-not-configured' })

    const unknown = mk({ compactor: cfg({ summaryModelId: 'nope' }) })
    await compactorApply.run(unknown)
    expect(steps(unknown)[0]).toMatchObject({ outcome: 'failed', reason: 'summary-model-not-found:nope' })

    chatCompletion.mockResolvedValue(reply('   '))
    const empty = mk()
    const original = JSON.stringify(empty.request.messages)
    await compactorApply.run(empty)
    expect(steps(empty)[0]).toMatchObject({ outcome: 'failed', reason: 'empty-summary' })
    expect(JSON.stringify(empty.request.messages)).toBe(original)
  })
})
