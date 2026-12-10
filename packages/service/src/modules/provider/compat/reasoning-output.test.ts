import { describe, it, expect } from 'vitest'
import type { StreamChunk } from '@routerly/shared'
import { reasoningOf, reasoningToClient, normalizeReasoningResponse, normalizeReasoningStream, tapReasoningOnly, reasoningOnlyOf, reasoningHidden, stripReasoningResponse, stripReasoningStream } from './reasoning-output.js'

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> { const out: T[] = []; for await (const x of it) out.push(x); return out }
async function* from<T>(xs: T[]): AsyncGenerator<T> { for (const x of xs) yield x }

describe('reasoningToClient', () => {
  it('is on only for standard', () => {
    expect(reasoningToClient({ reasoningOutput: 'standard' })).toBe(true)
    expect(reasoningToClient({})).toBe(false)
    expect(reasoningToClient({ reasoningOutput: 'hide' })).toBe(false)
  })
})

describe('reasoningOf', () => {
  it('reads the standard field first, then thinking, then reasoning', () => {
    expect(reasoningOf({ reasoning_content: 'a', thinking: 'b', reasoning: 'c' })).toBe('a')
    expect(reasoningOf({ thinking: 'b', reasoning: 'c' })).toBe('b')
    expect(reasoningOf({ reasoning: 'c' })).toBe('c')
    expect(reasoningOf({ reasoning: '' })).toBe('')
    expect(reasoningOf({ reasoning: { effort: 'low' } })).toBe('')
    expect(reasoningOf(undefined)).toBe('')
  })
})

describe('normalizeReasoningResponse', () => {
  it('moves thinking or reasoning to reasoning_content on every choice', () => {
    const resp = { choices: [
      { message: { role: 'assistant', content: 'x', thinking: 't' } },
      { message: { role: 'assistant', content: '', reasoning: 'r' } },
    ] }
    normalizeReasoningResponse(resp)
    expect(resp.choices[0]!.message).toEqual({ role: 'assistant', content: 'x', reasoning_content: 't' })
    expect(resp.choices[1]!.message).toEqual({ role: 'assistant', content: '', reasoning_content: 'r' })
  })

  it('keeps one field when both are present, and never doubles an existing standard field', () => {
    const both = { choices: [{ message: { content: 'x', thinking: 't', reasoning: 'r' } }] }
    normalizeReasoningResponse(both)
    expect(both.choices[0]!.message).toEqual({ content: 'x', reasoning_content: 't' })
    const ds = { choices: [{ message: { content: 'x', reasoning_content: 'ds' } }] }
    normalizeReasoningResponse(ds)
    expect(ds.choices[0]!.message).toEqual({ content: 'x', reasoning_content: 'ds' })
  })

  it('does not create the field for empty reasoning and tolerates odd bodies', () => {
    const empty = { choices: [{ message: { content: 'x', reasoning: '' } }] }
    normalizeReasoningResponse(empty)
    expect(empty.choices[0]!.message).toEqual({ content: 'x' })
    expect(() => normalizeReasoningResponse(undefined)).not.toThrow()
    expect(() => normalizeReasoningResponse({ choices: [{}] })).not.toThrow()
  })
})

describe('normalizeReasoningStream', () => {
  it('normalises deltas and leaves usage-only chunks alone', async () => {
    const chunks = [
      { id: 'c', choices: [{ index: 0, delta: { role: 'assistant', thinking: 'a' } }] },
      { id: 'c', choices: [{ index: 0, delta: { reasoning: 'b', content: 'x' } }] },
      { id: 'c', choices: [], usage: { completion_tokens: 3 } },
    ] as unknown as StreamChunk[]
    const out = await collect(normalizeReasoningStream(from(chunks))) as any[]
    expect(out[0].choices[0].delta).toEqual({ role: 'assistant', reasoning_content: 'a' })
    expect(out[1].choices[0].delta).toEqual({ reasoning_content: 'b', content: 'x' })
    expect(out[2]).toEqual({ id: 'c', choices: [], usage: { completion_tokens: 3 } })
  })
})

describe('reasoning only', () => {
  it('reports a response with reasoning and no answer', () => {
    expect(reasoningOnlyOf({ choices: [{ message: { content: '', reasoning: 'abc' } }] })).toEqual({ reasoningChars: 3 })
    expect(reasoningOnlyOf({ choices: [{ message: { content: 'x', reasoning: 'abc' } }] })).toBeUndefined()
    expect(reasoningOnlyOf({ choices: [{ message: { content: '', reasoning: 'a', tool_calls: [{ id: 't' }] } }] })).toBeUndefined()
    expect(reasoningOnlyOf({ choices: [{ message: { content: '' } }] })).toBeUndefined()
    expect(reasoningOnlyOf({ choices: [{ message: { content: [{ type: 'text', text: 'x' }], reasoning: 'a' } }] })).toBeUndefined()
  })

  it('reports a stream with reasoning and no answer once it ends', async () => {
    const seen: number[] = []
    const chunks = [{ choices: [{ delta: { reasoning: 'ab' } }] }, { choices: [{ delta: { thinking: 'c' }, finish_reason: 'length' }] }] as unknown as StreamChunk[]
    const out = await collect(tapReasoningOnly(from(chunks), (r) => seen.push(r.reasoningChars)))
    expect(out).toHaveLength(2)
    expect(seen).toEqual([3])
    const answered = [{ choices: [{ delta: { reasoning: 'ab' } }] }, { choices: [{ delta: { content: 'hi' } }] }] as unknown as StreamChunk[]
    await collect(tapReasoningOnly(from(answered), (r) => seen.push(r.reasoningChars)))
    const tool = [{ choices: [{ delta: { reasoning: 'ab' } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, id: 't' }] } }] }] as unknown as StreamChunk[]
    await collect(tapReasoningOnly(from(tool), (r) => seen.push(r.reasoningChars)))
    expect(seen).toEqual([3])
  })
})

describe('reasoningHidden', () => {
  it('is on only for hide', () => {
    expect(reasoningHidden({ reasoningOutput: 'hide' })).toBe(true)
    expect(reasoningHidden({ reasoningOutput: 'standard' })).toBe(false)
    expect(reasoningHidden({})).toBe(false)
    expect(reasoningHidden(undefined)).toBe(false)
  })
})

describe('stripReasoningResponse', () => {
  it('removes every reasoning field from every choice and keeps the rest', () => {
    const resp = { choices: [
      { message: { role: 'assistant', content: 'x', reasoning_content: 'a', thinking: 'b', reasoning: 'c' }, finish_reason: 'stop' },
      { message: { role: 'assistant', content: 'y', reasoning: { effort: 'low' } } },
    ] }
    stripReasoningResponse(resp)
    expect(resp.choices[0]!.message).toEqual({ role: 'assistant', content: 'x' })
    expect(resp.choices[1]!.message).toEqual({ role: 'assistant', content: 'y' })
    expect(resp.choices[0]!.finish_reason).toBe('stop')
  })

  it('drops readable reasoning_details and keeps the opaque ones; removes the field when nothing is left', () => {
    const text = { type: 'reasoning.text', text: 'why' }
    const summary = { type: 'reasoning.summary', summary: 'short' }
    const enc = { type: 'reasoning.encrypted', data: 'abc' }
    const mixed = { choices: [{ message: { content: 'x', reasoning_details: [text, enc, summary] } }] }
    stripReasoningResponse(mixed)
    expect(mixed.choices[0]!.message).toEqual({ content: 'x', reasoning_details: [enc] })
    const onlyText = { choices: [{ message: { content: 'x', reasoning_details: [text] } }] }
    stripReasoningResponse(onlyText)
    expect(onlyText.choices[0]!.message).toEqual({ content: 'x' })
    const onlyEnc = { choices: [{ message: { content: 'x', reasoning_details: [enc] } }] }
    stripReasoningResponse(onlyEnc)
    expect(onlyEnc.choices[0]!.message).toEqual({ content: 'x', reasoning_details: [enc] })
    const notAnArray = { choices: [{ message: { content: 'x', reasoning_details: 'odd' } }] }
    stripReasoningResponse(notAnArray)
    expect(notAnArray.choices[0]!.message).toEqual({ content: 'x' })
  })

  it('tolerates odd bodies', () => {
    expect(() => stripReasoningResponse(undefined)).not.toThrow()
    expect(() => stripReasoningResponse({ choices: [{}] })).not.toThrow()
  })
})

describe('stripReasoningStream', () => {
  const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id: 'c', choices: [{ index: 0, delta, ...extra }] }) as unknown as StreamChunk

  it('removes reasoning from deltas and drops the chunks left empty', async () => {
    const out = await collect(stripReasoningStream(from([
      chunk({ role: 'assistant', content: '', reasoning: 'a' }),
      chunk({ reasoning_content: 'b' }),
      chunk({ thinking: 'c' }),
      chunk({ reasoning_details: [{ type: 'reasoning.text', text: 'd' }] }),
      chunk({ content: 'Hi', reasoning: 'e' }),
    ])))
    expect(out.map(c => c.choices![0]!.delta)).toEqual([{ role: 'assistant', content: '' }, { content: 'Hi' }])
  })

  it('keeps a reasoning-only chunk that carries any other meaningful field', async () => {
    const carried: Array<[string, StreamChunk]> = [
      ['role', chunk({ role: 'assistant', reasoning: 'a' })],
      ['content', chunk({ content: 'x', reasoning: 'a' })],
      ['tool_calls', chunk({ tool_calls: [{ index: 0 }], reasoning: 'a' })],
      ['function_call', chunk({ function_call: { name: 'f' }, reasoning: 'a' })],
      ['refusal', chunk({ refusal: 'no', reasoning: 'a' })],
      ['audio', chunk({ audio: { id: 'a' }, reasoning: 'a' })],
      ['logprobs', chunk({ reasoning: 'a' }, { logprobs: { content: [] } })],
      ['finish_reason', chunk({ reasoning: 'a' }, { finish_reason: 'length' })],
      ['usage', { id: 'c', choices: [{ index: 0, delta: { reasoning: 'a' } }], usage: { total_tokens: 1 } } as unknown as StreamChunk],
      ['error', { id: 'c', choices: [{ index: 0, delta: { reasoning: 'a' } }], error: { message: 'e' } } as unknown as StreamChunk],
    ]
    for (const [name, c] of carried) {
      const out = await collect(stripReasoningStream(from([c])))
      expect(out, name).toHaveLength(1)
      expect(JSON.stringify(out[0]), name).not.toContain('"reasoning"')
    }
  })

  it('passes chunks that never had reasoning unchanged, even when empty, and keeps opaque details', async () => {
    const empty = chunk({})
    const enc = chunk({ reasoning_details: [{ type: 'reasoning.encrypted', data: 'k' }, { type: 'reasoning.text', text: 't' }] })
    const out = await collect(stripReasoningStream(from([empty, enc])))
    expect(out).toHaveLength(2)
    expect(out[1]!.choices![0]!.delta).toEqual({ reasoning_details: [{ type: 'reasoning.encrypted', data: 'k' }] })
  })
})
