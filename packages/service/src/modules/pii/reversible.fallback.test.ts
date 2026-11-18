import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { FallbackStrategyType } from '@routerly/shared'
import { ServiceContainer, EventBus, ProcessorRegistry, type Processor } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import type { PlaceholderMap } from './reversible.js'

// Reversible PII across retry and fallback (ROUT-565): the real pii module and the real
// openai candidate loop, with a fake upstream. Masking happens ONCE in request.preprocess,
// every attempt sends the same masked request, and restore runs once on the answer that wins.
vi.mock('../provider/list-effective.js', () => ({ listEffectiveModels: async () => [{ id: 'm1' }, { id: 'm2' }] }))
vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn(async () => {}) }))

const { piiModule } = await import('./index.js')
const { openaiAttempt } = await import('../reverse-proxy/lanes/openai.js')
const { runProxy, setProxyPipeline } = await import('../reverse-proxy/run.js')

const EMAIL = 'mario.rossi@example.com'
type Answer = 'fail' | { json: string } | { stream: string[] }

interface Attempt { model: string; request: string; map: PlaceholderMap | undefined }

async function setup(answers: Record<string, Answer[]>, opts: { stream?: boolean; strategy?: FallbackStrategyType } = {}) {
  const container = new ServiceContainer()
  const reg = new ProcessorRegistry<ProxyContext>()
  container.register(PROXY_PIPELINE, reg)
  await piiModule.register({ container, events: new EventBus() })
  const attempts: Attempt[] = []
  const upstream: Processor<ProxyContext> = {
    id: 'openai:upstream', phase: 'upstream.execute',
    run(ctx) {
      if (ctx.result || !ctx.attempt) return // runProxy walks upstream.execute again after the loop, like openai:upstream
      const id = ctx.attempt.model.id
      // What the provider would receive on THIS attempt, and which map the request carries.
      attempts.push({ model: id, request: JSON.stringify(ctx.request), map: ctx.piiMap })
      const a = answers[id]?.shift() ?? 'fail'
      if (a === 'fail') { ctx.attemptError = new Error('upstream down'); ctx.attemptResponse = { status: 503, body: {} }; return }
      if ('json' in a) { ctx.result = { kind: 'json', body: { choices: [{ index: 0, message: { role: 'assistant', content: a.json } }] } }; return }
      ctx.result = {
        kind: 'stream',
        body: (async function* () {
          for (const c of a.stream) yield { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: c }, finish_reason: null }] }
          yield { id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
        })(),
      } as NonNullable<ProxyContext['result']>
    },
  }
  reg.contribute(openaiAttempt)
  reg.contribute(upstream)
  setProxyPipeline(reg)
  const emit = vi.fn()
  const ctx = {
    protocol: 'openai', stream: !!opts.stream, traceId: 't', emit,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    router: { id: 'r', kind: 'router', pii: { policies: [{ target: 'both', mode: 'reversible', entities: ['EMAIL'] }] } },
    candidates: [{ model: 'm1', weight: 2 }, { model: 'm2', weight: 1 }],
    request: { model: 'r', messages: [{ role: 'user', content: `write to ${EMAIL}` }] },
    ...(opts.strategy ? { fallbackStrategy: opts.strategy } : {}),
  } as unknown as ProxyContext
  const run = async () => { const p = runProxy(reg, ctx); await vi.runAllTimersAsync(); await p }
  return { ctx, attempts, emit, run }
}

async function collect(body: unknown, stopAfter = Infinity): Promise<string> {
  let out = ''; let n = 0
  for await (const c of body as AsyncIterable<any>) {
    out += c.choices?.[0]?.delta?.content ?? ''
    if (++n >= stopAfter) break // the client goes away: for-await calls return() on the wrapper
  }
  return out
}

function expectMaskedEverywhere(attempts: Attempt[], emit: ReturnType<typeof vi.fn>) {
  const map = attempts[0]!.map
  expect(map).toBeDefined()
  for (const a of attempts) {
    expect(a.request).toContain('[EMAIL_1]')
    expect(a.request).not.toContain(EMAIL) // no attempt, first or later, ever carries the value
    expect(a.map).toBe(map) // same map for every attempt: no re-masking, no second numbering
  }
  expect(JSON.stringify(emit.mock.calls)).not.toContain(EMAIL)
}

describe('reversible PII: retry and fallback reuse the single per-request map', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('next-best fallback (json): both models get placeholders, the answer of the second is restored', async () => {
    const { ctx, attempts, emit, run } = await setup({ m1: ['fail'], m2: [{ json: 'sent to [EMAIL_1]' }] })
    await run()
    expect(attempts.map((a) => a.model)).toEqual(['m1', 'm2'])
    expectMaskedEverywhere(attempts, emit)
    expect((ctx.result!.body as any).choices[0].message.content).toBe(`sent to ${EMAIL}`)
    expect(attempts[0]!.map!.size).toBe(0) // json restore clears the map
  })

  it('retry-after-cooldown (json): the retry of the same model sends the same placeholders', async () => {
    const { ctx, attempts, emit, run } = await setup({ m1: ['fail', { json: 'ok [EMAIL_1]' }] }, { strategy: 'retry-after-cooldown' })
    await run()
    expect(attempts.map((a) => a.model)).toEqual(['m1', 'm1'])
    expectMaskedEverywhere(attempts, emit)
    expect((ctx.result!.body as any).choices[0].message.content).toBe(`ok ${EMAIL}`)
  })

  it('fallback (stream): a placeholder split across chunks of the second model is restored, map cleared at end', async () => {
    const { ctx, attempts, emit, run } = await setup({ m1: ['fail'], m2: [{ stream: ['to [EM', 'AIL_', '1] done'] }] }, { stream: true })
    await run()
    expect(attempts.map((a) => a.model)).toEqual(['m1', 'm2'])
    expectMaskedEverywhere(attempts, emit)
    const map = attempts[0]!.map!
    expect(map.size).toBe(1) // still needed while the stream is open
    expect(await collect(ctx.result!.body)).toBe(`to ${EMAIL} done`)
    expect(map.size).toBe(0)
  })

  it('client disconnect mid-stream: the map is cleared and nothing half-restored is emitted', async () => {
    const { ctx, attempts, run } = await setup({ m1: [{ stream: ['a [EMAIL_1] b', ' [EMA', 'IL_1] c'] }] }, { stream: true })
    await run()
    const map = attempts[0]!.map!
    expect(await collect(ctx.result!.body, 1)).toBe(`a ${EMAIL} b`)
    expect(map.size).toBe(0)
    expect(map.restore('[EMAIL_1]')).toBe('[EMAIL_1]') // a late chunk could not resolve the value any more
  })
})
