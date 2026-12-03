import { describe, it, expect, vi } from 'vitest'
import {
  addRoutingDecision,
  getRoutingHistory,
  isToolLoopContinuation,
  rememberToolLoopModel,
  recallToolLoopModel,
} from './routingMemoryStore.js'

describe('routingMemoryStore', () => {
  it('returns empty array when no decisions exist', () => {
    const history = getRoutingHistory('proj-new', 'conv-new', 5)
    expect(history).toEqual([])
  })

  it('stores and retrieves routing decisions', () => {
    addRoutingDecision('proj1', 'conv1', 'model-a')
    addRoutingDecision('proj1', 'conv1', 'model-b')
    const history = getRoutingHistory('proj1', 'conv1', 10)
    expect(history).toHaveLength(2)
    expect(history[0]!.model).toBe('model-a')
    expect(history[1]!.model).toBe('model-b')
  })

  it('respects count parameter and returns last N entries', () => {
    addRoutingDecision('proj2', 'conv2', 'ma')
    addRoutingDecision('proj2', 'conv2', 'mb')
    addRoutingDecision('proj2', 'conv2', 'mc')
    const history = getRoutingHistory('proj2', 'conv2', 2)
    expect(history).toHaveLength(2)
    expect(history[0]!.model).toBe('mb')
    expect(history[1]!.model).toBe('mc')
  })

  it('isolates by router:conversation key', () => {
    addRoutingDecision('proj3', 'convA', 'x')
    addRoutingDecision('proj3', 'convB', 'y')
    expect(getRoutingHistory('proj3', 'convA', 5)).toHaveLength(1)
    expect(getRoutingHistory('proj3', 'convB', 5)).toHaveLength(1)
    expect(getRoutingHistory('proj3', 'convA', 5)[0]!.model).toBe('x')
  })

  it('caps entries per conversation at MAX_ENTRIES_PER_CONV (50)', () => {
    for (let i = 0; i < 55; i++) {
      addRoutingDecision('proj4', 'conv4', `model-${i}`)
    }
    const history = getRoutingHistory('proj4', 'conv4', 100)
    expect(history.length).toBeLessThanOrEqual(50)
  })

  it('stores timestamp with each decision', () => {
    const before = Date.now()
    addRoutingDecision('proj5', 'conv5', 'model-ts')
    const after = Date.now()
    const history = getRoutingHistory('proj5', 'conv5', 1)
    expect(history[0]!.ts).toBeGreaterThanOrEqual(before)
    expect(history[0]!.ts).toBeLessThanOrEqual(after)
  })

  it('removes conversation key when all entries are older than MAX_AGE_MS (line 21)', () => {
    let mockTime = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => mockTime)

    addRoutingDecision('proj-stale', 'conv-stale', 'model-old')
    // Advance past 1-hour TTL
    mockTime += 2 * 60 * 60 * 1_000
    // Trigger cleanup by adding a new entry to a different conversation
    addRoutingDecision('proj-stale', 'conv-new', 'model-new')

    // The stale conversation should be gone
    expect(getRoutingHistory('proj-stale', 'conv-stale', 5)).toHaveLength(0)
    expect(getRoutingHistory('proj-stale', 'conv-new', 5)).toHaveLength(1)

    vi.restoreAllMocks()
  })
})

// ── keepModelInToolLoop: the tool-loop pin (ROUT-1072) ──
// The Anthropic lane sends tool results as user turns and the client moves its cache_control
// marker from round to round; the pin must hold in both wire shapes.

const req = (messages: unknown[]) => ({ model: 'x', messages }) as unknown as Parameters<typeof isToolLoopContinuation>[0]

// OpenAI wire shape: a tool result is a `tool` message.
const openAiFirst = req([{ role: 'user', content: 'find it' }])
const openAiLoop = req([
  { role: 'user', content: 'find it' },
  { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'search', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 't1', content: 'result' },
])

// Anthropic Messages shape: a tool result is a user turn with tool_result blocks.
const anthropicFirst = req([{ role: 'user', content: [{ type: 'text', text: 'find it' }] }])
const anthropicRound2 = req([
  { role: 'user', content: [{ type: 'text', text: 'find it' }] },
  { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'search', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'result' }] },
])
const anthropicRound3 = req([
  { role: 'user', content: [{ type: 'text', text: 'find it' }] },
  { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'search', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'result' }] },
  { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'search', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'more' }] },
])

describe('tool-loop pin (keepModelInToolLoop)', () => {
  it('recognises an OpenAI tool message and an Anthropic tool_result turn as a continuation', () => {
    expect(isToolLoopContinuation(openAiLoop)).toBe(true)
    expect(isToolLoopContinuation(anthropicRound2)).toBe(true)
    expect(isToolLoopContinuation(openAiFirst)).toBe(false)
    expect(isToolLoopContinuation(anthropicFirst)).toBe(false)
    expect(isToolLoopContinuation(req([{ role: 'user', content: 'tool_result' }]))).toBe(false)
  })

  it('keeps the first-round model for every OpenAI round of the turn', () => {
    rememberToolLoopModel('r-oai', undefined, openAiFirst, 'm-a')
    expect(recallToolLoopModel('r-oai', undefined, openAiLoop)).toBe('m-a')
  })

  it('keeps the first-round model for every Anthropic round of the turn', () => {
    rememberToolLoopModel('r-anth', undefined, anthropicFirst, 'm-a')
    expect(recallToolLoopModel('r-anth', undefined, anthropicRound2)).toBe('m-a')
    expect(recallToolLoopModel('r-anth', undefined, anthropicRound3)).toBe('m-a')
  })

  it('keeps the turn when the client moves its cache_control marker between rounds', () => {
    const marked = req([{ role: 'user', content: [{ type: 'text', text: 'find it', cache_control: { type: 'ephemeral' } }] }])
    const moved = req([
      { role: 'user', content: [{ type: 'text', text: 'find it' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'search', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'result', cache_control: { type: 'ephemeral' } }] },
    ])
    rememberToolLoopModel('r-marker', undefined, marked, 'm-a')
    expect(recallToolLoopModel('r-marker', undefined, moved)).toBe('m-a')
  })

  it('does not share a remembered model across routers or tokens', () => {
    rememberToolLoopModel('r-scope', 'tok-1', anthropicFirst, 'm-a')
    expect(recallToolLoopModel('r-scope', 'tok-2', anthropicRound2)).toBeUndefined()
    expect(recallToolLoopModel('r-other', 'tok-1', anthropicRound2)).toBeUndefined()
  })
})
