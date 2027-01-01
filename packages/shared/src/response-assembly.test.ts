import { describe, it, expect } from 'vitest'
import { createChunkRecorder, createResponseAssembler } from './response-assembly.js'

function assemble(events: unknown[]) {
  const a = createResponseAssembler()
  for (const e of events) a.push(e)
  return a.result()
}

const chunk = (delta: unknown, extra: Record<string, unknown> = {}, finish: string | null = null) =>
  ({ id: 'c1', object: 'chat.completion.chunk', created: 17, model: 'm', ...extra, choices: [{ index: 0, delta, finish_reason: finish }] })

describe('createResponseAssembler — OpenAI chunks', () => {
  it('rebuilds one chat.completion with the whole text, code and emoji, finish reason and usage', () => {
    const r = assemble([
      chunk({ role: 'assistant', content: '' }),
      chunk({ content: 'Ciao 👋 ecco:\n```js\n' }),
      chunk({ content: 'const a = 1\n```' }),
      chunk({}, {}, 'stop'),
      { id: 'c1', object: 'chat.completion.chunk', created: 17, model: 'm', choices: [], usage: { prompt_tokens: 3, completion_tokens: 9, total_tokens: 12 } },
    ])
    expect(r).toEqual({
      complete: true,
      response: {
        id: 'c1', object: 'chat.completion', created: 17, model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Ciao 👋 ecco:\n```js\nconst a = 1\n```' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 9, total_tokens: 12 },
      },
    })
  })

  it('joins several tool calls by index, arguments kept as the API string', () => {
    const r = assemble([
      chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'weather', arguments: '' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
      chunk({ tool_calls: [{ index: 1, id: 'b', type: 'function', function: { name: 'time', arguments: '{}' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"Roma"}' } }] }),
      chunk({}, {}, 'tool_calls'),
    ])
    const choice = (r.response!['choices'] as any[])[0]
    expect(choice.finish_reason).toBe('tool_calls')
    expect(choice.message.content).toBeNull()
    expect(choice.message.tool_calls).toEqual([
      { id: 'a', type: 'function', function: { name: 'weather', arguments: '{"city":"Roma"}' } },
      { id: 'b', type: 'function', function: { name: 'time', arguments: '{}' } },
    ])
  })

  it('keeps several choices apart, in index order, and joins thinking and refusal text', () => {
    const r = assemble([
      { object: 'chat.completion.chunk', choices: [{ index: 1, delta: { content: 'B' } }] },
      { object: 'chat.completion.chunk', choices: [{ index: 0, delta: { thinking: 'hm ', reasoning_content: 'r1' } }] },
      { object: 'chat.completion.chunk', choices: [{ index: 0, delta: { thinking: 'ok', reasoning_content: 'r2', refusal: 'no', content: 'A' }, finish_reason: 'stop' }] },
    ])
    const choices = r.response!['choices'] as any[]
    expect(choices.map((c) => c.index)).toEqual([0, 1])
    expect(choices[0].message).toEqual({ role: 'assistant', content: 'A', thinking: 'hm ok', reasoning_content: 'r1r2', refusal: 'no' })
    expect(r.complete).toBe(false) // choice 1 never said how it ended
  })

  it('never invents usage or a finish reason, and keeps the first non-blank head fields', () => {
    const r = assemble([
      { id: '', object: 'chat.completion.chunk', created: 0, model: '', choices: [] },
      chunk({ content: 'x' }, { system_fingerprint: 'fp', usage: null }),
    ])
    expect(r.response).toMatchObject({ id: 'c1', created: 17, model: 'm', system_fingerprint: 'fp' })
    expect(r.response).not.toHaveProperty('usage')
    expect((r.response!['choices'] as any[])[0].finish_reason).toBeNull()
    expect(r.complete).toBe(false)
  })

  it('an empty answer is an empty text, not missing', () => {
    const r = assemble([chunk({ role: 'assistant' }), chunk({}, {}, 'stop')])
    expect((r.response!['choices'] as any[])[0].message.content).toBe('')
  })

  it('an error mid-stream keeps what was received and reports the message', () => {
    const r = assemble([chunk({ content: 'half' }), { error: { message: 'upstream died' } }])
    expect(r.error).toBe('upstream died')
    expect(r.complete).toBe(false)
    expect((r.response!['choices'] as any[])[0].message.content).toBe('half')
  })

  it('nothing received: no response at all', () => {
    expect(assemble([])).toEqual({ complete: false })
    expect(assemble([{ type: 'ping' }, 'junk', null])).toEqual({ complete: false })
    expect(assemble([{ type: 'error', message: 'boom' }])).toEqual({ complete: false, error: 'boom' })
  })

  it('does not modify the events it receives, and result() can be read twice', () => {
    const events = [chunk({ content: 'a', tool_calls: [{ index: 0, id: 't', function: { name: 'f', arguments: '1' } }] }), chunk({ content: 'b', tool_calls: [{ index: 0, function: { arguments: '2' } }] })]
    const before = JSON.stringify(events)
    const a = createResponseAssembler()
    for (const e of events) a.push(e)
    const first = a.result()
    ;(first.response!['choices'] as any[])[0].message.content = 'changed'
    expect((a.result().response!['choices'] as any[])[0].message.content).toBe('ab')
    expect(JSON.stringify(events)).toBe(before)
  })

  it('a non-streaming body is returned as it is', () => {
    const body = { id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], extra_field: 1 }
    expect(assemble([body])).toEqual({ response: body, complete: true })
  })
})

describe('createResponseAssembler — cut stream', () => {
  it('keeps finish_reason length, so an internal call over a stream (Ollama) sees the cut (RLY-625)', () => {
    const a = createResponseAssembler()
    a.push({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'half' }, finish_reason: null }] })
    a.push({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })
    expect((a.result().response!['choices'] as Array<{ finish_reason: string }>)[0]!.finish_reason).toBe('length')
  })
})

describe('createResponseAssembler — Anthropic events', () => {
  const start = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } }

  it('rebuilds one message: thinking, text and tool_use with its input, stop reason and merged usage', () => {
    const r = assemble([
      start,
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'let me see' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Meteo 🌦️ ' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'a Roma' } },
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu', name: 'weather', input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"city":"Ro' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: 'ma"}' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } },
      { type: 'message_stop' },
    ])
    expect(r.complete).toBe(true)
    expect(r.response).toEqual({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude', stop_reason: 'tool_use', stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 20 },
      content: [
        { type: 'thinking', thinking: 'let me see', signature: 'sig' },
        { type: 'text', text: 'Meteo 🌦️ a Roma' },
        { type: 'tool_use', id: 'tu', name: 'weather', input: { city: 'Roma' } },
      ],
    })
  })

  it('a stream cut inside a tool input keeps the raw text, and an error event is reported', () => {
    const r = assemble([
      start,
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu', name: 'weather', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"city":' } },
      { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
    ])
    expect(r.complete).toBe(false)
    expect(r.error).toBe('Overloaded')
    expect((r.response!['content'] as any[])[0].input).toBe('{"city":')
  })

  it('a non-streaming message body is returned as it is', () => {
    const body = { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn' }
    expect(assemble([body])).toEqual({ response: body, complete: true })
  })
})

describe('createChunkRecorder (ROUT-892: the stream as received, for the trace)', () => {
  it('keeps every chunk in order with its arrival time from the start', () => {
    const r = createChunkRecorder(Date.now() - 50)
    r.push('{"a":1}')
    r.push('{"a":2}')
    const { chunks, chunksTotal } = r.content()
    expect(chunks.map((c) => c.data)).toEqual(['{"a":1}', '{"a":2}'])
    expect(chunks[0]!.at).toBeGreaterThanOrEqual(50)
    expect(chunksTotal).toBeUndefined()
  })

  it('past the limit keeps the first chunks and counts all of them', () => {
    const r = createChunkRecorder(Date.now(), 2)
    for (const d of ['1', '2', '3']) r.push(d)
    expect(r.content()).toEqual({ chunks: [expect.objectContaining({ data: '1' }), expect.objectContaining({ data: '2' })], chunksTotal: 3 })
  })

  it('nothing received: no chunks', () => {
    expect(createChunkRecorder(Date.now()).content()).toEqual({ chunks: [] })
  })
})
