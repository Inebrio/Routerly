import { describe, it, expect, vi } from 'vitest'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { piiModule } from './index.js'
import { PlaceholderMap, StreamingRestorer, maskMessages, restoreBody, wrapWithStreamingRestorer } from './reversible.js'

const eff = { entities: ['EMAIL', 'PHONE'] as ('EMAIL' | 'PHONE')[], customPatterns: [] }

describe('PlaceholderMap / maskMessages', () => {
  it('numbers by first appearance, same value => same placeholder, deterministic across turns', () => {
    const msgs = [{ role: 'user', content: 'a@x.com and b@x.com, again a@x.com' }]
    const m1 = new PlaceholderMap(); const r1 = maskMessages(msgs, eff, m1)
    expect((r1.messages[0] as { content: string }).content).toBe('[EMAIL_1] and [EMAIL_2], again [EMAIL_1]')
    const m2 = new PlaceholderMap(); const r2 = maskMessages(msgs, eff, m2)
    expect(r2.messages).toEqual(r1.messages)
    expect(r1.counts.EMAIL).toBe(3)
  })

  it('covers array text parts, tool_calls arguments and tool messages', () => {
    const map = new PlaceholderMap()
    const r = maskMessages([
      { role: 'user', content: [{ type: 'text', text: 'mail a@x.com' }, { type: 'image_url', image_url: { url: 'a@x.com' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'f', arguments: '{"to":"a@x.com"}' } }] },
      { role: 'tool', content: 'sent to a@x.com' },
    ], eff, map)
    const s = JSON.stringify(r.messages)
    expect(s).not.toContain('mail a@x')
    expect(s).not.toContain('sent to a@x')
    expect(s).toContain('[EMAIL_1]')
    expect(s).toContain('"url":"a@x.com"') // multimodal part is a declared limit
  })

  it('collision: placeholder-shaped original text is never restored and its index is skipped', () => {
    const map = new PlaceholderMap()
    const r = maskMessages([{ role: 'user', content: 'literal [EMAIL_1] and real a@x.com' }], eff, map)
    expect((r.messages[0] as { content: string }).content).toBe('literal [EMAIL_1] and real [EMAIL_2]')
    expect(map.restore('[EMAIL_1] [EMAIL_2] [EMAIL_9]')).toBe('[EMAIL_1] a@x.com [EMAIL_9]')
  })

  it('restore is single pass: a restored value is not rescanned', () => {
    const map = new PlaceholderMap()
    maskMessages([{ role: 'user', content: 'a@x.com' }], eff, map)
    expect(map.restore('[EMAIL_1]')).toBe('a@x.com')
  })
})

describe('restoreBody', () => {
  it('restores chat content and tool arguments with JSON escaping, and anthropic blocks', () => {
    const map = new PlaceholderMap()
    maskMessages([{ role: 'user', content: 'q"uote@x.com' }], { entities: [], customPatterns: ['q"uote@x\\.com'] }, map)
    const body = { choices: [{ message: { content: 'hi [REDACTED_1]', tool_calls: [{ function: { arguments: '{"a":"[REDACTED_1]"}' } }] } }] }
    restoreBody(body, map)
    expect(body.choices[0]!.message.content).toBe('hi q"uote@x.com')
    expect(JSON.parse(body.choices[0]!.message.tool_calls[0]!.function.arguments)).toEqual({ a: 'q"uote@x.com' })
    const a = { content: [{ type: 'text', text: '[REDACTED_1]' }, { type: 'tool_use', input: { to: ['[REDACTED_1]'] } }] }
    restoreBody(a, map)
    expect(a.content[0]).toEqual({ type: 'text', text: 'q"uote@x.com' })
    expect(a.content[1]).toEqual({ type: 'tool_use', input: { to: ['q"uote@x.com'] } })
  })
})

describe('StreamingRestorer', () => {
  const full = 'Write to [EMAIL_1], cc [EMAIL_2] or [PHONE_NUMBER_1]; [UNKNOWN_7] and [x] stay.'
  const expected = 'Write to a@x.com, cc b@x.com or +39 333 1234567; [UNKNOWN_7] and [x] stay.'
  const mk = (): PlaceholderMap => {
    const m = new PlaceholderMap()
    maskMessages([{ role: 'user', content: 'a@x.com b@x.com +39 333 1234567' }], eff, m)
    return m
  }
  it('restores a placeholder split at every possible offset', () => {
    for (let i = 1; i < full.length; i++) {
      const r = new StreamingRestorer(mk())
      expect(r.push(full.slice(0, i)) + r.push(full.slice(i)) + r.flush(), 'split@' + i).toBe(expected)
    }
  })
  it('incomplete output: an open tail is emitted as received, never half-restored', () => {
    const r = new StreamingRestorer(mk())
    expect(r.push('see [EMAI')).toBe('see ')
    expect(r.drain()).toBe('[EMAI')
  })
})

describe('wrapWithStreamingRestorer', () => {
  const chunk = (delta: object, finish: string | null = null) => ({ id: 'c', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })
  async function collect(it: AsyncIterable<unknown>): Promise<any[]> { const o: any[] = []; for await (const c of it) o.push(c); return o }
  const map = () => { const m = new PlaceholderMap(); maskMessages([{ role: 'user', content: 'a@x.com' }], eff, m); return m }

  it('restores content and tool-call arguments split across chunks', async () => {
    const out = await collect(wrapWithStreamingRestorer((async function* () {
      yield chunk({ content: 'to [EMA' }); yield chunk({ content: 'IL_1]!' })
      yield chunk({ tool_calls: [{ index: 0, function: { arguments: '{"to":"[EMA' } }] })
      yield chunk({ tool_calls: [{ index: 0, function: { arguments: 'IL_1]"}' } }] }, 'tool_calls')
    })(), map()))
    expect(out.map((c) => c.choices[0].delta.content ?? '').join('')).toBe('to a@x.com!')
    const args = out.flatMap((c) => c.choices[0].delta.tool_calls ?? []).map((t: any) => t.function.arguments).join('')
    expect(JSON.parse(args)).toEqual({ to: 'a@x.com' })
  })

  it('abort: held tail is emitted unrestored, error propagates, map is cleared', async () => {
    const m = map()
    const got: string[] = []
    await expect((async () => {
      for await (const c of wrapWithStreamingRestorer((async function* () { yield chunk({ content: 'x [EMAIL' }); throw new Error('boom') })(), m)) got.push((c as any).choices[0].delta.content)
    })()).rejects.toThrow('boom')
    expect(got.join('')).toBe('x [EMAIL')
    expect(m.size).toBe(0)
  })
})

describe('pipeline: pii.input / pii.output / pii.restore', () => {
  async function procs() {
    const container = new ServiceContainer()
    container.register(PROXY_PIPELINE, new ProcessorRegistry<ProxyContext>())
    await piiModule.register({ container, events: new EventBus() })
    const p = container.resolve(PROXY_PIPELINE)
    return { input: p.orderedFor('request.preprocess').find((x) => x.id === 'pii.input')!, post: p.orderedFor('response.postprocess') }
  }
  const mkCtx = (email: string, extra: Partial<ProxyContext> = {}) => ({
    protocol: 'openai', router: { id: 'r', pii: { policies: [{ target: 'request', mode: 'reversible', entities: ['EMAIL'] }] } },
    request: { model: 'm', messages: [{ role: 'user', content: `mail ${email}` }] }, emit: vi.fn(), ...extra,
  }) as unknown as ProxyContext

  it('restore runs after pii.output and guardrail-weight processors (last wrapper)', async () => {
    const { post } = await procs()
    expect(post[post.length - 1]!.id).toBe('pii.restore')
    expect(post.findIndex((p) => p.id === 'pii.output')).toBeLessThan(post.findIndex((p) => p.id === 'pii.restore'))
  })

  it('two concurrent requests keep separate maps; upstream sees placeholders; client gets own value; emit has no values', async () => {
    const { input, post } = await procs()
    const restore = post.find((p) => p.id === 'pii.restore')!
    const a = mkCtx('alice@x.com'); const b = mkCtx('bob@y.com')
    await Promise.all([input.run(a), input.run(b)])
    for (const c of [a, b]) expect(JSON.stringify(c.request)).toContain('[EMAIL_1]')
    expect(JSON.stringify(a.request)).not.toContain('alice')
    expect(a.piiMap).not.toBe(b.piiMap)
    a.result = { kind: 'json', body: { choices: [{ message: { content: 'ok [EMAIL_1]' } }] } } as any
    b.result = { kind: 'json', body: { choices: [{ message: { content: 'ok [EMAIL_1]' } }] } } as any
    await restore.run(a); await restore.run(b)
    expect((a.result!.body as any).choices[0].message.content).toBe('ok alice@x.com')
    expect((b.result!.body as any).choices[0].message.content).toBe('ok bob@y.com')
    const emitted = JSON.stringify([...(a.emit as any).mock.calls, ...(b.emit as any).mock.calls])
    expect(emitted).not.toMatch(/alice|bob/)
  })

  it('redact policy is unchanged and mode absent = redact (no map)', async () => {
    const { input } = await procs()
    const c = mkCtx('a@x.com', { router: { id: 'r', pii: { policies: [{ target: 'request', entities: ['EMAIL'] }] } } } as any)
    await input.run(c)
    expect((c.request.messages![0] as any).content).toBe('mail [EMAIL]')
    expect(c.piiMap).toBeUndefined()
  })
})

describe('piiPolicySchema mode', () => {
  it('accepts reversible on request/both, rejects it on response with the field path', async () => {
    const { piiPolicySchema } = await import('../api/schemas.js')
    expect(piiPolicySchema.safeParse({ target: 'both', mode: 'reversible' }).success).toBe(true)
    expect(piiPolicySchema.safeParse({ target: 'request' }).success).toBe(true)
    const bad = piiPolicySchema.safeParse({ target: 'response', mode: 'reversible' })
    expect(bad.success).toBe(false)
    expect(!bad.success && bad.error.issues[0]!.path).toEqual(['mode'])
    expect(piiPolicySchema.safeParse({ target: 'both', mode: 'x' }).success).toBe(false)
  })
})
