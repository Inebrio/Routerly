import { describe, it, expect } from 'vitest'
import { chatOutcome, messagesOutcome, StreamCallOutcome } from './call-outcome.js'

describe('chatOutcome', () => {
  it('text answer: the finish_reason and no tool calls', () => {
    expect(chatOutcome({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'hi' } }] })).toEqual({ stopReason: 'stop', toolCalls: 0 })
  })
  it('tool call answer: counts the tool_calls of the message', () => {
    const r = { choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'a' }, { id: 'b' }] } }] }
    expect(chatOutcome(r)).toEqual({ stopReason: 'tool_calls', toolCalls: 2 })
  })
  it('no choice: nothing is written', () => {
    expect(chatOutcome({})).toEqual({})
    expect(chatOutcome(undefined)).toEqual({})
  })
})

describe('messagesOutcome', () => {
  it('text answer: stop_reason and zero tool_use blocks', () => {
    expect(messagesOutcome({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'hi' }] })).toEqual({ stopReason: 'end_turn', toolCalls: 0 })
  })
  it('tool use answer: counts tool_use blocks', () => {
    expect(messagesOutcome({ stop_reason: 'tool_use', content: [{ type: 'text' }, { type: 'tool_use' }, { type: 'tool_use' }] })).toEqual({ stopReason: 'tool_use', toolCalls: 2 })
  })
  it('a null stop_reason is not written', () => {
    expect(messagesOutcome({ stop_reason: null, content: [] })).toEqual({ toolCalls: 0 })
  })
})

describe('StreamCallOutcome', () => {
  it('nothing before a chunk arrives', () => {
    expect(new StreamCallOutcome().facts()).toEqual({})
  })
  it('text stream: last finish_reason, no tools', () => {
    const s = new StreamCallOutcome()
    s.observe({ choices: [{ delta: { content: 'a' }, finish_reason: null }] })
    s.observe({ choices: [{ delta: {}, finish_reason: 'stop' }] })
    expect(s.facts()).toEqual({ stopReason: 'stop', toolCalls: 0 })
  })
  it('tool stream: counts distinct tool_call indexes across deltas', () => {
    const s = new StreamCallOutcome()
    s.observe({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'f', arguments: '' } }] }, finish_reason: null }] })
    s.observe({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"x"' } }] }, finish_reason: null }] })
    s.observe({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'b' }] }, finish_reason: null }] })
    s.observe({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
    expect(s.facts()).toEqual({ stopReason: 'tool_calls', toolCalls: 2 })
  })
})
