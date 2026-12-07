import { describe, it, expect, beforeEach, vi } from 'vitest'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { getPersistableTrace, getTrace, resetTraceStore } from './store.js'
import { traceModule } from './index.js'
import { publishTrace } from './publish.js'
import { makeTraceStreamHandler } from './routes.js'
import { contentSnapshots } from './snapshots.js'
import { TRACE_CHUNK_LIMIT } from '@routerly/shared'

vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(async (k: string) => (k === 'profiles' ? [{ id: 'p-on', kind: 'routing', traceContent: true }, { id: 'p-off', kind: 'routing' }] : k === 'settings' ? settings : {})),
}))
let settings: Record<string, unknown> = {}

async function pipeline() {
  const container = new ServiceContainer()
  const events = new EventBus()
  container.register(PROXY_PIPELINE, new ProcessorRegistry<ProxyContext>())
  await traceModule.register({ container, events })
  return { events, pipe: container.resolve(PROXY_PIPELINE) }
}
const ingressOf = (pipe: ProcessorRegistry<ProxyContext>) => pipe.orderedFor('ingress').find((p) => p.id === 'trace.ingress')!

const ctxOf = (over: Record<string, unknown> = {}) =>
  ({ traceId: 't', routerId: 'r', req: { headers: {} }, router: { id: 'r' }, request: { messages: [{ role: 'user', content: 'hello' }] }, ...over }) as unknown as ProxyContext

describe('content capture (ROUT-439)', () => {
  beforeEach(() => { resetTraceStore(); settings = {} })

  it('off by default: no text reaches the buffer, snapshots emit nothing (AC1)', async () => {
    const { pipe } = await pipeline()
    const ctx = ctxOf()
    await ingressOf(pipe).run(ctx)
    for (const s of contentSnapshots) await s.run(ctx)
    ctx.emit!({ panel: 'response', message: 'model:success', details: {}, content: { responseText: 'x' } })
    expect(JSON.stringify(getTrace('t'))).not.toContain('hello')
    expect(JSON.stringify(getTrace('t'))).not.toContain('"x"')
  })

  it('router switch on: snapshots show the text phase by phase and do not alter the request (AC2, AC6)', async () => {
    const { pipe } = await pipeline()
    const ctx = ctxOf({ router: { id: 'r', traceContent: true } })
    const before = JSON.stringify(ctx.request)
    await ingressOf(pipe).run(ctx)
    await contentSnapshots[0]!.run(ctx)
    ;(ctx.request as any).messages = [{ role: 'user', content: '[EMAIL]' }] // a pre-processing step rewrites it
    await contentSnapshots[1]!.run(ctx)
    const t = getTrace('t')!
    expect(t.map((e) => e.message)).toEqual(['content:received', 'content:preprocessed'])
    expect((t[0]!.content as any).messages[0].content).toBe('hello')
    expect((t[1]!.content as any).messages[0].content).toBe('[EMAIL]')
    expect(before).toContain('hello') // snapshot copied, never referenced
    expect((t[0]!.content as any).messages).not.toBe(before)
  })

  it('from-provider snapshot runs before post-processing and shows what the step changed (AC2, AC6)', async () => {
    const { pipe } = await pipeline()
    const ctx = ctxOf({ router: { id: 'r', traceContent: true }, result: { kind: 'json', status: 200, body: { choices: [{ message: { content: 'contact dave@example.com' } }] } } })
    await ingressOf(pipe).run(ctx)
    const order = pipe.orderedFor('response.postprocess').filter((p) => p.id.startsWith('trace.content.')).map((p) => p.id)
    expect(order).toEqual(['trace.content.from-provider', 'trace.content.postprocessed'])
    const fromProvider = contentSnapshots.find((p) => p.id === 'trace.content.from-provider')!
    const post = contentSnapshots.find((p) => p.id === 'trace.content.postprocessed')!
    await fromProvider.run(ctx)
    ;(ctx.result as any).body.choices[0].message.content = 'contact [EMAIL]' // pii.output
    await post.run(ctx)
    const t = getTrace('t')!
    expect(t.map((e) => e.message)).toEqual(['content:from-provider', 'content:postprocessed'])
    expect(JSON.stringify(t[0]!.content)).toContain('dave@example.com')
    expect(JSON.stringify(t[1]!.content)).not.toContain('dave@example.com')
  })

  it('live capture (Playground): visible on the bus, absent from the persistable copy (AC7)', async () => {
    const { pipe } = await pipeline()
    const ctx = ctxOf({ req: { headers: { 'x-routerly-capture': 'live' } } })
    await ingressOf(pipe).run(ctx)
    await contentSnapshots[0]!.run(ctx)
    expect(JSON.stringify(getTrace('t'))).toContain('hello')
    expect(JSON.stringify(getPersistableTrace('t'))).not.toContain('hello')
    expect(getPersistableTrace('t')).toHaveLength(1)
  })

  it('a router with its own switch persists the text even when the header is sent', async () => {
    const { pipe } = await pipeline()
    const ctx = ctxOf({ router: { id: 'r', traceContent: true }, req: { headers: { 'x-routerly-capture': 'live' } } })
    await ingressOf(pipe).run(ctx)
    await contentSnapshots[0]!.run(ctx)
    expect(JSON.stringify(getPersistableTrace('t'))).toContain('hello')
  })

  it('retention 0: the text reaches the live bus but never the stored copy, router or profile switch', async () => {
    settings = { traceContentRetentionHours: 0 }
    const { pipe } = await pipeline()
    const ctx = ctxOf({ router: { id: 'r', traceContent: true } })
    await ingressOf(pipe).run(ctx)
    await contentSnapshots[0]!.run(ctx)
    expect(JSON.stringify(getTrace('t'))).toContain('hello')
    expect(JSON.stringify(getPersistableTrace('t'))).not.toContain('hello')
    const prof = ctxOf({ traceId: 't3', router: { id: 'r', routingProfileId: 'p-on' } })
    await ingressOf(pipe).run(prof)
    prof.emit!({ panel: 'router-response', message: 'model:success', details: { callType: 'routing' }, content: { responseText: 'gpt-x' } })
    expect(JSON.stringify(getTrace('t3'))).toContain('gpt-x')
    expect(JSON.stringify(getPersistableTrace('t3'))).not.toContain('gpt-x')
    settings = { traceContentRetentionHours: 1 }
    const kept = ctxOf({ traceId: 't4', router: { id: 'r', traceContent: true } })
    await ingressOf(pipe).run(kept)
    await contentSnapshots[0]!.run(kept)
    expect(JSON.stringify(getPersistableTrace('t4'))).toContain('hello')
  })

  it('routing profile switch: only routing/judge text passes, the router stays off (AC3)', async () => {
    const { pipe } = await pipeline()
    const ctx = ctxOf({ router: { id: 'r', routingProfileId: 'p-on' } })
    await ingressOf(pipe).run(ctx)
    expect(ctx.captureContent).toBe(false)
    expect(ctx.captureRoutingContent).toBe(true)
    ctx.emit!({ panel: 'router-request', message: 'policy:llm', details: {}, content: { prompt: 'route this' } })
    ctx.emit!({ panel: 'response', message: 'model:success', details: {}, content: { responseText: 'answer' } })
    // the routing LLM call itself, through the shared executor
    ctx.emit!({ panel: 'router-response', message: 'model:success', details: { callType: 'routing' }, content: { responseText: 'gpt-x' } })
    ctx.emit!({ panel: 'router-response', message: 'model:success', details: { callType: 'guardrail' }, content: { responseText: 'safe' } })
    const t = getTrace('t')!
    expect(t[0]!.content).toEqual({ prompt: 'route this' })
    expect(t[1]!.content).toBeUndefined()
    expect(t[2]!.content).toEqual({ responseText: 'gpt-x' })
    expect(t[3]!.content).toBeUndefined()
    const off = ctxOf({ traceId: 't2', router: { id: 'r', routingProfileId: 'p-off' } })
    await ingressOf(pipe).run(off)
    expect(off.captureRoutingContent).toBe(false)
  })

  it('publishTrace drops content when neither switch is on', () => {
    const events = new EventBus()
    const seen: any[] = []
    events.subscribe('trace/**', (_t, p) => seen.push(p))
    publishTrace(events, { traceId: 't' }, { panel: 'request', message: 'policy:llm', details: {}, content: { a: 1 } })
    expect(seen[0].entry.content).toBeUndefined()
  })

  it('SSE stream withholds the text from a caller without trace:read, gives it to one with', async () => {
    for (const [perms, expectText] of [[['report:read'], false], [['report:read', 'trace:read'], true]] as const) {
      const events = new EventBus()
      const written: string[] = []
      const reply: any = { status: () => reply, send: () => {}, hijack: () => {}, raw: { setHeader() {}, flushHeaders() {}, write: (c: string) => written.push(c) } }
      await makeTraceStreamHandler(events)({ dashUser: { permissions: perms }, query: {}, raw: { on() {} } }, reply)
      events.publish('trace/x/y/z', { traceId: 't', entry: { panel: 'request', message: 'content:received', details: {}, content: { m: 'secret' } } })
      events.publish('trace/x/y/z', { traceId: 't', entry: { panel: 'response', message: 'content:returned', details: { streamed: true }, content: { body: { choices: [{ message: { content: 'secret answer' } }] } } } })
      expect(written.join('')).toContain('content:received')
      expect(written.join('').includes('secret')).toBe(expectText)
      expect(written.join('').includes('secret answer')).toBe(expectText)
    }
  })

  it('streamed answer: from-provider / postprocessed / returned show what the step changed, chunks untouched (AC2, AC6)', async () => {
    const { pipe } = await pipeline()
    const mk = (c: string) => ({ choices: [{ delta: { content: c } }] })
    const raw = [mk('contact '), mk('dave@example.com')]
    async function* src() { yield* raw }
    const ctx = ctxOf({ router: { id: 'r', traceContent: true }, result: { kind: 'stream', body: src() } })
    await ingressOf(pipe).run(ctx)
    const by = (id: string) => contentSnapshots.find((p) => p.id === id)!
    await by('trace.content.from-provider').run(ctx)
    // pii.output: wraps the iterator and rewrites the text
    const inner = ctx.result!.body as AsyncIterable<any>
    ctx.result!.body = (async function* () { for await (const c of inner) yield { choices: [{ delta: { content: c.choices[0].delta.content.replace('dave@example.com', '[EMAIL]') } }] } })()
    await by('trace.content.postprocessed').run(ctx)
    await by('trace.content.returned').run(ctx)
    const out: string[] = []
    for await (const c of ctx.result!.body as AsyncIterable<any>) out.push(c.choices[0].delta.content)
    expect(out.join('')).toBe('contact [EMAIL]') // client text unchanged by the taps
    expect(raw[1]!.choices[0]!.delta.content).toBe('dave@example.com')
    const t = getTrace('t')!
    expect(t.map((e) => e.message)).toEqual(['content:from-provider', 'content:postprocessed', 'content:returned'])
    const said = (i: number) => (t[i]!.content as any).body.choices[0].message.content
    expect(said(0)).toBe('contact dave@example.com')
    expect(said(1)).toBe('contact [EMAIL]')
    expect(said(2)).toBe('contact [EMAIL]')
    expect(t[0]!.details).toEqual({ streamed: true })
  })

  it('streamed answer: the snapshot is one chat.completion with tool calls, finish reason and usage (ROUT-892)', async () => {
    const { pipe } = await pipeline()
    const head = { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm' }
    async function* src() {
      yield { ...head, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'tc', type: 'function', function: { name: 'weather', arguments: '{"city"' } }] }, finish_reason: null }] }
      yield { ...head, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ':"Roma"}' } }] }, finish_reason: 'tool_calls' }] }
      yield { ...head, choices: [], usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 } }
    }
    const ctx = ctxOf({ router: { id: 'r', traceContent: true }, result: { kind: 'stream', body: src() } })
    await ingressOf(pipe).run(ctx)
    await contentSnapshots.find((p) => p.id === 'trace.content.from-provider')!.run(ctx)
    for await (const _ of ctx.result!.body as AsyncIterable<unknown>) { /* the lane writes the chunks */ }
    const { chunks, ...content } = getTrace('t')![0]!.content as any
    // The chunks as received, in order, with their arrival time (ROUT-892 AC2).
    expect(chunks.map((c: { data: string }) => { const ch = JSON.parse(c.data).choices[0]; return ch ? ch.finish_reason : 'usage' })).toEqual([null, 'tool_calls', 'usage'])
    expect(chunks.every((c: { at: number }) => typeof c.at === 'number' && c.at >= 0)).toBe(true)
    expect(content).toEqual({
      body: {
        id: 'c', object: 'chat.completion', created: 1, model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc', type: 'function', function: { name: 'weather', arguments: '{"city":"Roma"}' } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
      },
    })
  })

  it('a stream cut mid-way keeps the partial answer and says so; one cut before any chunk has no text (ROUT-892)', async () => {
    const { pipe } = await pipeline()
    async function* cut() { yield { choices: [{ delta: { content: 'half' } }] }; throw new Error('upstream died') }
    async function* dead() { throw new Error('upstream died') }
    for (const [traceId, body] of [['cut', cut()], ['dead', dead()]] as const) {
      const ctx = ctxOf({ traceId, router: { id: 'r', traceContent: true }, result: { kind: 'stream', body } })
      await ingressOf(pipe).run(ctx)
      await contentSnapshots.find((p) => p.id === 'trace.content.from-provider')!.run(ctx)
      await expect((async () => { for await (const _ of ctx.result!.body as AsyncIterable<unknown>) { /* drain */ } })()).rejects.toThrow('upstream died')
    }
    expect(getTrace('cut')![0]!.details).toEqual({ streamed: true, interrupted: true })
    expect((getTrace('cut')![0]!.content as any).body.choices[0].message.content).toBe('half')
    expect((getTrace('cut')![0]!.content as any).chunks).toHaveLength(1)
    expect(getTrace('dead')![0]!.details).toEqual({ streamed: true, interrupted: true })
    expect(getTrace('dead')![0]!.content).toBeUndefined()
  })

  it('a long stream keeps the first chunks and says how many there were (ROUT-892)', async () => {
    const { pipe } = await pipeline()
    async function* src() { for (let i = 0; i < TRACE_CHUNK_LIMIT + 5; i++) yield { choices: [{ delta: { content: 'x' } }] } }
    const ctx = ctxOf({ router: { id: 'r', traceContent: true }, result: { kind: 'stream', body: src() } })
    await ingressOf(pipe).run(ctx)
    await contentSnapshots.find((p) => p.id === 'trace.content.from-provider')!.run(ctx)
    for await (const _ of ctx.result!.body as AsyncIterable<unknown>) { /* drain */ }
    const content = getTrace('t')![0]!.content as any
    expect(content.chunks).toHaveLength(TRACE_CHUNK_LIMIT)
    expect(content.chunksTotal).toBe(TRACE_CHUNK_LIMIT + 5)
    expect(content.body.choices[0].message.content).toHaveLength(TRACE_CHUNK_LIMIT + 5) // the answer stays whole
  })

  it('streamed answer with capture off: no tap, no text (AC1)', async () => {
    const { pipe } = await pipeline()
    async function* src() { yield { choices: [{ delta: { content: 'secret' } }] } }
    const body = src()
    const ctx = ctxOf({ result: { kind: 'stream', body } })
    await ingressOf(pipe).run(ctx)
    for (const s of contentSnapshots) await s.run(ctx)
    expect(ctx.result!.body).toBe(body)
    for await (const _ of body) { /* drain */ }
    expect(JSON.stringify(getTrace('t'))).not.toContain('secret')
  })
})
