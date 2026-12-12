import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'

vi.mock('../../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../../reverse-proxy/execute.js', () => ({ llmChat: vi.fn(), BudgetExceededError: class extends Error {} }))
vi.mock('../../budget/budget.js', () => ({ getLimitUsageSnapshot: vi.fn(async () => []) }))

import { llmPolicy, LlmPolicyUnavailableError } from './llm.js'
import { beginConversationTurn, attachConversationTurn, resetConversationCache, type ConversationTurn } from '../conversationCache.js'
import { writeRoutingEntry, recordRoutingOutcome, resetRoutingMemoryForTests } from '../routingMemoryStore.js'
import { readConfig } from '../../config/loader.js'
import { llmChat } from '../../reverse-proxy/execute.js'
import { splitModelsIntoInstancesConnections } from '../../../test-support/effective-models.js'
import type { ModelConfig, RouterConfig } from '@routerly/shared'
import type { PolicyInput } from './types.js'

const model = (id: string, provider: string): ModelConfig => ({ id, name: id, provider, endpoint: provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1', apiKey: 'k', cost: { inputPerMillion: 1, outputPerMillion: 3 } } as ModelConfig)
const haikuRouter = model('router-haiku', 'anthropic')
const gptRouter = model('router-gpt', 'openai')
const sonnet = model('sonnet', 'anthropic')
const haiku = model('haiku', 'anthropic')
const router: RouterConfig = { id: 'r1', name: 'T', tokens: [], members: [], models: [] }
const answer = { choices: [{ message: { content: JSON.stringify({ routing: [{ model: 'sonnet', point: 0.9 }, { model: 'haiku', point: 0.1 }] }) } }] }

beforeEach(() => {
  resetRoutingMemoryForTests(); resetConversationCache()
  const { instances, connections } = splitModelsIntoInstancesConnections([haikuRouter, gptRouter, sonnet, haiku])
  vi.mocked(readConfig).mockImplementation((async (k: string) => k === 'connections' ? connections : k === 'instances' ? instances : k === 'routers' ? [router] : []) as never)
  vi.mocked(llmChat).mockResolvedValue(answer as never)
})
afterEach(() => { vi.clearAllMocks(); vi.useRealTimers() })

const HEADER = 'conv-1'
type Msgs = { role: string; content: unknown }[]
/** The conversation of a client: user inputs q1..qn with the answers between them. */
const history = (n: number): Msgs => Array.from({ length: n }, (_, i) => [
  { role: 'user', content: `question ${i + 1}` }, ...(i < n - 1 ? [{ role: 'assistant', content: `answer ${i + 1}` }] : []),
]).flat()

interface Run { request: any; turn: ConversationTurn | undefined; sent: any[]; emitted: { message: string; details?: any }[] }

/** One call of the policy as the pipeline makes it: turn read at ingress, policy, then the processor writes the entry. */
async function turn(messages: Msgs, over: { config?: Record<string, unknown>; conversationId?: string | undefined; ingress?: boolean; extra?: Record<string, unknown>; write?: boolean; auxiliary?: string } = {}): Promise<Run> {
  const request: any = { model: 'auto', messages, ...over.extra }
  const conversationId = 'conversationId' in over ? over.conversationId : HEADER
  const t = beginConversationTurn('r1', 'tok', conversationId, request)
  if (t && over.ingress !== false) attachConversationTurn(request, t)
  const emitted: Run['emitted'] = []
  const before = vi.mocked(llmChat).mock.calls.length
  await llmPolicy({
    request, candidates: [{ model: sonnet }, { model: haiku }], config: { routingModelId: 'router-haiku', memory: true, ...over.config },
    routerId: 'r1', token: { id: 'tok' }, conversationId, emit: (e: any) => emitted.push(e),
    ...(over.auxiliary ? { auxiliary: over.auxiliary } : {}),
  } as unknown as PolicyInput)
  const sent = vi.mocked(llmChat).mock.calls.slice(before).map(c => (c[0] as any).messages)
  const pending = t?.routingEntry
  if (t && pending && over.write !== false) { writeRoutingEntry(t, { ...pending.entry, model: 'sonnet' }, pending.memoryCount); pending.written = true }
  return { request, turn: t, sent: sent.at(-1) ?? [], emitted }
}
const memoryTrace = (r: Run) => r.emitted.find(e => e.message === 'llm-policy:memory')?.details
const text = (content: unknown): string => typeof content === 'string' ? content : (content as any[]).map(b => b.text).join('\n\n')
const markers = (v: unknown) => JSON.stringify(v).split('"cache_control"').length - 1

describe('llm policy routing memory (ROUT-1407)', () => {
  it('first turn is new; the next turn continues with the first as a user/assistant pair', async () => {
    const first = await turn(history(1))
    expect(memoryTrace(first)).toEqual({ state: 'new', entries: 0, turn: 1 })
    const second = await turn(history(2))
    expect(memoryTrace(second)).toEqual({ state: 'continued', entries: 1, turn: 2 })
    expect(second.sent.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(second.sent[2].content).toBe('{"chosen":"sonnet"}')
  })

  it('logged entry equals the final message of its turn without block C, byte for byte', async () => {
    for (const config of [{ routingModelId: 'router-haiku' }, { routingModelId: 'router-gpt' }]) {
      resetRoutingMemoryForTests(); resetConversationCache()
      const one = await turn(history(1), { config })
      const two = await turn(history(2), { config })
      const finalOne = text(one.sent.at(-1).content)
      const loggedOne = text(two.sent[1].content)
      // C (state and tail) is only in the final message: what was logged is its beginning.
      expect(finalOne.startsWith(loggedOne)).toBe(true)
      expect(finalOne.slice(loggedOne.length)).toMatch(/^\n\nAnalyze the task type[\s\S]*Respond ONLY/)
      expect(loggedOne).toBe('<request_to_route turn="1">\nquestion 1\n</request_to_route>')
      expect(text(two.sent.at(-1).content)).toContain('<request_to_route turn="2">\nquestion 2\n</request_to_route>')
    }
  })

  it('turn N+1 messages start with the messages of turn N up to the last recorded assistant', async () => {
    const turns: Run[] = []
    for (let n = 1; n <= 4; n++) turns.push(await turn(history(n), { config: { memoryCount: 10 } }))
    for (let n = 1; n < 4; n++) {
      const prev = turns[n - 1]!.sent, next = turns[n]!.sent
      // Everything the previous call sent except its final message is a prefix of the next call; the final one is now logged without C.
      expect(next.slice(0, prev.length - 1)).toEqual(prev.slice(0, -1))
      expect(next[prev.length - 1].role).toBe('user')
      expect(next[prev.length]).toEqual({ role: 'assistant', content: '{"chosen":"sonnet"}' })
    }
  })

  it('a conversation without a user input has no identity: no register, the layout of a call without memory', async () => {
    const r = await turn([{ role: 'system', content: 'only a system' }])
    expect(memoryTrace(r)).toEqual({ state: 'no_identity' })
    expect(r.sent.map((m: any) => m.role)).toEqual(['system', 'user'])
    expect(r.turn).toBeUndefined()
  })

  it('a full register keeps floor(memoryCount / 2) turns and says compacted', async () => {
    const config = { memoryCount: 4 }
    for (let n = 1; n <= 4; n++) await turn(history(n), { config })
    const r = await turn(history(5), { config })
    expect(memoryTrace(r)).toEqual({ state: 'compacted', entries: 2, turn: 5 })
    expect(r.sent.filter((m: any) => m.role === 'assistant')).toHaveLength(2)
    expect(text(r.sent[1].content)).toContain('turn="3"')
  })

  it('expired or restarted: new', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await turn(history(1))
    vi.setSystemTime(Date.now() + 61 * 60_000)
    expect(memoryTrace(await turn(history(2)))?.state).toBe('new')
    vi.setSystemTime(Date.now() + 1000)
    resetRoutingMemoryForTests() // a restart
    expect(memoryTrace(await turn(history(3)))?.state).toBe('new')
  })

  it('a history the compactor rewrote is new', async () => {
    await turn(history(1)); await turn(history(2))
    const rewritten: Msgs = [{ role: 'user', content: 'summary of everything so far' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'question 3' }]
    expect(memoryTrace(await turn(rewritten))?.state).toBe('new')
  })

  it('an accessory request neither reads nor writes', async () => {
    await turn(history(1))
    const aux = await turn([{ role: 'user', content: 'write a title' }], { auxiliary: 'title' })
    expect(aux.emitted.some(e => e.message === 'llm-policy:memory')).toBe(false)
    expect(aux.sent.map((m: any) => m.role)).toEqual(['system', 'user'])
    expect(aux.turn?.routingEntry).toBeUndefined()
    expect(memoryTrace(await turn(history(2)))).toEqual({ state: 'continued', entries: 1, turn: 2 })
  })

  it('when every routing call fails there is no entry and the number is not reused by an entry', async () => {
    vi.mocked(llmChat).mockRejectedValue(new Error('down'))
    const request: any = { model: 'auto', messages: history(1) }
    const t = beginConversationTurn('r1', 'tok', HEADER, request)!
    attachConversationTurn(request, t)
    await expect(llmPolicy({ request, candidates: [{ model: sonnet }, { model: haiku }], config: { routingModelId: 'router-haiku', memory: true }, routerId: 'r1', conversationId: HEADER } as unknown as PolicyInput)).rejects.toBeInstanceOf(LlmPolicyUnavailableError)
    expect(t.routingEntry).toBeUndefined()
    vi.mocked(llmChat).mockResolvedValue(answer as never)
    expect(memoryTrace(await turn(history(1)))?.state).toBe('new')
  })

  it('an answer from a reserve adds the entry', async () => {
    vi.mocked(llmChat).mockImplementation((async (req: any) => { if (req.model === 'router-haiku') throw new Error('429'); return answer }) as never)
    const r = await turn(history(1), { config: { fallbackModelIds: ['router-gpt'] } })
    expect(r.turn?.routingEntry?.entry.blocks[0]).toContain('turn="1"')
    expect(memoryTrace(await turn(history(2), { config: { fallbackModelIds: ['router-gpt'] } }))?.entries).toBe(1)
  })

  it('two turns decided at the same time: two entries, different numbers, no error', async () => {
    await turn(history(1))
    const a: Msgs = [...history(2).slice(0, -1), { role: 'user', content: 'branch a' }]
    const b: Msgs = [...history(2).slice(0, -1), { role: 'user', content: 'branch b' }]
    const reqs = [a, b].map(messages => { const request: any = { model: 'auto', messages }; const t = beginConversationTurn('r1', 'tok', HEADER, request)!; attachConversationTurn(request, t); return { request, t } })
    await Promise.all(reqs.map(({ request }) => llmPolicy({ request, candidates: [{ model: sonnet }, { model: haiku }], config: { routingModelId: 'router-haiku', memory: true }, routerId: 'r1', token: { id: 'tok' }, conversationId: HEADER } as unknown as PolicyInput)))
    const nums = reqs.map(({ t }) => t.routingEntry!.entry.turn)
    expect(new Set(nums).size).toBe(2)
    for (const { t } of reqs) writeRoutingEntry(t, { ...t.routingEntry!.entry, model: 'sonnet' }, 5)
    // The conversation goes on from the branch that finished last; it finds the first turn and both branches.
    const next = await turn([...b, { role: 'assistant', content: 'x' }, { role: 'user', content: 'next' }])
    expect(memoryTrace(next)?.entries).toBe(3)
  })

  it('route_preview and simulations (no ingress) read, never write and never reserve a number', async () => {
    await turn(history(1))
    const sim = await turn(history(2), { ingress: false })
    expect(memoryTrace(sim)).toEqual({ state: 'continued', entries: 1, turn: 2 })
    expect(sim.turn?.routingEntry).toBeUndefined()
    const real = await turn(history(2))
    expect(memoryTrace(real)?.turn).toBe(2)
  })

  it('a tool-loop round of a registered turn repeats its blocks and adds nothing', async () => {
    await turn(history(1))
    const first = await turn(history(2))
    const round: Msgs = [...history(2), { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'f', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'result text' }] }]
    const r = await turn(round)
    expect(memoryTrace(r)).toEqual({ state: 'continued', entries: 1, turn: 2 })
    expect(r.turn?.routingEntry).toBeUndefined()
    expect(text(r.sent.at(-1).content).startsWith(text(first.sent.at(-1).content).split('\n\nAnalyze')[0]!)).toBe(true)
    expect(JSON.stringify(r.sent)).not.toContain('result text')
  })

  it('B is the end of the request, 1000 characters, without system reminders', async () => {
    const long = `${'x'.repeat(1500)}THE END`
    const r = await turn([{ role: 'user', content: [{ type: 'text', text: '<system-reminder>hidden</system-reminder>' }, { type: 'text', text: long }] }])
    const b = text(r.sent.at(-1).content)
    expect(b).toContain('[truncated]\n')
    expect(b).toContain('THE END')
    expect(b).not.toContain('hidden')
    expect(b.match(/x+/)![0].length).toBe(1000 - 'THE END'.length)
  })

  describe('shape of the messages', () => {
    const systems: [string, Record<string, unknown>][] = [
      ['missing', {}], ['empty', { system: '' }], ['spaces only', { system: '  \n ' }], ['empty text block', { system: [{ type: 'text', text: '' }] }],
    ]
    it.each(systems)('no empty block with a %s system prompt', async (_n, extra) => {
      await turn(history(1), { extra, config: { memoryCacheTtl: '5m' } })
      const r = await turn(history(2), { extra, config: { memoryCacheTtl: '5m' } })
      expect(r.sent.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
      for (const m of r.sent.slice(1)) {
        const blocks = typeof m.content === 'string' ? [m.content] : m.content.map((b: any) => b.text)
        for (const t of blocks) expect(t.trim()).not.toBe('')
      }
      expect(JSON.stringify(r.sent)).not.toContain('<system_prompt>')
    })

    it('the client system prompt is its own first message, the same for every turn', async () => {
      const extra = { system: 'You are a coding agent.' }
      const a = await turn(history(1), { extra }); const b = await turn(history(2), { extra })
      expect(text(a.sent[1].content)).toBe('<system_prompt>\nYou are a coding agent.\n</system_prompt>')
      expect(b.sent[1]).toEqual(a.sent[1])
    })

    const marks = async (config: Record<string, unknown>, router = 'router-haiku') => {
      const extra = { system: 'You are a coding agent.' }
      const c = { routingModelId: router, ...config }
      await turn(history(1), { extra, config: c }); await turn(history(2), { extra, config: c })
      return (await turn(history(3), { extra, config: c })).sent
    }

    it.each([[{}], [{ memoryCacheTtl: 'off' }]])('without a memory cache ttl (%j) only the system prompt carries the marker, as before', async (config) => {
      const sent = await marks(config)
      expect(markers(sent)).toBe(1)
      expect(sent[1].content[0].cache_control).toEqual({ type: 'ephemeral' })
      expect(sent.filter((m: any) => m.role === 'assistant').every((m: any) => typeof m.content === 'string')).toBe(true)
    })

    it('5m: one more marker, only on the last recorded assistant', async () => {
      const sent = await marks({ memoryCacheTtl: '5m' })
      expect(markers(sent)).toBe(2)
      const assistants = sent.filter((m: any) => m.role === 'assistant')
      expect(typeof assistants[0].content).toBe('string')
      expect(assistants[1].content).toEqual([{ type: 'text', text: '{"chosen":"sonnet"}', cache_control: { type: 'ephemeral' } }])
    })

    it('1h: the marker of the register and the one of the system prompt both ask for one hour', async () => {
      const sent = await marks({ memoryCacheTtl: '1h' })
      expect(markers(sent)).toBe(2)
      expect(sent[1].content[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
      expect(sent.filter((m: any) => m.role === 'assistant').at(-1).content[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
    })

    it('non-anthropic routing model: strings only and no cache_control', async () => {
      const sent = await marks({ memoryCacheTtl: '1h' }, 'router-gpt')
      expect(markers(sent)).toBe(0)
      expect(sent.every((m: any) => typeof m.content === 'string')).toBe(true)
    })

    it('a chain with an anthropic main model and an openai reserve: each gets its own shape of the same text', async () => {
      const extra = { system: 'You are a coding agent.' }
      const config = { memoryCacheTtl: '1h', fallbackModelIds: ['router-gpt'] }
      await turn(history(1), { extra, config }); await turn(history(2), { extra, config })
      vi.mocked(llmChat).mockImplementation((async (req: any) => { if (req.model === 'router-haiku') throw new Error('429'); return answer }) as never)
      const before = vi.mocked(llmChat).mock.calls.length
      await turn(history(3), { extra, config })
      const [main, reserve] = vi.mocked(llmChat).mock.calls.slice(before).map(c => (c[0] as any).messages)
      expect(markers(main)).toBe(2)
      expect(markers(reserve)).toBe(0)
      expect(reserve.every((m: any) => typeof m.content === 'string')).toBe(true)
      expect(main.map((m: any) => text(m.content))).toEqual(reserve.map((m: any) => text(m.content)))
    })
  })

  it('the trace carries counts and numbers, never request text', async () => {
    await turn(history(1))
    const r = await turn(history(2))
    expect(JSON.stringify(r.emitted.filter(e => e.message.startsWith('llm-policy:memory')))).not.toMatch(/question/)
  })

  describe('lanes and identity', () => {
    const lanes: [string, (n: number) => Msgs, Record<string, unknown>][] = [
      ['openai', n => [{ role: 'system', content: 'You are a coding agent.' }, ...history(n)], {}],
      ['anthropic', n => history(n).map(m => ({ ...m, content: [{ type: 'text', text: m.content as string }] })), { system: [{ type: 'text', text: 'You are a coding agent.' }] }],
    ]
    it.each(lanes.flatMap(l => [[...l, HEADER], [...l, undefined]] as const))('memory works on the %s lane with header %s', async (_lane, mk, extra, conversationId) => {
      const first = await turn(mk(1), { extra, conversationId })
      const second = await turn(mk(2), { extra, conversationId })
      expect(memoryTrace(first)?.state).toBe('new')
      expect(memoryTrace(second)).toEqual({ state: 'continued', entries: 1, turn: 2 })
      expect(text(second.sent[1].content)).toContain('<system_prompt>\nYou are a coding agent.')
      expect(text(second.sent[2].content)).toContain('turn="1"')
    })
  })

  it('memory off (the default): the layout of a call without a register', async () => {
    const r = await turn(history(2), { config: { memory: false } })
    expect(r.emitted.some(e => e.message === 'llm-policy:memory')).toBe(false)
    expect(r.sent.map((m: any) => m.role)).toEqual(['system', 'user'])
    expect(r.turn?.routingEntry).toBeUndefined()
  })
})

describe('llm policy routing memory on the call context (ROUT-1301)', () => {
  const ctxOf = () => vi.mocked(llmChat).mock.calls.at(-1)![2] as { routingMemory?: unknown }

  it('new, continued, compacted: turn and the logged entries sent with the call', async () => {
    const config = { memoryCount: 4 }
    await turn(history(1), { config })
    expect(ctxOf().routingMemory).toEqual({ turn: 1, loggedTurns: 0, state: 'new' })
    await turn(history(2), { config })
    expect(ctxOf().routingMemory).toEqual({ turn: 2, loggedTurns: 1, state: 'continued' })
    for (let n = 3; n <= 4; n++) await turn(history(n), { config })
    await turn(history(5), { config })
    expect(ctxOf().routingMemory).toEqual({ turn: 5, loggedTurns: 2, state: 'compacted' })
  })

  it('a tool-loop round repeats the turn: same number, continued', async () => {
    await turn(history(1))
    await turn(history(2))
    const round = await turn([...history(2), { role: 'assistant', content: 'calling', tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }] } as never, { role: 'tool', content: 'result', tool_call_id: 't1' } as never])
    expect(round.turn).toBeDefined()
    expect(ctxOf().routingMemory).toEqual({ turn: 2, loggedTurns: 1, state: 'continued' })
  })

  it('no identity: zeros and the state that says why there is no register', async () => {
    await turn([{ role: 'system', content: 'only a system' }])
    expect(ctxOf().routingMemory).toEqual({ turn: 0, loggedTurns: 0, state: 'no_identity' })
  })

  it('absent with memory off and on an accessory request', async () => {
    await turn(history(2), { config: { memory: false } })
    expect(ctxOf()).not.toHaveProperty('routingMemory')
    await turn(history(2), { auxiliary: 'title' })
    expect(ctxOf()).not.toHaveProperty('routingMemory')
  })
})

describe('llm policy routing memory outcomes (ROUT-1408)', () => {
  const firstBlock = (r: Run) => text(r.sent.at(-1).content)
  it('turn 2 decided before 1 closed has no block A; turn 3 reports turn 1, and its register keeps the entry of turn 2 byte for byte', async () => {
    const one = await turn(history(1))
    const two = await turn(history(2))
    expect(firstBlock(two)).not.toContain('<outcomes>')
    recordRoutingOutcome(one.turn!, 'ok')
    const three = await turn(history(3), { config: { memoryCount: 10 } })
    expect(firstBlock(three)).toContain('<outcomes>\nturn 1: ok\n</outcomes>')
    expect(firstBlock(three).match(/<outcomes>/g)).toHaveLength(1)
    // The entry of turn 2 in the register of turn 3 is what turn 2 sent, up to its tail (block C).
    const sentTwo = firstBlock(two), loggedTwo = text(three.sent[3].content)
    expect(sentTwo.startsWith(loggedTwo)).toBe(true)
    expect(loggedTwo).not.toContain('turn 1: ok')
    // Turn 1 is reported once: turn 4 does not repeat it.
    const four = await turn(history(4), { config: { memoryCount: 10 } })
    expect(firstBlock(four)).not.toContain('turn 1: ok')
  })

  it('a tool-loop round of the turn repeats its blocks, outcomes included', async () => {
    const one = await turn(history(1))
    recordRoutingOutcome(one.turn!, 'error 500')
    const two = await turn(history(2))
    const round = await turn([...history(2), { role: 'assistant', content: 'call' }, { role: 'tool', content: 'result' }])
    expect(firstBlock(two)).toContain('turn 1: error 500')
    expect(firstBlock(round)).toContain('turn 1: error 500')
  })
})
