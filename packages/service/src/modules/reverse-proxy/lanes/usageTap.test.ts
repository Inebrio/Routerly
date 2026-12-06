import { describe, it, expect } from 'vitest'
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
