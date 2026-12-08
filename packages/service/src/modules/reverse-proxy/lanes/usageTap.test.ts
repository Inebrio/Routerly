import { describe, it, expect, vi } from 'vitest'
import { createUsageTap, type TappedUsage } from './usageTap.js'

function run(contentType: string, chunks: string[]): Promise<TappedUsage> {
  return new Promise((resolve) => {
    const tap = createUsageTap(contentType, resolve)
    for (const c of chunks) tap.write(Buffer.from(c))
    tap.end()
  })
}

describe('createUsageTap: stop reason and tool calls (ROUT-1102)', () => {
  it('SSE text answer: stop_reason from message_delta, no tool_use block', async () => {
    const u = await run('text/event-stream', [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"text"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
    ])
    expect(u).toMatchObject({ stopReason: 'end_turn', toolCalls: 0, outputTokens: 5 })
  })

  it('SSE tool answer: counts tool_use content blocks, split across chunks', async () => {
    const u = await run('text/event-stream', [
      'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"tool_use","id":"t1"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"tool_use","id":"t2"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}\n\n',
    ].join('').match(/[\s\S]{1,40}/g) ?? [])
    expect(u).toMatchObject({ stopReason: 'tool_use', toolCalls: 2 })
  })

  it('non-stream JSON body: stop_reason and the content blocks', async () => {
    const body = JSON.stringify({ type: 'message', stop_reason: 'tool_use', content: [{ type: 'text', text: 'x' }, { type: 'tool_use', id: 'a' }], usage: { input_tokens: 3, output_tokens: 4 } })
    const u = await run('application/json', [body.slice(0, 30), body.slice(30)])
    expect(u).toMatchObject({ stopReason: 'tool_use', toolCalls: 1, inputTokens: 3, outputTokens: 4 })
  })

  it('no answer at all (error body that is not a message): nothing is invented', async () => {
    const u = await run('application/json', ['{"error":{"type":"x"}}'])
    expect(u.stopReason).toBeUndefined()
    expect(u.toolCalls).toBeUndefined()
  })
})

describe('createUsageTap: first output event and output events (ROUT-1297)', () => {
  // Each write happens 100 ms after the previous one (fake clock), the tap was opened at 0.
  async function timed(contentType: string, chunks: string[]): Promise<TappedUsage> {
    let now = 0
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      return await new Promise((resolve) => {
        const tap = createUsageTap(contentType, resolve, false, 0)
        for (const c of chunks) { now += 100; tap.write(Buffer.from(c)) }
        tap.end()
      })
    } finally {
      spy.mockRestore()
    }
  }
  const start = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n'
  const block = (type: string) => `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"${type}"}}\n\n`
  const delta = (type: string, field: string) => `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"${type}","${field}":"x"}}\n\n`
  const end = 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n'

  it('text: ttft at the first text delta, deltas counted', async () => {
    const u = await timed('text/event-stream', [start, block('text'), delta('text_delta', 'text'), delta('text_delta', 'text'), end])
    expect(u.ttftMs).toBe(300)
    expect(u.outputChunks).toBe(2)
  })

  it('thinking + text: thinking deltas are output', async () => {
    const u = await timed('text/event-stream', [start, block('thinking'), delta('thinking_delta', 'thinking'), block('text'), delta('text_delta', 'text'), end])
    expect(u.ttftMs).toBe(300)
    expect(u.outputChunks).toBe(2)
  })

  it('tool_use only (Claude Code): the tool_use block start and its input_json deltas are output', async () => {
    const u = await timed('text/event-stream', [start, block('tool_use'), delta('input_json_delta', 'partial_json'), delta('input_json_delta', 'partial_json'), end])
    expect(u.ttftMs).toBe(200)
    expect(u.outputChunks).toBe(3)
  })

  it('a single output event: outputChunks 1', async () => {
    const u = await timed('text/event-stream', [start, block('text'), delta('text_delta', 'text'), end])
    expect(u.outputChunks).toBe(1)
  })

  it('message_start and empty text block start are not output: ttft starts at the first delta', async () => {
    const u = await timed('text/event-stream', [start, block('text'), delta('text_delta', 'text'), end])
    expect(u.ttftMs).toBe(300)
  })

  it('non-stream JSON body: no ttft, no outputChunks', async () => {
    const body = JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 3, output_tokens: 4 } })
    const u = await timed('application/json', [body])
    expect(u.ttftMs).toBeUndefined()
    expect(u.outputChunks).toBeUndefined()
  })
})
