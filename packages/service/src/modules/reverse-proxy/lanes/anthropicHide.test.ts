import { describe, it, expect } from 'vitest';
import { Readable } from 'node:stream';
import { createAnthropicHideTransform, hideAppliesToAnthropic } from './anthropicHide.js';

const run = async (ct: string, parts: string[]): Promise<string> => {
  const out: Buffer[] = [];
  for await (const c of Readable.from(parts.map((p) => Buffer.from(p))).pipe(createAnthropicHideTransform(ct))) out.push(c as Buffer);
  return Buffer.concat(out).toString();
};
const ev = (type: string, d: object): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`;
const block = (index: number, kind: 'thinking' | 'redacted_thinking' | 'text', body: string): string =>
  ev('content_block_start', { index, content_block: kind === 'text' ? { type: 'text', text: '' } : kind === 'thinking' ? { type: 'thinking', thinking: '' } : { type: 'redacted_thinking', data: 'x' } })
  + ev('content_block_delta', { index, delta: kind === 'text' ? { type: 'text_delta', text: body } : { type: 'thinking_delta', thinking: body } })
  + (kind === 'thinking' ? ev('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'sig' } }) : '')
  + ev('content_block_stop', { index });
const events = (s: string): Array<{ type: string; index?: number }> =>
  s.split('\n\n').filter(Boolean).map((e) => JSON.parse(e.split('\n').find((l) => l.startsWith('data:'))!.slice(5)));

describe('createAnthropicHideTransform', () => {
  const stream = ev('message_start', { message: { id: 'm' } }) + ev('ping', {})
    + block(0, 'thinking', 'hmm') + block(1, 'text', 'one') + block(2, 'redacted_thinking', '') + block(3, 'text', 'two')
    + ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }) + ev('message_stop', {});

  it('drops thinking blocks from SSE and renumbers the rest contiguously', async () => {
    const out = await run('text/event-stream', [stream]);
    expect(out).not.toContain('thinking');
    expect(out).not.toContain('signature');
    const ev2 = events(out);
    expect(ev2.filter((e) => e.index !== undefined).map((e) => e.index)).toEqual([0, 0, 0, 1, 1, 1]);
    expect(out).toContain('"output_tokens":5');
    expect(ev2.at(-1)!.type).toBe('message_stop');
  });

  it('is the same with the stream cut at every byte boundary', async () => {
    const whole = await run('text/event-stream', [stream]);
    for (const n of [1, 7, 50, 333, 700]) {
      const parts: string[] = [];
      for (let i = 0; i < stream.length; i += n) parts.push(stream.slice(i, i + n));
      expect(await run('text/event-stream', parts)).toBe(whole);
    }
  });

  it('forwards a stream without thinking byte for byte', async () => {
    const plain = ev('message_start', { message: { id: 'm' } }) + block(0, 'text', 'a') + ev('message_stop', {});
    expect(await run('text/event-stream', [plain])).toBe(plain);
  });

  it('forwards a stream cut mid-event without losing the tail', async () => {
    const cut = block(0, 'text', 'a') + 'event: content_block_delta\ndata: {"type"';
    expect(await run('text/event-stream', [cut])).toBe(cut);
  });

  it('drops thinking blocks of a JSON body, content may become empty', async () => {
    const body = { id: 'm', content: [{ type: 'thinking', thinking: 'x', signature: 's' }, { type: 'text', text: 'hi' }, { type: 'redacted_thinking', data: 'd' }], usage: { output_tokens: 3 } };
    const res = JSON.parse(await run('application/json', [JSON.stringify(body).slice(0, 15), JSON.stringify(body).slice(15)]));
    expect(res.content).toEqual([{ type: 'text', text: 'hi' }]);
    expect(res.usage).toEqual({ output_tokens: 3 });
    const only = JSON.parse(await run('application/json', [JSON.stringify({ content: [{ type: 'thinking', thinking: 'x' }] })]));
    expect(only.content).toEqual([]);
  });

  it('forwards a body without thinking and a non-JSON body as received', async () => {
    const plain = '{ "content": [ {"type":"text","text":"a"} ] }';
    expect(await run('application/json', [plain])).toBe(plain);
    expect(await run('application/json', ['<html>502</html>'])).toBe('<html>502</html>');
  });
});

describe('hideAppliesToAnthropic', () => {
  it('applies unless extended thinking meets tools or a tool result', () => {
    expect(hideAppliesToAnthropic({ messages: [] })).toBe(true);
    expect(hideAppliesToAnthropic({ thinking: { type: 'enabled' }, messages: [{ role: 'user', content: 'hi' }] })).toBe(true);
    expect(hideAppliesToAnthropic({ thinking: { type: 'enabled' }, tools: [{ name: 't' }], messages: [] })).toBe(false);
    expect(hideAppliesToAnthropic({ thinking: { type: 'adaptive' }, messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a' }] }] })).toBe(false);
    expect(hideAppliesToAnthropic({ thinking: { type: 'disabled' }, tools: [{ name: 't' }], messages: [] })).toBe(true);
    expect(hideAppliesToAnthropic({ tools: [{ name: 't' }], messages: [] })).toBe(true);
  });
});
