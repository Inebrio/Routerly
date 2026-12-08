import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { CONFIG_PATHS } from '../../lib/paths.js'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({
  isAllowed: vi.fn(),
  getViolatedLimits: vi.fn(),
  getLimitUsageSnapshot: vi.fn(),
}))

import { routeRequest } from './router.js'
import { rememberToolLoopModel, recallToolLoopModel, isToolLoopContinuation, toolLoopState, toolLoopTask } from './routingMemoryStore.js'
import { readConfig } from '../config/loader.js'
import { isAllowed, getViolatedLimits } from '../budget/budget.js'
import { responsesToChatRequest } from '../provider/responses-compat.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ModelConfig, RouterConfig } from '@routerly/shared'

afterEach(() => { vi.clearAllMocks() })

const model = (id: string): ModelConfig => ({
  id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1',
  cost: { inputPerMillion: 1, outputPerMillion: 3 }, contextWindow: 128_000,
})

function setup(models: ModelConfig[]): void {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  vi.mocked(readConfig).mockImplementation(async (key: string) => {
    if (key === 'connections') return connections as never
    if (key === 'instances') return instances as never
    return [] as never
  })
  vi.mocked(isAllowed).mockResolvedValue(true)
  vi.mocked(getViolatedLimits).mockResolvedValue([])
}

const router = (id: string): RouterConfig => ({
  id, name: id, tokens: [], members: [], keepModelInToolLoop: true,
  models: ['openai/a', 'openai/b', 'openai/c'].map(modelId => ({ modelId })),
  policies: [{ type: 'cheapest', enabled: true, config: {} }],
})

const pinnedNote = (res: { trace: { details?: unknown }[] }) =>
  res.trace.some(t => (t.details as { note?: string } | undefined)?.note === 'tool_loop_model_kept')

// ── Anthropic /v1/messages: the body as the client sends it (system apart, content blocks) ──
const CACHE = { type: 'ephemeral' }
const anthropicTurn = (reminder: string) => ({
  model: 'claude-x',
  max_tokens: 1024,
  system: [{ type: 'text', text: 'You are a coding agent.', cache_control: CACHE }],
  tools: [{ name: 'search', description: 'search', input_schema: { type: 'object' } }],
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: `<system-reminder>${reminder}</system-reminder>` },
      { type: 'text', text: 'search the web for routing' },
    ],
  }],
})
const toolUse = (id: string) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'search', input: { q: 'x' } }] })
const toolResult = (id: string, withCache: boolean) => ({
  role: 'user',
  content: [{ type: 'tool_result', tool_use_id: id, content: 'result', ...(withCache ? { cache_control: CACHE } : {}) }],
})

// ── Chat completions ─────────────────────────────────────────────────────────
const chatTurn = { model: 'x', messages: [{ role: 'user', content: 'search the web for routing' }] }
const chatRound = (ids: string[]) => ({
  model: 'x',
  messages: [
    ...chatTurn.messages,
    ...ids.flatMap(id => [
      { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'search', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: id, content: 'result' },
    ]),
  ],
})

// ── Responses: converted to chat before routing (responses-compat.ts) ───────
const responsesRound = (callIds: string[]) => responsesToChatRequest({
  model: 'x',
  input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'search the web for routing' }] },
    ...callIds.flatMap(id => [
      { type: 'function_call', call_id: id, name: 'search', arguments: '{}' },
      { type: 'function_call_output', call_id: id, output: 'result' },
    ]),
  ],
} as never)

describe('tool-loop continuation detection (ROUT-1030)', () => {
  it('recognises a tool result on every lane', () => {
    expect(isToolLoopContinuation({ messages: [{ role: 'user', content: 'hi' }, { role: 'tool', content: 'r' }] })).toBe(true)
    expect(isToolLoopContinuation(anthropicRoundBody(['t1']))).toBe(true)
    expect(isToolLoopContinuation(responsesRound(['c1']))).toBe(true)
  })

  it('a first round and a trailing assistant message are not continuations', () => {
    expect(isToolLoopContinuation(anthropicTurn('r'))).toBe(false)
    expect(isToolLoopContinuation({ messages: [...anthropicTurn('r').messages, toolUse('t1')] } as never)).toBe(false)
  })

  it('new text after a tool result, in the same message or a later one, is part of the loop (ROUT-1074)', () => {
    // Same message: text next to the tool_result (an injected note) keeps the round in the turn.
    expect(isToolLoopContinuation({ messages: [...anthropicTurn('r').messages, toolUse('t1'), { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 't1', content: 'r' }, { type: 'text', text: 'now summarise it' },
    ] }] } as never)).toBe(true)
    // A later user message with no assistant answer in between: the same segment, the same turn.
    expect(isToolLoopContinuation({ messages: [...anthropicTurn('r').messages, toolUse('t1'), toolResult('t1', false),
      { role: 'user', content: [{ type: 'text', text: 'and now summarise it' }] }] } as never)).toBe(true)
  })

  it('the anchor of a text-plus-result round is the turn start, not the text (ROUT-1074)', () => {
    const t0 = anthropicTurn('r')
    const withText = { messages: [...t0.messages, toolUse('t1'), { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 't1', content: 'r' }, { type: 'text', text: 'note from the client' },
    ] }] } as never
    const plain = { messages: [...t0.messages, toolUse('t1'), toolResult('t1', false)] } as never
    expect(toolLoopState(withText, 'r', undefined).key).toBe(toolLoopState(plain, 'r', undefined).key)
    expect(toolLoopState(withText, 'r', undefined).key).toBeDefined()
  })

  it('several tool results in one user message keep the same model for the turn (ROUT-1074)', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const r = router('multi-result')
    const t0 = anthropicTurn('r')
    const round1 = { ...t0, messages: [...t0.messages, { role: 'assistant', content: [toolUse('t1').content[0], toolUse('t2').content[0]] }] }
    const round2 = { ...t0, messages: [...t0.messages, { role: 'assistant', content: [toolUse('t1').content[0], toolUse('t2').content[0]] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a' }, { type: 'tool_result', tool_use_id: 't2', content: 'b' }] }] }
    expect(isToolLoopContinuation(round2 as never)).toBe(true)
    await rememberToolLoopModel(r.id, undefined, round1 as never, 'openai/c')
    const res = await routeRequest(round2 as never, r)
    expect(res.models[0]!.model).toBe('openai/c')
    expect(pinnedNote(res)).toBe(true)
  })

  it('a reminder next to a tool result does not make a new turn', () => {
    const body = { messages: [...anthropicTurn('r').messages, toolUse('t1'), { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 't1', content: 'r' },
      { type: 'text', text: '<system-reminder>Plan mode is on</system-reminder>' },
    ] }] } as never
    expect(isToolLoopContinuation(body)).toBe(true)
  })
})

describe('keepModelInToolLoop across three rounds of one turn (ROUT-1030, AC1/AC2)', () => {
  it('Anthropic /v1/messages: the model of round 1 serves rounds 2 and 3, even when cache markers and reminders change', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const r = router('anth')
    const round1 = anthropicTurn('first reminder')
    await rememberToolLoopModel(r.id, undefined, round1 as never, 'openai/c')

    const round2 = { ...round1, messages: [...round1.messages, toolUse('t1'), toolResult('t1', true)] }
    const res2 = await routeRequest(round2 as never, r)
    expect(res2.models[0]!.model).toBe('openai/c')
    expect(pinnedNote(res2)).toBe(true)

    // Claude Code moves cache_control and changes the reminder on every request.
    const round3 = {
      ...anthropicTurn('a different reminder, added later'),
      messages: [...anthropicTurn('a different reminder, added later').messages, toolUse('t1'), toolResult('t1', false), toolUse('t2'), toolResult('t2', true)],
    }
    const res3 = await routeRequest(round3 as never, r)
    expect(res3.models[0]!.model).toBe('openai/c')
    expect(pinnedNote(res3)).toBe(true)
  })

  it('chat completions: the same model serves all three rounds', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const r = router('chat')
    await rememberToolLoopModel(r.id, undefined, chatRound([]) as never, 'openai/c')
    for (const ids of [['t1'], ['t1', 't2']]) {
      const res = await routeRequest(chatRound(ids) as never, r)
      expect(res.models[0]!.model).toBe('openai/c')
      expect(pinnedNote(res)).toBe(true)
    }
  })

  it('responses: the converted body is pinned the same way', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const r = router('resp')
    await rememberToolLoopModel(r.id, undefined, responsesRound([]) as never, 'openai/c')
    const res = await routeRequest(responsesRound(['c1', 'c2']) as never, r)
    expect(res.models[0]!.model).toBe('openai/c')
    expect(pinnedNote(res)).toBe(true)
  })

  it('a new turn on the same conversation is routed again', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const r = router('newturn')
    await rememberToolLoopModel(r.id, undefined, anthropicTurn('r') as never, 'openai/c')
    const next = { ...anthropicTurn('r'), messages: [...anthropicTurn('r').messages, toolUse('t1'), toolResult('t1', false), { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, { role: 'user', content: [{ type: 'text', text: 'and now something else' }] }] }
    expect(await recallToolLoopModel(r.id, undefined, next as never)).toBeUndefined()
  })

  it('two tokens of the same router do not share a pin', async () => {
    await rememberToolLoopModel('shared', 'tok-a', anthropicTurn('r') as never, 'openai/c')
    expect(await recallToolLoopModel('shared', 'tok-b', anthropicTurn('r') as never)).toBeUndefined()
    expect(await recallToolLoopModel('shared', 'tok-a', anthropicTurn('r') as never)).toBe('openai/c')
  })
})

// ── Claude Code from the second turn on (ROUT-1052) ──
// Captured from Claude Code 2.1.334: the newest user message is one text block carrying `cache_control`
// on the first request of the turn, and a plain string once the marker has moved to the tool result.
const laterTurn = (opening: unknown, tail: unknown[]) => ({
  ...anthropicTurn('r'),
  messages: [
    ...anthropicTurn('r').messages, { role: 'system', content: 'Environment notes.' },
    { role: 'assistant', content: [{ type: 'text', text: 'All done.' }] },
    { role: 'user', content: opening },
    ...tail,
  ],
}) as never
const asBlock = [{ type: 'text', text: 'and now once more', cache_control: CACHE }]
const asString = 'and now once more'

describe('a client that moves between block and string content (ROUT-1052)', () => {
  it('Claude Code second turn: the first tool step keeps the model that opened the turn', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const r = router('cc-turn2')
    await rememberToolLoopModel(r.id, undefined, laterTurn(asBlock, []), 'openai/c')
    const res = await routeRequest(laterTurn(asString, [toolUse('t1'), toolResult('t1', true)]), r)
    expect(res.models[0]!.model).toBe('openai/c')
    expect(pinnedNote(res)).toBe(true)
  })

  it('the same text is the same task in either form, in the history and in a tool result', () => {
    const key = (body: never) => toolLoopState(body, 'r', undefined).key
    expect(key(laterTurn(asBlock, []))).toBe(key(laterTurn(asString, [])))
    const history = (content: unknown) => ({ messages: [
      { role: 'user', content: 'start' }, toolUse('t1'),
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content }] },
      { role: 'assistant', content: 'done' }, { role: 'user', content: 'next' },
    ] }) as never
    expect(key(history('out'))).toBe(key(history([{ type: 'text', text: 'out' }])))
  })

  it('different text, or a block that says more than its text, is still another task', () => {
    const key = (content: unknown) => toolLoopState({ messages: [{ role: 'user', content }] } as never, 'r', undefined).key
    expect(key('one')).not.toBe(key('two'))
    expect(key('one')).not.toBe(key([{ type: 'text', text: 'one', citations: [{ cited_text: 'x' }] }]))
    expect(key('ab')).not.toBe(key([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]))
  })
})

// ── Task fingerprint on the trace (ROUT-1075) ──
const TASK = /^[0-9a-f]{12}$/
const taskOf = (res: { trace: { details?: unknown }[] }) =>
  res.trace.map(t => t.details as { note?: string; task?: string } | undefined).find(d => d?.note === 'tool_loop_model_kept')?.task

describe('tool-loop task fingerprint (ROUT-1075)', () => {
  it.each([
    ['chat completions', 'fp-chat', chatTurn, chatRound(['t1']), chatRound(['t1', 't2'])],
    ['messages, with a changing reminder', 'fp-msg', anthropicTurn('one'),
      { ...anthropicTurn('two'), messages: [...anthropicTurn('two').messages, toolUse('t1'), toolResult('t1', true)] },
      { ...anthropicTurn('three'), messages: [...anthropicTurn('three').messages, toolUse('t1'), toolResult('t1', false), toolUse('t2'), toolResult('t2', true)] }],
    ['responses', 'fp-resp', responsesRound([]), responsesRound(['c1']), responsesRound(['c1', 'c2'])],
  ])('%s: every pinned step of a task carries the same 12 hex digits', async (_name, id, first, second, third) => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const r = router(id as string)
    await rememberToolLoopModel(r.id, undefined, first as never, 'openai/c')
    const res2 = await routeRequest(second as never, r)
    const res3 = await routeRequest(third as never, r)
    expect(taskOf(res2)).toMatch(TASK)
    expect(taskOf(res3)).toBe(taskOf(res2))
  })

  it('two tasks have two fingerprints, and neither exposes the router or token id', () => {
    const one = toolLoopState(chatRound(['t1']) as never, 'router-secret', 'token-secret').key!
    const other = toolLoopState({ messages: [{ role: 'user', content: 'another task' }] } as never, 'router-secret', 'token-secret').key!
    expect(toolLoopTask(one)).toMatch(TASK)
    expect(toolLoopTask(one)).not.toBe(toolLoopTask(other))
    expect(toolLoopTask(one)).not.toContain('secret')
    expect(one.split(':').pop()!.startsWith(toolLoopTask(one))).toBe(true)
  })

  it('a released round without an anchor carries no fingerprint', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const emit = vi.fn()
    await routeRequest({ model: 'x', messages: [{ role: 'tool', tool_call_id: 't1', content: 'r' }] } as never, router('fp-none'), undefined, emit)
    const released = emit.mock.calls.map(c => c[0] as { message: string; details: object }).find(e => e.message === 'router:tool-loop')!
    expect(released.details).not.toHaveProperty('task')
  })
})

/** A round-2 Anthropic body (one tool call, result in a user message) for the continuation check. */
function anthropicRoundBody(ids: string[]) {
  const t = anthropicTurn('r')
  return { ...t, messages: [...t.messages, ...ids.flatMap(id => [toolUse(id), toolResult(id, false)])] } as never
}

// ── Memory on disk (ROUT-1074): survives a restart, expires one hour after its last use ──
describe('tool-loop memory on disk (ROUT-1074)', () => {
  const file = () => CONFIG_PATHS.toolLoop

  it('a remembered round is read back from data/tool-loop.json after a restart', async () => {
    const store = await import('./routingMemoryStore.js')
    const key = store.toolLoopState(anthropicTurn('r') as never, 'persist', undefined).key!
    await store.rememberToolLoopRound(key, { model: 'openai/c', call: { tier: 'high', source: 'router', desired: { effort: 'high' } } })
    const onDisk = JSON.parse(await readFile(file(), 'utf-8'))
    expect(onDisk.entries[key]).toMatchObject({ model: 'openai/c', call: { tier: 'high', desired: { effort: 'high' } } })

    store.resetToolLoopStoreForTests() // the process restarts: nothing is in memory any more
    await expect(store.recallToolLoopRound(key)).resolves.toMatchObject({ model: 'openai/c', call: { tier: 'high' } })
  })

  it('a turn remembered before the restart is pinned after it (routeRequest)', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const store = await import('./routingMemoryStore.js')
    const r = router('restart')
    await rememberToolLoopModel(r.id, undefined, anthropicTurn('r') as never, 'openai/c')
    store.resetToolLoopStoreForTests()
    const round2 = { ...anthropicTurn('r'), messages: [...anthropicTurn('r').messages, toolUse('t1'), toolResult('t1', false)] }
    const res = await routeRequest(round2 as never, r)
    expect(res.models[0]!.model).toBe('openai/c')
    expect(pinnedNote(res)).toBe(true)
  })

  it('an entry expires one hour after its last use, and a use slides the expiry', async () => {
    const store = await import('./routingMemoryStore.js')
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-03T10:00:00Z') })
    try {
      await store.rememberToolLoopRound('k-ttl', { model: 'm1', call: null })
      vi.setSystemTime(new Date('2026-12-03T10:50:00Z'))
      expect((await store.recallToolLoopRound('k-ttl'))?.model).toBe('m1') // slides to 11:50
      vi.setSystemTime(new Date('2026-12-03T11:40:00Z'))
      expect((await store.recallToolLoopRound('k-ttl'))?.model).toBe('m1') // still alive: 50 min after the last use
      vi.setSystemTime(new Date('2026-12-03T12:45:00Z'))
      expect(await store.recallToolLoopRound('k-ttl')).toBeUndefined()
      store.resetToolLoopStoreForTests()
      expect(await store.recallToolLoopRound('k-ttl')).toBeUndefined() // expired entries are not reloaded either
    } finally {
      vi.useRealTimers()
    }
  })

  it('a damaged file does not stop routing: the turn is routed again and the next write repairs it', async () => {
    const store = await import('./routingMemoryStore.js')
    await mkdir(dirname(file()), { recursive: true })
    await writeFile(file(), '{not json', 'utf-8')
    store.resetToolLoopStoreForTests()
    expect(await store.recallToolLoopRound('k-damaged')).toBeUndefined()
    await store.rememberToolLoopRound('k-damaged', { model: 'm2', call: null })
    store.resetToolLoopStoreForTests()
    expect((await store.recallToolLoopRound('k-damaged'))?.model).toBe('m2')
  })

  it('writes atomically: no temporary file is left in data/', async () => {
    const store = await import('./routingMemoryStore.js')
    await store.rememberToolLoopRound('k-atomic', { model: 'm3', call: null })
    const leftovers = (await readdir(dirname(file()))).filter(f => f.endsWith('.tmp'))
    expect(leftovers).toEqual([])
  })
})

// ── Release reasons (ROUT-1074): a continuation that is not pinned says why in the trace ──
describe('tool-loop release is traced (ROUT-1074)', () => {
  const releaseOf = (emit: ReturnType<typeof vi.fn>) => emit.mock.calls
    .map(c => c[0] as { message: string; details: { note?: string; reason?: string } })
    .find(e => e.message === 'router:tool-loop')?.details

  it('no remembered model: reason no_memory', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const emit = vi.fn()
    await routeRequest(anthropicRoundBody(['t1']) as never, router('rel-none'), undefined, emit)
    expect(releaseOf(emit)).toEqual({ note: 'released', reason: 'no_memory', task: expect.stringMatching(TASK) })
  })

  it('the remembered model is no longer eligible: reason not_eligible, with the model', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const emit = vi.fn()
    await rememberToolLoopModel('rel-gone2', undefined, anthropicTurn('r') as never, 'openai/zzz')
    await routeRequest(anthropicRoundBody(['t1']) as never, router('rel-gone2'), undefined, emit)
    expect(releaseOf(emit)).toEqual({ note: 'released', reason: 'not_eligible', model: 'openai/zzz', task: expect.stringMatching(TASK) })
  })

  it('a continuation without a turn anchor: reason no_anchor, and nothing is remembered', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const emit = vi.fn()
    const noUser = { model: 'x', messages: [{ role: 'tool', tool_call_id: 't1', content: 'r' }] } as never
    await routeRequest(noUser, router('rel-anchor'), undefined, emit)
    expect(releaseOf(emit)).toEqual({ note: 'released', reason: 'no_anchor' })
    expect(toolLoopState(noUser, 'rel-anchor', undefined).key).toBeUndefined()
  })

  it('a pinned round keeps no trace of a release', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const emit = vi.fn()
    await rememberToolLoopModel('rel-kept', undefined, anthropicTurn('r') as never, 'openai/c')
    const res = await routeRequest(anthropicRoundBody(['t1']) as never, router('rel-kept'), undefined, emit)
    expect(pinnedNote(res)).toBe(true)
    expect(releaseOf(emit)).toBeUndefined()
  })
})
