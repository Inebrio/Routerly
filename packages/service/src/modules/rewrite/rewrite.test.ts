import { EventEmitter } from 'node:events'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { REWRITE_VERSION, type RewriteConfig } from '@routerly/shared'

const checkGuardrailsMock = vi.fn()
vi.mock('../guardrails/guardrails.js', () => ({
  checkGuardrails: (...a: unknown[]) => checkGuardrailsMock(...a),
  buildRequestInjection: () => null,
  injectingRules: () => [],
}))
vi.mock('../provider/list-effective.js', () => ({ listEffectiveModels: async () => [{ id: 'local/rewriter' }] }))
vi.mock('../reverse-proxy/execute.js',() => ({ llmChat: vi.fn(), BudgetExceededError: class extends Error {} }))
vi.mock('../reverse-proxy/helpers.js', () => ({
  buildContentFilterBlock: vi.fn(), writeOpenAIStreamingBlock: vi.fn(), primaryText: vi.fn(), conversationText: vi.fn(),
  assembledResponseText: vi.fn(), wrapWithResponseGuardrail: vi.fn(),
}))

const { rewriteModule, backendFactory } = await import('./index.js')
const { RewriteBackendError, createLlmBackend } = await import('./backend.js')
const { llmChat } = await import('../reverse-proxy/execute.js')
const { textSkipReason, lostProtectedValues } = await import('./eligibility.js')

const TEXT = 'The server answered on 12/03/2026 and Maria Rossi said it will not restart. See https://example.com/a for details.'
const REWRITTEN = 'On 12/03/2026 the server replied, and Maria Rossi said it will not restart. Details are at https://example.com/a.'

const cfg = (o: Partial<RewriteConfig> = {}): RewriteConfig => ({ enabled: true, modelId: 'local/rewriter', ...o })
const calls = vi.fn()
let backendImpl: (text: string) => Promise<string> = async () => REWRITTEN
beforeEach(() => {
  calls.mockReset()
  checkGuardrailsMock.mockReset().mockResolvedValue({ triggered: null, evaluated: [] })
  backendImpl = async () => REWRITTEN
  backendFactory.make = () => ({
    id: 'llm', modelId: 'local/rewriter',
    estimateCostUsd: async (chars) => chars * 0.001,
    rewrite: async ({ text }) => {
      calls(text)
      const out = await backendImpl(text)
      return { text: out, model: 'local/rewriter', inputTokens: 10, outputTokens: 12, costUsd: 0.0002, durationMs: 5 }
    },
  })
})

const json = (content: unknown, extra: Record<string, unknown> = {}, finish = 'stop') => ({
  id: 'c1', object: 'chat.completion', model: 'm',
  choices: [{ index: 0, message: { role: 'assistant', content, ...extra }, finish_reason: finish }],
  usage: { prompt_tokens: 5, completion_tokens: 20 },
})

function ctxOf(result: unknown, rewrite: RewriteConfig | undefined, over: Partial<ProxyContext> = {}) {
  const traces: Array<{ message: string; details: Record<string, any> }> = []
  const ctx = {
    protocol: 'openai', log: { warn: vi.fn() }, routerId: 'r1', traceId: 't1',
    router: { id: 'r1', ...(rewrite ? { rewrite } : {}) }, request: { model: 'm', messages: [] },
    stream: false, passthrough: false, result, emit: (e: any) => traces.push(e), ...over,
  } as unknown as ProxyContext
  return { ctx, traces }
}

async function run(ctx: ProxyContext) {
  const container = new ServiceContainer()
  container.register(PROXY_PIPELINE, new ProcessorRegistry<ProxyContext>())
  await rewriteModule.register({ container, events: new EventBus() })
  const p = container.resolve(PROXY_PIPELINE).orderedFor('response.postprocess').find((x) => x.id === 'response.rewrite')!
  await p.run(ctx)
}

async function* chunks(parts: string[], opts: { tool?: boolean; delayMs?: number } = {}) {
  yield { id: 's', model: 'm', created: 1, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }
  for (const p of parts) {
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs))
    yield { id: 's', model: 'm', created: 1, choices: [{ index: 0, delta: opts.tool ? { tool_calls: [{ index: 0, function: { arguments: p } }] } : { content: p }, finish_reason: null }] }
  }
  yield { id: 's', model: 'm', created: 1, choices: [{ index: 0, delta: {}, finish_reason: opts.tool ? 'tool_calls' : 'stop' }] }
  yield { id: 's', model: 'm', created: 1, choices: [], usage: { prompt_tokens: 5, completion_tokens: 20 } }
}
const drain = async (it: AsyncIterable<any>) => { const out: any[] = []; for await (const c of it) out.push(c); return out }
const textOf = (cs: any[]) => cs.map((c) => c.choices?.[0]?.delta?.content ?? '').join('')

describe('eligibility and protected values', () => {
  it.each([
    ['', 'empty'], ['{"a":1}', 'structured-output'], ['Use `npm ci` first', 'code'], ['```js\nx\n```', 'code'],
    ['> a quoted line', 'quotes'], ['He said "this is a very long literal quotation that must stay exactly as written" today', 'quotes'],
  ])('%j is skipped as %s', (text, reason) => expect(textSkipReason(text)).toBe(reason))
  it('plain prose is eligible; json response_format is not', () => {
    expect(textSkipReason(TEXT)).toBeUndefined()
    expect(textSkipReason(TEXT, { response_format: { type: 'json_object' } } as never)).toBe('structured-output')
  })
  it('detects lost numbers, urls, placeholders, names and negations', () => {
    expect(lostProtectedValues(TEXT, REWRITTEN)).toEqual([])
    expect(lostProtectedValues(TEXT, REWRITTEN.replace('12/03/2026', '13/03/2026'))).toContain('numbers')
    expect(lostProtectedValues(TEXT, REWRITTEN.replace('https://example.com/a', 'the site'))).toContain('urls')
    expect(lostProtectedValues(TEXT, REWRITTEN.replace('Maria Rossi', 'someone'))).toContain('names')
    expect(lostProtectedValues(TEXT, REWRITTEN.replace('not restart', 'restart'))).toContain('negations')
    expect(lostProtectedValues('Mail [EMAIL_1] now', 'Send a mail now')).toContain('placeholders')
    expect(lostProtectedValues('Non è vero, mai', 'È vero')).toContain('negations')
    expect(lostProtectedValues(TEXT, `# Update\n\n${REWRITTEN}`)).toEqual(['formatting'])
    expect(lostProtectedValues('Yesterday Maria Lopez said no.', 'Maria Lopez said no yesterday.')).toEqual([])
    expect(lostProtectedValues(TEXT, REWRITTEN.replace('12/03/2026', '**12/03/2026**'))).toEqual(['formatting'])
    expect(lostProtectedValues(`# A\n- ${TEXT}`, `# B\n- ${REWRITTEN}`)).toEqual([])
  })
  it('every model gets the reasoning headroom; OpenAI reasoning models get no temperature', async () => {
    const { rewriteSampling } = await import('./backend.js')
    expect(rewriteSampling({ id: 'openai/gpt-5-nano', upstreamModelId: 'gpt-5-nano' }, 400)).toEqual({ max_tokens: 2456, reasoning_effort: 'minimal' })
    expect(rewriteSampling({ id: 'openai/o4-mini' }, 400)).toEqual({ max_tokens: 2456, reasoning_effort: 'low' })
    for (const id of ['anthropic/claude-haiku-4-5', 'gemini/gemini-3.5-flash', 'deepseek/deepseek-reasoner', 'qwen/qwen3.5']) {
      expect(rewriteSampling({ id }, 400)).toEqual({ max_tokens: 2456, temperature: 0.7 })
    }
  })
})

describe('llm backend, answer cut at the output cap (RLY-625)', () => {
  it.each([['length', true], ['stop', false]])('finish_reason %s gives truncated=%s', async (finish, truncated) => {
    vi.mocked(llmChat).mockResolvedValue(json(REWRITTEN, {}, finish as string) as never)
    const out = await createLlmBackend('local/rewriter', {} as never).rewrite({ text: TEXT, intensity: 'light', timeoutMs: 1000 })
    expect(out.truncated).toBe(truncated)
  })
})

describe('rewrite processor, off', () => {
  it.each([undefined, { enabled: false, modelId: 'x' }])('does nothing when %j', async (c) => {
    const body = json(TEXT)
    const before = structuredClone(body)
    const { ctx, traces } = ctxOf({ kind: 'json', body }, c as RewriteConfig | undefined)
    await run(ctx)
    expect(ctx.result!.body).toEqual(before)
    expect(calls).not.toHaveBeenCalled()
    expect(traces).toEqual([])
  })
  it('leaves a stream untouched (same iterator)', async () => {
    const it = chunks(['a'])
    const { ctx } = ctxOf({ kind: 'stream', body: it }, undefined)
    await run(ctx)
    expect(ctx.result!.body).toBe(it)
  })
})

describe('rewrite processor, non streaming', () => {
  it('replaces the text, keeps the envelope, records version, model, usage and verification', async () => {
    const body = json(TEXT)
    const { ctx, traces } = ctxOf({ kind: 'json', body }, cfg())
    await run(ctx)
    const out = ctx.result!.body as any
    expect(out.choices[0].message.content).toBe(REWRITTEN)
    expect(out.usage).toEqual({ prompt_tokens: 5, completion_tokens: 20 })
    expect(out.id).toBe('c1')
    expect(calls).toHaveBeenCalledTimes(1)
    expect(traces).toHaveLength(1)
    expect(traces[0]!.message).toBe('rewrite:applied')
    expect(traces[0]!.details).toMatchObject({ version: REWRITE_VERSION, backend: 'llm', modelId: 'local/rewriter', verification: 'unavailable', inputTokens: 10, outputTokens: 12, costUsd: 0.0002 })
  })

  it('rewrites once even if the processor runs twice on the same request', async () => {
    const { ctx } = ctxOf({ kind: 'json', body: json(TEXT) }, cfg())
    await run(ctx); await run(ctx)
    expect(calls).toHaveBeenCalledTimes(1)
  })

  const refusal = json(null, { refusal: 'I cannot help' })
  it.each([
    ['upstream-error', { kind: 'json', body: { error: { message: 'x' } } }, undefined],
    ['upstream-error', { kind: 'json', body: { choices: [] } }, undefined],
    ['passthrough', { kind: 'passthrough' }, undefined],
    ['blocked', { kind: 'block', status: 400, body: { error: 'x' } }, undefined],
    ['tool-call', { kind: 'json', body: json(null, { tool_calls: [{ id: '1', type: 'function', function: { name: 'f', arguments: '{}' } }] }, 'tool_calls') }, undefined],
    ['refusal', { kind: 'json', body: refusal }, undefined],
    ['refusal', { kind: 'json', body: json(TEXT, {}, 'content_filter') }, undefined],
    ['multimodal', { kind: 'json', body: json([{ type: 'text', text: TEXT }]) }, undefined],
    ['multiple-choices', { kind: 'json', body: { ...json(TEXT), choices: [json(TEXT).choices[0], json(TEXT).choices[0]] } }, undefined],
    ['structured-output', { kind: 'json', body: json(TEXT) }, { response_format: { type: 'json_schema' } }],
    ['structured-output', { kind: 'json', body: json('{"a": 1}') }, undefined],
    ['code', { kind: 'json', body: json('Run `ls` now') }, undefined],
    ['quotes', { kind: 'json', body: json('> quoted text here') }, undefined],
    ['empty', { kind: 'json', body: json('') }, undefined],
  ])('excluded case %s keeps the response and says why', async (reason, result, request) => {
    const before = structuredClone(result)
    const { ctx, traces } = ctxOf(result, cfg(), request ? { request: { model: 'm', messages: [], ...request } as never } : {})
    await run(ctx)
    expect(ctx.result).toEqual(before)
    expect(calls).not.toHaveBeenCalled()
    expect(traces).toHaveLength(1)
    expect(traces[0]).toMatchObject({ message: 'rewrite:skipped', details: { reason, verification: 'unavailable' } })
  })

  it('skips a text over maxInputChars and a call over maxExtraCostUsd', async () => {
    let r = ctxOf({ kind: 'json', body: json(TEXT) }, cfg({ maxInputChars: 100 }))
    await run(r.ctx)
    expect(r.traces[0]!.details.reason).toBe('input-too-long')
    r = ctxOf({ kind: 'json', body: json(TEXT) }, cfg({ maxExtraCostUsd: 0.01 }))
    await run(r.ctx)
    expect(r.traces[0]!.details.reason).toBe('cost-cap')
    expect(calls).not.toHaveBeenCalled()
  })

  const fallbacks: Array<[string, () => Promise<string>, Partial<RewriteConfig>?]> = [
    ['timeout', async () => { throw new RewriteBackendError('timeout') }],
    ['backend-error', async () => { throw new Error('boom') }],
    ['backend-error', async () => { throw new RewriteBackendError('backend-error', 'aborted') }],
    ['empty-result', async () => '   '],
    ['output-too-long', async () => REWRITTEN, { maxOutputChars: 100 }],
    ['invalid-result', async () => '{"a":1}'],
    ['protected-values-lost', async () => REWRITTEN.replace('12/03/2026', 'yesterday')],
  ]
  it.each(fallbacks)('falls back to the original on %s', async (reason, impl, extra) => {
    backendImpl = impl
    const { ctx, traces } = ctxOf({ kind: 'json', body: json(TEXT) }, cfg(extra))
    await run(ctx)
    expect((ctx.result!.body as any).choices[0].message.content).toBe(TEXT)
    expect(traces.at(-1)).toMatchObject({ message: 'rewrite:fallback', details: { reason } })
  })

  const cutBackend = (cut: string[]) => {
    const make = backendFactory.make
    backendFactory.make = (c, x) => {
      const b = make(c, x)!
      return { ...b, rewrite: async (i) => ({ ...(await b.rewrite(i)), model: c.modelId!, truncated: cut.includes(c.modelId!) }) }
    }
  }

  it('a rewrite cut at the output cap is not delivered, with its tokens and cost in the trace (RLY-625)', async () => {
    cutBackend(['local/rewriter'])
    for (const impl of [async () => REWRITTEN, async () => '']) {
      backendImpl = impl
      const body = json(TEXT)
      const before = structuredClone(body)
      const { ctx, traces } = ctxOf({ kind: 'json', body }, cfg())
      await run(ctx)
      expect(ctx.result!.body).toEqual(before)
      expect(traces).toHaveLength(1)
      expect(traces[0]).toMatchObject({ message: 'rewrite:fallback', details: { reason: 'truncated-result', inputTokens: 10, outputTokens: 12, costUsd: 0.0002 } })
    }
  })

  it('a cut rewrite moves on to the reserve model (RLY-625)', async () => {
    cutBackend(['local/rewriter'])
    const { ctx, traces } = ctxOf({ kind: 'json', body: json(TEXT) }, cfg({ fallbackModelIds: ['local/reserve'] }))
    await run(ctx)
    expect((ctx.result!.body as any).choices[0].message.content).toBe(REWRITTEN)
    expect(traces.map((t) => [t.message, t.details.modelId])).toEqual([['rewrite:fallback', 'local/rewriter'], ['rewrite:applied', 'local/reserve']])
  })

  it('a streamed answer keeps its original chunks when the rewrite is cut (RLY-625)', async () => {
    cutBackend(['local/rewriter'])
    const parts = ['The server answered on 12/03/2026 and ', 'Maria Rossi said it will not restart.']
    const { ctx, traces } = ctxOf({ kind: 'stream', body: chunks(parts) }, cfg(), { stream: true })
    await run(ctx)
    expect(await drain(ctx.result!.body as AsyncIterable<any>)).toEqual(await drain(chunks(parts)))
    expect(traces.at(-1)).toMatchObject({ message: 'rewrite:fallback', details: { reason: 'truncated-result' } })
  })

  it('falls back when no backend can be built or the response guardrail blocks the new text', async () => {
    let r = ctxOf({ kind: 'json', body: json(TEXT) }, cfg())
    const make = backendFactory.make
    backendFactory.make = () => undefined
    await run(r.ctx)
    expect(r.traces[0]!.details.reason).toBe('backend-unavailable')
    backendFactory.make = make
    checkGuardrailsMock.mockResolvedValue({ triggered: 'rule', block: true, evaluated: [] })
    r = ctxOf({ kind: 'json', body: json(TEXT) }, cfg(), { router: { id: 'r1', rewrite: cfg(), guardrails: { rules: [{}] } } as never })
    await run(r.ctx)
    expect((r.ctx.result!.body as any).choices[0].message.content).toBe(TEXT)
    expect(r.traces.at(-1)!.details.reason).toBe('blocked-by-guardrail')
    expect(checkGuardrailsMock).toHaveBeenCalledWith('response', [{ role: 'assistant', text: REWRITTEN, fresh: true }],expect.anything(), expect.anything(), expect.anything())
  })
})

describe('rewrite processor, fallback models (ROUT-867)', () => {
  const TEXT = 'The server replied on 12/03/2026, and Maria Rossi said it will not restart. Details are at https://example.com/a.'
  const tried: string[] = []
  const make = (fail: Record<string, 'throw' | 'empty'>) => {
    tried.length = 0
    backendFactory.make = (c) => ({
      id: 'llm', modelId: c.modelId!, estimateCostUsd: async () => 0,
      rewrite: async () => {
        tried.push(c.modelId!)
        if (fail[c.modelId!] === 'throw') throw new RewriteBackendError('timeout')
        return { text: fail[c.modelId!] === 'empty' ? '' : REWRITTEN, model: c.modelId!, inputTokens: 1, outputTokens: 1, costUsd: 0, durationMs: 1 }
      },
    })
  }

  it('tries the reserves in order when the model fails, and stops at the first that answers', async () => {
    make({ a: 'throw', b: 'empty' })
    const { ctx, traces } = ctxOf({ kind: 'json', body: json(TEXT) }, cfg({ modelId: 'a', fallbackModelIds: ['b', 'c', 'd'] }))
    await run(ctx)
    expect(tried).toEqual(['a', 'b', 'c'])
    expect((ctx.result!.body as any).choices[0].message.content).toBe(REWRITTEN)
    expect(traces.at(-1)).toMatchObject({ message: 'rewrite:applied', details: { modelId: 'c' } })
  })

  it('delivers the original when every model fails, and does not try another on a bad result', async () => {
    make({ a: 'throw', b: 'throw' })
    let r = ctxOf({ kind: 'json', body: json(TEXT) }, cfg({ modelId: 'a', fallbackModelIds: ['b'] }))
    await run(r.ctx)
    expect(tried).toEqual(['a', 'b'])
    expect((r.ctx.result!.body as any).choices[0].message.content).toBe(TEXT)
    expect(r.traces.at(-1)).toMatchObject({ message: 'rewrite:fallback', details: { reason: 'timeout', modelId: 'b' } })
    make({})
    const orig = backendFactory.make
    backendFactory.make = (c, x) => { const b = orig(c, x)!; return { ...b, rewrite: async (i) => ({ ...(await b.rewrite(i)), text: 'Different text without the protected values.' }) } }
    r = ctxOf({ kind: 'json', body: json(TEXT) }, cfg({ modelId: 'a', fallbackModelIds: ['b'] }))
    await run(r.ctx)
    expect(tried).toEqual(['a'])
    expect(r.traces.at(-1)!.details.reason).toBe('protected-values-lost')
  })
})

describe('rewrite processor, streaming', () => {
  const PARTS = ['The server answered on 12/03/2026 and ', 'Maria Rossi said it will not restart. ', 'See https://example.com/a for details.']

  it('delivers the rewritten text with complete events and no original text', async () => {
    const { ctx, traces } = ctxOf({ kind: 'stream', body: chunks(PARTS) }, cfg(), { stream: true })
    await run(ctx)
    const out = await drain(ctx.result!.body as AsyncIterable<any>)
    expect(textOf(out)).toBe(REWRITTEN)
    expect(out.some((c) => JSON.stringify(c).includes('answered'))).toBe(false)
    expect(out[0].choices[0].delta.role).toBe('assistant')
    expect(out.find((c) => c.choices?.[0]?.finish_reason === 'stop')).toBeTruthy()
    expect(out.at(-1).usage).toEqual({ prompt_tokens: 5, completion_tokens: 20 })
    expect(traces.map((t) => t.message)).toEqual(['rewrite:applied'])
  })

  it('releases nothing before the rewrite is decided', async () => {
    let release!: (s: string) => void
    backendImpl = () => new Promise((r) => { release = r })
    const { ctx } = ctxOf({ kind: 'stream', body: chunks(PARTS) }, cfg(), { stream: true })
    await run(ctx)
    const it = (ctx.result!.body as AsyncIterable<any>)[Symbol.asyncIterator]()
    let got = false
    const first = it.next().then((r) => { got = true; return r })
    await new Promise((r) => setTimeout(r, 30))
    expect(got).toBe(false)
    release(REWRITTEN)
    expect((await first).value.choices[0].delta.role).toBe('assistant')
    await it.return?.()
  })

  it('falls back to the original chunks on a backend failure', async () => {
    backendImpl = async () => { throw new RewriteBackendError('timeout') }
    const { ctx, traces } = ctxOf({ kind: 'stream', body: chunks(PARTS) }, cfg(), { stream: true })
    await run(ctx)
    expect(textOf(await drain(ctx.result!.body as AsyncIterable<any>))).toBe(PARTS.join(''))
    expect(traces.at(-1)).toMatchObject({ message: 'rewrite:fallback', details: { reason: 'timeout' } })
  })

  it('tool calls pass through unchanged with the reason', async () => {
    const { ctx, traces } = ctxOf({ kind: 'stream', body: chunks(['{"a"', ':1}'], { tool: true }) }, cfg(), { stream: true })
    await run(ctx)
    const out = await drain(ctx.result!.body as AsyncIterable<any>)
    expect(out).toEqual(await drain(chunks(['{"a"', ':1}'], { tool: true })))
    expect(calls).not.toHaveBeenCalled()
    expect(traces[0]!.details.reason).toBe('tool-call')
  })

  it('over the buffer limit the original is released and the rest passes through', async () => {
    const { ctx, traces } = ctxOf({ kind: 'stream', body: chunks(PARTS) }, cfg({ streamBufferMaxChars: 100 }), { stream: true })
    ;(ctx.router.rewrite as RewriteConfig).streamBufferMaxChars = 40
    await run(ctx)
    const out = await drain(ctx.result!.body as AsyncIterable<any>)
    expect(textOf(out)).toBe(PARTS.join(''))
    expect(out.at(-1).usage).toBeTruthy()
    expect(calls).not.toHaveBeenCalled()
    expect(traces[0]!.details.reason).toBe('stream-limit')
  })

  it('over the time limit the original is released and the rest passes through', async () => {
    const { ctx, traces } = ctxOf({ kind: 'stream', body: chunks(PARTS, { delayMs: 60 }) }, cfg({ streamBufferTimeoutMs: 1000 }), { stream: true })
    ;(ctx.router.rewrite as RewriteConfig).streamBufferTimeoutMs = 80
    await run(ctx)
    const out = await drain(ctx.result!.body as AsyncIterable<any>)
    expect(textOf(out)).toBe(PARTS.join(''))
    expect(calls).not.toHaveBeenCalled()
    expect(traces[0]!.details.reason).toBe('stream-timeout')
  })

  it('an upstream stream error reaches the client unchanged', async () => {
    async function* bad() { yield { choices: [{ delta: { content: 'a' } }] }; throw new Error('upstream down') }
    const { ctx } = ctxOf({ kind: 'stream', body: bad() }, cfg(), { stream: true })
    await run(ctx)
    await expect(drain(ctx.result!.body as AsyncIterable<any>)).rejects.toThrow('upstream down')
    expect(calls).not.toHaveBeenCalled()
  })

  it('cancelling while the rewrite runs aborts it', async () => {
    let signal: AbortSignal | undefined
    backendFactory.make = () => ({
      id: 'llm', modelId: 'x', estimateCostUsd: async () => 0,
      rewrite: ({ signal: s }) => { signal = s; return new Promise(() => {}) },
    })
    const raw = new EventEmitter()
    const { ctx } = ctxOf({ kind: 'stream', body: chunks(PARTS) }, cfg(), { stream: true, reply: { raw } as never })
    await run(ctx)
    const it = (ctx.result!.body as AsyncIterable<any>)[Symbol.asyncIterator]()
    void it.next()
    await new Promise((r) => setTimeout(r, 20))
    expect(signal?.aborted).toBe(false)
    raw.emit('close')
    await new Promise((r) => setTimeout(r, 20))
    expect(signal?.aborted).toBe(true)
  })
})

describe('ordering', () => {
  it('runs after pii.output and guardrail.response, before pii.restore', async () => {
    const { piiModule } = await import('../pii/index.js')
    const { guardrailsModule } = await import('../guardrails/index.js')
    const container = new ServiceContainer()
    container.register(PROXY_PIPELINE, new ProcessorRegistry<ProxyContext>())
    const events = new EventBus()
    for (const m of [rewriteModule, piiModule, guardrailsModule]) await m.register({ container, events })
    const ids = container.resolve(PROXY_PIPELINE).orderedFor('response.postprocess').map((p) => p.id)
    expect(ids).toEqual(['pii.output', 'guardrail.response', 'response.rewrite', 'pii.restore'])
  })
  it('rewrites the final answer an earlier postprocessor (escalation) selected, once', async () => {
    // ROUT-248 is not implemented yet: a stand-in escalation processor replaces the answer at a lower weight.
    const container = new ServiceContainer()
    const registry = new ProcessorRegistry<ProxyContext>()
    container.register(PROXY_PIPELINE, registry)
    await rewriteModule.register({ container, events: new EventBus() })
    const ESCALATED = 'The stronger model answered on 12/03/2026: it will not restart.'
    registry.contribute({ id: 'escalation.fake', phase: 'response.postprocess', weight: 0, run: async (c) => { c.result = { kind: 'json', body: json(ESCALATED) } as never } })
    const { ctx, traces } = ctxOf({ kind: 'json', body: json(TEXT) }, cfg())
    for (const p of registry.orderedFor('response.postprocess')) await p.run(ctx)
    expect(calls.mock.calls).toEqual([[ESCALATED]])
    expect(traces.filter((t) => t.message === 'rewrite:applied')).toHaveLength(1)
  })
})

describe('rewrite processor, accessory request under the router\'s rule (ROUT-1221)', () => {
  it('leaves the answer as the client expects it: no call, no trace', async () => {
    const body = json(TEXT)
    const before = structuredClone(body)
    const router = { id: 'r1', rewrite: cfg(), auxiliaryRequests: { enabled: true, serveWith: 'client-model' } }
    const { ctx, traces } = ctxOf({ kind: 'json', body }, cfg(), { auxiliary: 'classifier', router } as never)
    await run(ctx)
    expect(ctx.result!.body).toEqual(before)
    expect(calls).not.toHaveBeenCalled()
    expect(traces).toEqual([])
  })
})
