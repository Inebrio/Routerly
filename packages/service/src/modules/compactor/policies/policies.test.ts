import { describe, it, expect } from 'vitest'
import type { Message } from '@routerly/shared'
import { clearToolResults as clearAsync } from './clear-tool-results.js'
import { condense as condenseAsync } from './condense.js'
import { truncateOldest as truncateAsync } from './truncate-oldest.js'
import { stripThinking } from './thinking.js'
import type { PolicyInput, PolicyRun } from './types.js'

/** The built-in policies are synchronous; PolicyRun only allows async for llm-summary. */
const sync = (f: PolicyRun) => (i: PolicyInput) => f(i) as Message[]
const clearToolResults = sync(clearAsync)
const condense = sync(condenseAsync)
const truncateOldest = sync(truncateAsync)

const big = (n: number) => 'x'.repeat(n)
const input = (messages: Message[], extra: Partial<PolicyInput> = {}): PolicyInput => ({ ctx: {} as never, messages, budget: Infinity, ...extra })

/** OpenAI / Responses chat view: assistant tool_calls + `tool` messages. */
function openaiRounds(n: number, size = 400): Message[] {
  const out: Message[] = [{ role: 'user', content: 'start' }]
  for (let i = 0; i < n; i++) {
    out.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'f', arguments: '{}' } }] })
    out.push({ role: 'tool', tool_call_id: `c${i}`, content: big(size) })
  }
  return out
}

/** Anthropic shape: tool_use blocks in assistant, tool_result blocks in user. */
function anthropicRounds(n: number, size = 400): Message[] {
  const out: Message[] = [{ role: 'user', content: 'start' }]
  for (let i = 0; i < n; i++) {
    out.push({ role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'f', input: {} }] as never })
    out.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: big(size) }] as never })
  }
  return out
}

const ids = (messages: Message[]) => {
  const uses = new Set<string>()
  const results: string[] = []
  for (const m of messages) {
    for (const c of (m as { tool_calls?: { id: string }[] }).tool_calls ?? []) uses.add(c.id)
    if (m.role === 'tool') results.push(m.tool_call_id!)
    if (Array.isArray(m.content)) for (const b of m.content as { type?: string; id?: string; tool_use_id?: string }[]) {
      if (b.type === 'tool_use') uses.add(b.id!)
      if (b.type === 'tool_result') results.push(b.tool_use_id!)
    }
  }
  return { uses, results }
}

describe('clear-tool-results', () => {
  it('stubs old OpenAI tool messages, keeps the newest `keep` and every id', () => {
    const msgs = openaiRounds(6)
    const out = clearToolResults(input(msgs, { keep: 2 }))
    const tools = out.filter((m) => m.role === 'tool')
    expect(tools.map((m) => m.content === '[Old tool result content cleared]')).toEqual([true, true, true, true, false, false])
    expect(out).toHaveLength(msgs.length)
    expect(ids(out).results).toEqual(ids(msgs).results)
    expect(msgs.filter((m) => m.role === 'tool')[0]!.content).toBe(big(400)) // input untouched
  })

  it('stubs old Anthropic tool_result blocks in place, ids and block shape preserved', () => {
    const msgs = anthropicRounds(5)
    const out = clearToolResults(input(msgs, { keep: 1 }))
    const results = out.flatMap((m) => (Array.isArray(m.content) ? (m.content as { type?: string; tool_use_id?: string; content?: unknown }[]).filter((b) => b.type === 'tool_result') : []))
    expect(results.map((b) => b.content === '[Old tool result content cleared]')).toEqual([true, true, true, true, false])
    expect(results.map((b) => b.tool_use_id)).toEqual(['t0', 't1', 't2', 't3', 't4'])
  })

  it('defaults to keeping the 3 newest and is a no-op (same reference) when nothing is old', () => {
    expect(clearToolResults(input(openaiRounds(3)))).toEqual(openaiRounds(3))
    const msgs = openaiRounds(3)
    expect(clearToolResults(input(msgs))).toBe(msgs)
    const four = clearToolResults(input(openaiRounds(4)))
    expect(four.filter((m) => m.content === '[Old tool result content cleared]')).toHaveLength(1)
  })

  it('leaves results already smaller than the stub alone', () => {
    const msgs = openaiRounds(5, 5)
    expect(clearToolResults(input(msgs, { keep: 0 }))).toBe(msgs)
  })
})

describe('condense', () => {
  const convo = (): Message[] => Array.from({ length: 6 }, (_, i) => [{ role: 'user', content: `q${i} ${big(600)}` }, { role: 'assistant', content: `a${i} ${big(600)}` }] as Message[]).flat()

  it('condenses everything but the newest `keep` turns into the first kept user message', () => {
    const msgs = convo()
    const out = condense(input(msgs, { keep: 2 }))
    expect(out).toHaveLength(4)
    expect(out[0]!.role).toBe('user')
    expect(String(out[0]!.content)).toContain('[Condensed earlier context]')
    expect(out.slice(1)).toEqual(msgs.slice(-3))
  })

  it('is a no-op when the conversation has no more turns than `keep`', () => {
    const msgs = convo()
    expect(condense(input(msgs, { keep: 6 }))).toBe(msgs)
  })

  it('treats keep 0 as 1 instead of dropping the newest turn', () => {
    const out = condense(input(convo(), { keep: 0 }))
    expect(out.at(-2)!.content).toContain('q5')
  })

  it('never splits a tool round: Anthropic tool_use/tool_result stay together', () => {
    const turn = (i: number): Message[] => [{ role: 'user' as const, content: `q${i} ${big(600)}` }, ...anthropicRounds(1).slice(1).map((m, j) => (j === 0 ? { ...m, content: [{ type: 'tool_use', id: `t${i}`, name: 'f', input: {} }] } : { ...m, content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: big(600) }] })) as unknown as Message[]]
    const msgs = [0, 1, 2, 3, 4].flatMap(turn)
    const { uses, results } = ids(condense(input(msgs, { keep: 2 })))
    expect(results.every((r) => uses.has(r))).toBe(true)
  })
})

describe('truncate-oldest', () => {
  it('drops oldest OpenAI turns whole and keeps tool_calls/tool pairs together', () => {
    const msgs: Message[] = Array.from({ length: 5 }, (_, i) => [{ role: 'user' as const, content: `q${i} ${big(400)}` }, ...openaiRounds(1).slice(1).map((m) => (m.role === 'tool' ? { ...m, tool_call_id: `c${i}` } : { ...m, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'f', arguments: '{}' } }] })) as Message[]]).flat()
    const out = truncateOldest(input(msgs, { budget: 600 }))
    expect(out.length).toBeLessThan(msgs.length)
    expect(out.at(-1)).toEqual(msgs.at(-1))
    const { uses, results } = ids(out)
    expect(results.every((r) => uses.has(r))).toBe(true)
  })

  it('drops the oldest rounds of a single over-long Anthropic agent turn, newest round survives', () => {
    const msgs = anthropicRounds(8, 800)
    const out = truncateOldest(input(msgs, { budget: 1000 }))
    expect(out.length).toBeLessThan(msgs.length)
    expect(out[0]).toEqual(msgs[0])
    expect(out.slice(-2)).toEqual(msgs.slice(-2))
    const { uses, results } = ids(out)
    expect(results.every((r) => uses.has(r))).toBe(true)
  })

  it('is a no-op when it already fits', () => {
    const msgs = openaiRounds(2, 10)
    expect(truncateOldest(input(msgs, { budget: 100000 }))).toBe(msgs)
  })
})

describe('stripThinking', () => {
  it('removes thinking and redacted_thinking from every assistant message, keeps the rest', () => {
    const msgs = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'a', signature: 's' }, { type: 'text', text: 'ok' }] },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'z' }, { type: 'tool_use', id: 't', name: 'f', input: {} }] },
    ] as unknown as Message[]
    const { messages, removed } = stripThinking(msgs)
    expect(removed).toBe(2)
    expect(messages[1]!.content).toEqual([{ type: 'text', text: 'ok' }])
    expect(messages[3]!.content).toEqual([{ type: 'tool_use', id: 't', name: 'f', input: {} }])
    expect(JSON.stringify(msgs)).toContain('"thinking":"a"') // input untouched
  })

  it('drops an assistant message that held only thinking instead of leaving it empty', () => {
    const msgs = [{ role: 'user', content: 'q' }, { role: 'assistant', content: [{ type: 'thinking', thinking: 'a', signature: 's' }] }, { role: 'user', content: 'q2' }] as unknown as Message[]
    const { messages } = stripThinking(msgs)
    expect(messages.map((m) => m.role)).toEqual(['user', 'user'])
  })

  it('returns the same array when there is nothing to strip', () => {
    const msgs = [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }] as Message[]
    const r = stripThinking(msgs)
    expect(r.messages).toBe(msgs)
    expect(r.removed).toBe(0)
  })
})
