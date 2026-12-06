import { describe, it, expect } from 'vitest'
import { turnTaskId } from './routingMemoryStore.js'

const first = { messages: [{ role: 'user', content: 'read the file' }] }
const chatRound = { messages: [...first.messages, { role: 'assistant', content: null, tool_calls: [] }, { role: 'tool', content: 'data' }] }
const anthropicFirst = { messages: [{ role: 'user', content: [{ type: 'text', text: 'read the file', cache_control: { type: 'ephemeral' } }] }] }
const anthropicRound = {
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'read the file' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'data', cache_control: { type: 'ephemeral' } }] },
  ],
}

describe('turnTaskId (ROUT-1135)', () => {
  it('is the same for every round of a tool loop, on chat and on /v1/messages', () => {
    expect(turnTaskId('r', 't', chatRound)).toBe(turnTaskId('r', 't', first))
    expect(turnTaskId('r', 't', anthropicRound)).toBe(turnTaskId('r', 't', anthropicFirst))
  })

  it('changes with a new user message, another router or another caller', () => {
    const next = { messages: [...chatRound.messages, { role: 'assistant', content: 'done' }, { role: 'user', content: 'now delete it' }] }
    const id = turnTaskId('r', 't', first)
    expect(turnTaskId('r', 't', next)).not.toBe(id)
    expect(turnTaskId('other', 't', first)).not.toBe(id)
    expect(turnTaskId('r', 'other', first)).not.toBe(id)
  })

  it('is a short hash that carries no text', () => {
    expect(turnTaskId('r', undefined, first)).toMatch(/^[0-9a-f]{16}$/)
  })

  it('is absent without a user turn and never throws on a body not validated yet', () => {
    for (const body of [undefined, null, {}, { input: 'x' }, { messages: 'x' }, { messages: [null] }, { messages: [] }, { messages: [{ role: 'system', content: 's' }] }]) {
      expect(turnTaskId('r', 't', body)).toBeUndefined()
    }
  })
})
