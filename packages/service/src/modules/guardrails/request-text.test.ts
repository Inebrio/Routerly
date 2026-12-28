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

  const u = (content: unknown) => ({ role: 'user', content })
  const a = (content: unknown) => ({ role: 'assistant', content })
  const sys = { role: 'system', content: 'sys' }
  const image = [{ type: 'image_url', image_url: { url: 'u' } }]
  const call = { role: 'assistant', content: null, tool_calls: [{ function: { name: 'f', arguments: '{}' } }] }

  // What the model is answering is always read by the default scope.
  it.each<[string, unknown[], string[]]>([
    ['two model turns at the end', [u('ask'), a('Sure.'), a('Here:')], ['user:ask', 'assistant:Sure.', 'assistant:Here:']],
    ['a model turn and a system message', [u('ask'), a('Sure.'), sys], ['user:ask', 'assistant:Sure.', 'system:sys']],
    ['a model turn and an image', [u('old'), a('reply'), u('ask'), a('Sure.'), u(image)], ['user:ask']],
    ['a model turn and an empty tool result', [u('ask'), call, { role: 'tool', content: '' }], ['user:ask']],
    ['a tool result, then two model turns', [u('ask'), call, { role: 'tool', content: 'res' }, a('one'), a('two')], ['user:ask', 'tool:res', 'assistant:one', 'assistant:two']],
    ['an earlier exchange stays old', [u('old'), a('reply'), u('ask'), a('one'), a('two')], ['user:ask', 'assistant:one', 'assistant:two']],
  ])('%s', (_what, messages, expected) => {
    expect(lines({ messages })).toEqual(expected)
  })

  it('Responses: the outputs of calls the model ran itself are not new input from the client', () => {
    const ran = (output: string) => ({ type: 'mcp_call', arguments: '{}', output })
    expect(lines({ input: [u('ask'), ran('one'), ran('two')] })).toEqual(['user:ask', 'assistant:{}', 'tool:one', 'assistant:{}', 'tool:two'])
  })

  it('a system message after the user is part of the request', () => {
    expect(lines({ messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: 'bad' }] }))
      .toEqual(['user:hi', 'system:bad'])
  })

  // RLY-611: a tool result does not close the turn, so the question behind it is still read.
  const toolUse = a([{ type: 'tool_use', id: 't', name: 'f', input: {} }])
  const toolResult = (content: unknown) => u([{ type: 'tool_result', tool_use_id: 't', content }])
  const result = { role: 'tool', content: 'res' }
  const fnCall = { type: 'function_call', name: 'f', arguments: '{}' }
  const fnOut = { type: 'function_call_output', output: 'res' }
  it.each<[string, unknown, string[], string[]]>([
    ['Messages, with a note in the loop', { messages: [u('ask'), toolUse, toolResult('r1'), u('note'), toolUse, toolResult('r2')] },
      ['user:ask', 'user:note', 'tool:r2'], ['user:ask', 'user:note']],
    ['chat, with a note in the loop', { messages: [u('ask'), call, result, u('note'), call, result] },
      ['user:ask', 'user:note', 'tool:res'], ['user:ask', 'user:note']],
    ['Responses, with a note in the loop', { input: [u('ask'), fnCall, fnOut, u('note'), fnCall, fnOut] },
      ['user:ask', 'user:note', 'tool:res'], ['user:ask', 'user:note']],
    ['an image as the tool result', { messages: [u('ask'), toolUse, toolResult([{ type: 'image', source: { type: 'base64', data: 'AAAA' } }])] }, ['user:ask'], ['user:ask']],
    ['parallel results', { messages: [u('ask'), call, result, result] }, ['user:ask', 'tool:res', 'tool:res'], ['user:ask']],
    ['a final answer closes the turn', { messages: [u('old'), toolUse, toolResult('r1'), a('done'), u('go on')] }, ['user:go on'], ['user:go on']],
    ['a call the model ran itself, then an answer to it, closes the turn', { input: [u('old'), { type: 'mcp_call', arguments: '{}', output: 'o' }, u('go on')] }, ['user:go on'], ['user:go on']],
  ])('%s', (_what, body, byDefault, byUser) => {
    expect(lines(body)).toEqual(byDefault)
    expect(lines(body, 'user')).toEqual(byUser)
  })

  it('a chat tool round: the result is new and the question of the open turn is read too', () => {
    const body = { messages: [
      { role: 'user', content: 'ask' },
      { role: 'assistant', content: null, tool_calls: [{ function: { name: 'f', arguments: '{"a":1}' } }] },
      { role: 'tool', content: 'result' },
    ] }
    expect(lines(body)).toEqual(['user:ask', 'tool:result'])
    expect(lines(body, 'user')).toEqual(['user:ask'])
    expect(lines(body, 'conversation')).toEqual(['user:ask', 'assistant:{"a":1}', 'tool:result'])
    const segments = requestSegments(body)
    expect(includesLastUser(selectScope(segments), segments)).toBe(true)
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
    expect(lines(body)).toEqual(['system:top', 'user:old', 'tool:found', 'user:and then', 'user:doc'])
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
    expect(lines(body)).toEqual(['user:old', 'tool:out', 'system:dev'])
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
    ['an image', [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }]],
    ['a blank text', ' \n'],
  ])('`user` goes back to the last written user message past %s (RLY-608)', (_what, content) => {
    const messages = [{ role: 'user', content: 'hi' }, { role: 'user', content: [{ type: 'text', text: 'bye' }] }, { role: 'assistant', content: 'yo' }, { role: 'user', content }]
    expect(lines({ messages }, 'user')).toEqual(['user:bye'])
  })

  it('a tool result keeps the turn open even after a text of the model (RLY-611)', () => {
    const messages = [u('hi'), u('bye'), a('yo'), u([{ type: 'tool_result', tool_use_id: 'c1', content: '42' }])]
    expect(lines({ messages }, 'user')).toEqual(['user:hi', 'user:bye'])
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
