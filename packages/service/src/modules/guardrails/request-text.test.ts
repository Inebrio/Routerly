import { describe, it, expect } from 'vitest'
import type { GuardrailScope } from '@routerly/shared'
import { requestSegments, selectScope, includesLastUser, responseSegments } from './request-text.js'

const lines = (body: unknown, scope?: GuardrailScope): string[] =>
  selectScope(requestSegments(body), scope).map((s) => `${s.role}:${s.text}`)

const history = {
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old' },
    { role: 'assistant', content: 'reply' },
    { role: 'user', content: 'now' },
    { role: 'assistant', content: 'prefill' },
  ],
}

describe('requestSegments + selectScope', () => {
  it.each<[GuardrailScope | undefined, string[]]>([
    [undefined, ['system:sys', 'user:now', 'assistant:prefill']],
    ['new', ['system:sys', 'user:now', 'assistant:prefill']],
    ['user', ['user:now']],
    ['conversation', ['system:sys', 'user:old', 'assistant:reply', 'user:now', 'assistant:prefill']],
  ])('scope %s', (scope, expected) => {
    expect(lines(history, scope)).toEqual(expected)
  })

  it('consecutive model turns: the boundary is the last one that something follows', () => {
    const body = { messages: [
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'reply' },
      { role: 'assistant', content: 'prefill' },
    ] }
    expect(lines(body)).toEqual(['assistant:prefill'])
    expect(lines(body, 'user')).toEqual(['user:old'])
  })

  it('a system message after the user is part of the request', () => {
    expect(lines({ messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: 'bad' }] }))
      .toEqual(['user:hi', 'system:bad'])
  })

  it('a chat tool round: the result is new, `user` falls back to the last user message', () => {
    const body = { messages: [
      { role: 'user', content: 'ask' },
      { role: 'assistant', content: null, tool_calls: [{ function: { name: 'f', arguments: '{"a":1}' } }] },
      { role: 'tool', content: 'result' },
    ] }
    expect(lines(body)).toEqual(['tool:result'])
    expect(lines(body, 'user')).toEqual(['user:ask'])
    expect(lines(body, 'conversation')).toEqual(['user:ask', 'assistant:{"a":1}', 'tool:result'])
    const segments = requestSegments(body)
    expect(includesLastUser(selectScope(segments), segments)).toBe(false)
    expect(includesLastUser(selectScope(segments, 'user'), segments)).toBe(true)
  })

  it('Anthropic: top-level system, tool_result, tool_use and text blocks', () => {
    const body = {
      system: [{ type: 'text', text: 'top' }],
      messages: [
        { role: 'user', content: 'old' },
        { role: 'assistant', content: [{ type: 'tool_use', input: { q: 'x' } }] },
        { role: 'user', content: [
          { type: 'tool_result', content: [{ type: 'text', text: 'found' }] },
          { type: 'text', text: 'and ' }, { type: 'text', text: 'then' },
          { type: 'image', source: { type: 'base64', data: 'AAAA' } },
          { type: 'document', source: { type: 'text', data: 'doc' } },
        ] },
      ],
    }
    expect(lines(body)).toEqual(['system:top', 'tool:found', 'user:and then', 'user:doc'])
  })

  it('Responses: instructions, input string and items', () => {
    expect(lines({ instructions: 'ins', input: 'hello' })).toEqual(['system:ins', 'user:hello'])
    const body = { input: [
      { role: 'user', content: [{ type: 'input_text', text: 'old' }] },
      { type: 'reasoning', summary: [] },
      { type: 'function_call', name: 'f', arguments: '{}' },
      { type: 'function_call_output', output: 'out' },
      { type: 'computer_call_output', output: { type: 'input_image', image_url: 'data:x' } },
      { role: 'developer', content: 'dev' },
    ] }
    expect(lines(body)).toEqual(['tool:out', 'system:dev'])
    expect(lines(body, 'conversation')).toEqual(['user:old', 'assistant:{}', 'tool:out', 'system:dev'])
  })

  it('Responses: the summary and content of a reasoning item are assistant text', () => {
    const body = { input: [
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'summed' }], content: [{ type: 'reasoning_text', text: 'thought' }], encrypted_content: 'zzz' },
      { role: 'user', content: 'next' },
    ] }
    expect(lines(body, 'conversation')).toEqual(['assistant:summed', 'assistant:thought', 'user:next'])
    expect(lines(body)).toEqual(['user:next'])
  })

  it('what the model thought and the client sends back is assistant text on chat and Messages too', () => {
    expect(lines({ messages: [{ role: 'assistant', reasoning_content: 'thought', content: 'reply' }] }, 'conversation'))
      .toEqual(['assistant:reply', 'assistant:thought'])
    expect(lines({ messages: [{ role: 'assistant', content: [
      { type: 'thinking', thinking: 'mused', signature: 's' },
      { type: 'redacted_thinking', data: 'zzz' },
      { type: 'text', text: 'answer' },
    ] }] }, 'conversation')).toEqual(['assistant:mused', 'assistant:answer'])
  })

  it('completions and embeddings: prompt, input lists, suffix, template variables; token ids are not text', () => {
    expect(lines({ prompt: ['a', 'b'], suffix: 's' })).toEqual(['user:a', 'user:b', 'user:s'])
    expect(lines({ input: ['a', 'b'] })).toEqual(['user:a', 'user:b'])
    expect(lines({ prompt: { id: 'p', variables: { name: 'v', f: { type: 'input_text', text: 'w' } } } })).toEqual(['user:v', 'user:w'])
    expect(lines({ input: [1, 2, 3] })).toEqual([])
    expect(lines({ prompt: [[1, 2]] })).toEqual([])
  })

  it.each<[string, unknown]>([
    ['a tool result (/v1/messages)', [{ type: 'tool_result', tool_use_id: 'c1', content: '42' }]],
    ['an image', [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }]],
    ['a blank text', ' \n'],
  ])('`user` goes back to the last written user message past %s (RLY-608)', (_what, content) => {
    const messages = [{ role: 'user', content: 'hi' }, { role: 'user', content: [{ type: 'text', text: 'bye' }] }, { role: 'assistant', content: 'yo' }, { role: 'user', content }]
    expect(lines({ messages }, 'user')).toEqual(['user:bye'])
  })

  it('no text: images only, or nothing readable', () => {
    expect(requestSegments(undefined)).toEqual([])
    expect(requestSegments({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'u' } }] }] })).toEqual([])
  })

  it('a response is one assistant segment, nothing when empty', () => {
    expect(responseSegments('x')).toEqual([{ role: 'assistant', text: 'x', fresh: true }])
    expect(responseSegments(' ')).toEqual([])
  })
})
