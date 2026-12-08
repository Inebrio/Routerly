import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ProxyContext } from '../context.js'

// A moderation refusal returned as a non-2xx error: setting off stops with the original error,
// setting on moves to another provider (ROUT-630).
const runPhase = vi.fn()
const logAudit = vi.fn(async () => {})
vi.mock('../run.js', () => ({ getProxyPipeline: () => ({ runPhase }) }))
vi.mock('../../audit/logger.js', () => ({ logAudit }))
vi.mock('../../notifications/emitter.js', () => ({ emitEvent: vi.fn(async () => {}) }))
vi.mock('../../provider/list-effective.js', () => ({
  listEffectiveModels: async () => [
    { id: 'a1', provider: 'azure' }, { id: 'a2', provider: 'azure' },
    { id: 'b1', provider: 'openai' }, { id: 'c1', provider: 'mistral' }, { id: 'd1', provider: 'google' },
  ],
}))

const { openaiAttempt } = await import('./openai.js')
const { anthropicAttempt } = await import('./anthropic.js')
const { forgetUpstreamError } = await import('../last-upstream-error.js')
const { resetModerationMemory, MAX_MODERATION_SUBSTITUTES } = await import('../moderation-fallback.js')

const REFUSAL = { status: 400, body: { error: { code: 'content_filter', message: 'filtered by policy' } } }

function ctxFor(protocol: 'openai' | 'anthropic', moderationFallback: boolean | undefined, models: string[], answering: string[], calls: string[]): ProxyContext {
  const ctx = {
    protocol,
    router: { id: 'r-m', kind: 'router', ...(moderationFallback !== undefined ? { moderationFallback } : {}) },
    candidates: models.map((model) => ({ model, weight: 1 })),
    request: { model: 'r-m' },
    log: { info: vi.fn(), warn: vi.fn() },
    emit: vi.fn(),
  } as unknown as ProxyContext
  runPhase.mockImplementation(async (phase: string) => {
    if (phase !== 'upstream.execute') return
    const id = ctx.attempt!.model.id
    calls.push(id)
    if (answering.includes(id)) ctx.result = { kind: 'json', status: 200, body: { id: 'ok' } } as never
    else { ctx.attemptError = new Error('refused'); ctx.attemptResponse = REFUSAL }
  })
  return ctx
}

beforeEach(() => { resetModerationMemory(); logAudit.mockClear(); forgetUpstreamError('r-m') })

describe.each([['openai', openaiAttempt], ['anthropic', anthropicAttempt]] as const)('%s lane moderation fallback', (protocol, lane) => {
  it('setting off: stops at the first refusal and returns the original error', async () => {
    const calls: string[] = []
    const ctx = ctxFor(protocol, undefined, ['a1', 'b1'], ['b1'], calls)
    await lane.run(ctx)
    expect(calls).toEqual(['a1'])
    expect(ctx.result).toMatchObject({ kind: 'block', status: 400 })
    expect(ctx.refusalFinal).toBe(true) // an orchestrator does not try its next candidate either (ROUT-947)
    expect(logAudit).not.toHaveBeenCalled()
  })

  it('real OpenAI/Azure SDK error shape (inner error object) is recognised: off returns the original 400, on switches (ROUT-630)', async () => {
    const { upstreamResponseFromError } = await import('../execute.js')
    const inner = { message: 'The response was filtered', type: 'content_filter', code: 'content_filter' }
    const sdkErr = Object.assign(new Error('400 The response was filtered'), { status: 400, headers: {}, error: inner })
    for (const on of [false, true]) {
      resetModerationMemory(); logAudit.mockClear()
      const calls: string[] = []
      const ctx = ctxFor(protocol, on, ['a1', 'b1'], ['b1'], calls)
      runPhase.mockImplementation(async (phase: string) => {
        if (phase !== 'upstream.execute') return
        const id = ctx.attempt!.model.id
        calls.push(id)
        if (id === 'b1') ctx.result = { kind: 'json', status: 200, body: { id: 'ok' } } as never
        else { ctx.attemptError = sdkErr; ctx.attemptResponse = upstreamResponseFromError(sdkErr)! }
      })
      await lane.run(ctx)
      if (on) {
        expect(calls).toEqual(['a1', 'b1'])
        expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'proxy:moderation_fallback', details: expect.objectContaining({ from: 'a1', to: 'b1' }) }))
      } else {
        expect(calls).toEqual(['a1'])
        expect(ctx.result).toMatchObject({ kind: 'block', status: 400 })
        if (protocol === 'openai') expect((ctx.result as { body: unknown }).body).toEqual({ error: inner })
      }
    }
  })

  it('setting on: skips same-provider models and answers from another provider', async () => {
    const calls: string[] = []
    const ctx = ctxFor(protocol, true, ['a1', 'a2', 'b1'], ['b1'], calls)
    await lane.run(ctx)
    expect(calls).toEqual(['a1', 'b1'])
    expect(ctx.result).toMatchObject({ kind: 'json', status: 200 })
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'proxy:moderation_fallback', result: 'success', details: expect.objectContaining({ from: 'a1', to: 'b1' }) }))
    expect(ctx.refusalFinal).toBeUndefined()
  })

  it('setting on: at most two substitutes, then the FIRST refusal is returned', async () => {
    const calls: string[] = []
    const ctx = ctxFor(protocol, true, ['a1', 'b1', 'c1', 'd1'], [], calls)
    await lane.run(ctx)
    expect(calls).toEqual(['a1', 'b1', 'c1'])
    expect(calls.length).toBe(1 + MAX_MODERATION_SUBSTITUTES)
    expect(ctx.result).toMatchObject({ kind: 'block', status: 400 })
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ result: 'error', details: expect.objectContaining({ from: 'a1', to: null }) }))
  })

  it('setting on: a model that refused recently is not used as a substitute', async () => {
    await lane.run(ctxFor(protocol, true, ['a1', 'b1'], [], []))
    const calls: string[] = []
    const ctx = ctxFor(protocol, true, ['c1', 'b1', 'd1'], ['d1'], calls)
    await lane.run(ctx)
    expect(calls).toEqual(['c1', 'd1'])
  })

  it('a non-moderation error is never treated as a refusal', async () => {
    const calls: string[] = []
    const ctx = ctxFor(protocol, undefined, ['a1', 'b1'], ['b1'], calls)
    runPhase.mockImplementation(async (phase: string) => {
      if (phase !== 'upstream.execute') return
      calls.push(ctx.attempt!.model.id)
      if (ctx.attempt!.model.id === 'b1') ctx.result = { kind: 'json', status: 200, body: {} } as never
      else { ctx.attemptError = new Error('x'); ctx.attemptResponse = { status: 429, body: { error: { message: 'slow down' } } } }
    })
    await lane.run(ctx)
    expect(calls).toEqual(['a1', 'b1'])
  })
})

// Refusal marker inside a normal answer (200 / stream), ROUT-630.
describe.each([['openai', openaiAttempt], ['anthropic', anthropicAttempt]] as const)('%s lane refusal marker', (protocol, lane) => {
  const refusedJson = protocol === 'openai'
    ? { choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }
    : { stop_reason: 'refusal', content: [] }
  async function* chunks(...cs: unknown[]) { for (const c of cs) yield c }
  const collect = async (r: AsyncIterable<unknown>) => { const o: unknown[] = []; for await (const c of r) o.push(c); return o }

  function ctxWith(setting: boolean | undefined, models: string[], make: (id: string) => unknown, calls: string[]) {
    const ctx = {
      protocol, router: { id: 'r-m', kind: 'router', ...(setting !== undefined ? { moderationFallback: setting } : {}) },
      candidates: models.map((model) => ({ model, weight: 1 })), request: { model: 'r-m' },
      log: { info: vi.fn(), warn: vi.fn() }, emit: vi.fn(),
    } as unknown as ProxyContext
    runPhase.mockImplementation(async (phase: string) => {
      if (phase !== 'upstream.execute') return
      const id = ctx.attempt!.model.id
      calls.push(id)
      ctx.result = make(id) as never
    })
    return ctx
  }

  it('json: setting on moves to another provider and answers from it', async () => {
    const calls: string[] = []
    const ctx = ctxWith(true, ['a1', 'b1'], (id) => ({ kind: 'json', status: 200, body: id === 'a1' ? refusedJson : { id: 'ok' } }), calls)
    await lane.run(ctx)
    expect(calls).toEqual(['a1', 'b1'])
    expect(ctx.result).toMatchObject({ kind: 'json', body: { id: 'ok' } })
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ result: 'success', details: expect.objectContaining({ from: 'a1', to: 'b1' }) }))
  })

  it('json: setting off returns the refusal untouched', async () => {
    const calls: string[] = []
    const ctx = ctxWith(undefined, ['a1', 'b1'], () => ({ kind: 'json', status: 200, body: refusedJson }), calls)
    await lane.run(ctx)
    expect(calls).toEqual(['a1'])
    expect(ctx.result).toMatchObject({ kind: 'json', body: refusedJson })
  })

  it('json: no substitute answers -> the first refusal is returned', async () => {
    const calls: string[] = []
    const ctx = ctxWith(true, ['a1', 'b1'], () => ({ kind: 'json', status: 200, body: refusedJson }), calls)
    await lane.run(ctx)
    expect(calls).toEqual(['a1', 'b1'])
    expect(ctx.result).toMatchObject({ kind: 'json', body: refusedJson })
  })

  it('stream: refusal before any content moves on; a stream with content is replayed whole', async () => {
    const calls: string[] = []
    const good = [{ choices: [{ delta: { role: 'assistant' } }] }, { choices: [{ delta: { content: 'hi' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }]
    const ctx = ctxWith(true, ['a1', 'b1'], (id) => ({
      kind: 'stream',
      body: id === 'a1' ? chunks({ choices: [{ delta: {}, finish_reason: 'content_filter' }] }) : chunks(...good),
    }), calls)
    await lane.run(ctx)
    expect(calls).toEqual(['a1', 'b1'])
    expect(await collect(ctx.result!.body as AsyncIterable<unknown>)).toEqual(good)
  })

  it('stream: refusal after content already flowing is not a fallback trigger', async () => {
    const calls: string[] = []
    const s = [{ choices: [{ delta: { content: 'x' } }] }, { choices: [{ delta: {}, finish_reason: 'content_filter' }] }]
    const ctx = ctxWith(true, ['a1', 'b1'], () => ({ kind: 'stream', body: chunks(...s) }), calls)
    await lane.run(ctx)
    expect(calls).toEqual(['a1'])
    expect(await collect(ctx.result!.body as AsyncIterable<unknown>)).toEqual(s)
  })
})
