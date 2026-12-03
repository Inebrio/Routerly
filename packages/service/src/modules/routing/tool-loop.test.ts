import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({
  isAllowed: vi.fn(),
  getViolatedLimits: vi.fn(),
  getLimitUsageSnapshot: vi.fn(),
}))

import { routeRequest } from './router.js'
import { rememberToolLoopModel, recallToolLoopModel, isToolLoopContinuation } from './routingMemoryStore.js'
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

  it('a first round, a new user text after a tool result, and a trailing assistant message are not continuations', () => {
    expect(isToolLoopContinuation(anthropicTurn('r'))).toBe(false)
    expect(isToolLoopContinuation({ messages: [...anthropicTurn('r').messages, toolUse('t1'), { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 't1', content: 'r' }, { type: 'text', text: 'now summarise it' },
    ] }] } as never)).toBe(false)
    expect(isToolLoopContinuation({ messages: [...anthropicTurn('r').messages, toolUse('t1')] } as never)).toBe(false)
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
    rememberToolLoopModel(r.id, undefined, round1 as never, 'openai/c')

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
    rememberToolLoopModel(r.id, undefined, chatRound([]) as never, 'openai/c')
    for (const ids of [['t1'], ['t1', 't2']]) {
      const res = await routeRequest(chatRound(ids) as never, r)
      expect(res.models[0]!.model).toBe('openai/c')
      expect(pinnedNote(res)).toBe(true)
    }
  })

  it('responses: the converted body is pinned the same way', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const r = router('resp')
    rememberToolLoopModel(r.id, undefined, responsesRound([]) as never, 'openai/c')
    const res = await routeRequest(responsesRound(['c1', 'c2']) as never, r)
    expect(res.models[0]!.model).toBe('openai/c')
    expect(pinnedNote(res)).toBe(true)
  })

  it('a new turn on the same conversation is routed again', async () => {
    setup([model('openai/a'), model('openai/b'), model('openai/c')])
    const r = router('newturn')
    rememberToolLoopModel(r.id, undefined, anthropicTurn('r') as never, 'openai/c')
    const next = { ...anthropicTurn('r'), messages: [...anthropicTurn('r').messages, toolUse('t1'), toolResult('t1', false), { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, { role: 'user', content: [{ type: 'text', text: 'and now something else' }] }] }
    expect(recallToolLoopModel(r.id, undefined, next as never)).toBeUndefined()
  })

  it('two tokens of the same router do not share a pin', () => {
    rememberToolLoopModel('shared', 'tok-a', anthropicTurn('r') as never, 'openai/c')
    expect(recallToolLoopModel('shared', 'tok-b', anthropicTurn('r') as never)).toBeUndefined()
    expect(recallToolLoopModel('shared', 'tok-a', anthropicTurn('r') as never)).toBe('openai/c')
  })
})

/** A round-2 Anthropic body (one tool call, result in a user message) for the continuation check. */
function anthropicRoundBody(ids: string[]) {
  const t = anthropicTurn('r')
  return { ...t, messages: [...t.messages, ...ids.flatMap(id => [toolUse(id), toolResult(id, false)])] } as never
}
