import { describe, it, expect } from 'vitest'
import type { StreamChunk } from '@routerly/shared'
import { reasoningOf, reasoningToClient, normalizeReasoningResponse, normalizeReasoningStream, tapReasoningOnly, reasoningOnlyOf } from './reasoning-output.js'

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
