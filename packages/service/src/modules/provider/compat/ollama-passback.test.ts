import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChatCompletionRequest, ModelConfig } from '@routerly/shared';
import { normalizeForModelDetailed } from './normalize.js';
import { rememberReasoning, clearReasoningStore } from './reasoning-replay.js';
import { getCompatProfile } from '../descriptor.js';
import { getProviderAdapter } from '../registry.js';
import type { CompatEvent } from '../passthrough.js';

beforeEach(() => { clearReasoningStore(); });

const call = (id: string) => ({ id, type: 'function', function: { name: 'f', arguments: '{}' } });
const history = (extra: Record<string, unknown> = {}) => [
  { role: 'user', content: 'go' },
  { role: 'assistant', content: null, tool_calls: [call('c1')], ...extra },
  { role: 'tool', tool_call_id: 'c1', content: 'r' },
];
const req = (messages: unknown[] = history()) => ({ model: 'm', messages }) as unknown as ChatCompletionRequest;
const model = (provider = 'ollama', thinking = true): ModelConfig =>
  ({ id: `${provider}/m`, name: 'm', provider, endpoint: 'http://x/v1', apiKey: 'k', capabilities: { thinking } }) as ModelConfig;
const sent = (r: unknown, i = 1) => (r as { messages: Record<string, unknown>[] }).messages[i]!;

describe('Ollama reasoning passback (ROUT-1046)', () => {
  it('ollama and ollama-cloud send it back in `reasoning`; a custom connection on ollama.com too', () => {
    for (const p of ['ollama', 'ollama-cloud']) expect(getCompatProfile(p)?.reasoningPassback?.field).toBe('reasoning');
    expect(getCompatProfile('custom', 'https://ollama.com/v1')?.reasoningPassback?.field).toBe('reasoning');
    expect(getCompatProfile('custom', 'http://localhost:11434/v1')).toBeUndefined();
  });

  for (const name of ['reasoning', 'reasoning_content', 'thinking']) {
    it(`moves the client's ${name} into \`reasoning\``, () => {
      const out = normalizeForModelDetailed(req(history({ [name]: 'mine' })), model());
      expect(sent(out.request).reasoning).toBe('mine');
      expect(Object.keys(sent(out.request)).filter(k => ['reasoning_content', 'thinking'].includes(k))).toEqual([]);
      expect(out.passback).toEqual({ source: 'client', turns: 1 });
    });
  }

  it('restores what the gateway remembered on a tool turn, and the client value wins', () => {
    rememberReasoning({ tool_calls: [call('c1')] }, 'kept');
    const restored = normalizeForModelDetailed(req(), model());
    expect(sent(restored.request).reasoning).toBe('kept');
    expect(restored.passback).toEqual({ source: 'gateway', turns: 1 });
    const own = normalizeForModelDetailed(req(history({ reasoning_content: 'mine' })), model());
    expect(sent(own.request).reasoning).toBe('mine');
    expect(own.passback).toEqual({ source: 'client', turns: 1 });
  });

  it('reports both sources', () => {
    rememberReasoning({ tool_calls: [call('c2')] }, 'kept');
    const two = [...history({ reasoning: 'mine' }), { role: 'assistant', content: null, tool_calls: [call('c2')] }];
    expect(normalizeForModelDetailed(req(two), model()).passback).toEqual({ source: 'both', turns: 2 });
  });

  it('does not restore a plain text turn', () => {
    rememberReasoning({ content: 'hello' }, 'kept');
    const r = req([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'hello' }]);
    const out = normalizeForModelDetailed(r, model());
    expect(out.request).toBe(r);
    expect(out.passback).toBeUndefined();
  });

  it('nothing remembered: the request goes out as it came', () => {
    const r = req();
    const out = normalizeForModelDetailed(r, model());
    expect(out.request).toBe(r);
    expect(out.passback).toBeUndefined();
  });

  it('a model without thinking gets no reasoning, restored or sent', () => {
    rememberReasoning({ tool_calls: [call('c1')] }, 'kept');
    const none = req();
    expect(normalizeForModelDetailed(none, model('ollama', false)).request).toBe(none);
    const out = normalizeForModelDetailed(req(history({ reasoning_content: 'mine' })), model('ollama', false));
    expect(sent(out.request)).toEqual(history()[1]);
    expect(out.removed).toBe(true);
    expect(out.passback).toBeUndefined();
  });

  it('deepseek keeps its field and reports the passback', () => {
    const out = normalizeForModelDetailed(req(history({ reasoning_content: 'mine' })), model('deepseek'));
    expect(sent(out.request).reasoning_content).toBe('mine');
    expect(out.passback).toEqual({ source: 'client', turns: 1 });
  });
});

type Reply = { status: number; body?: unknown; raw?: string };
const ok = (message: Record<string, unknown> = { role: 'assistant', content: 'ok' }): Reply =>
  ({ status: 200, body: { choices: [{ index: 0, message }], usage: {} } });
const refused = (status: number, message: string): Reply => ({ status, body: { error: { message } } });

// A real HTTP server: the OpenAI SDK of the Ollama adapter does not go through the global fetch.
let replies: Reply[] = [];
let bodies: Record<string, any>[] = [];
let url = '';
const server = createServer((request, response) => {
  let raw = '';
  request.on('data', (d) => { raw += d; });
  request.on('end', () => {
    const body = JSON.parse(raw);
    bodies.push(body);
    const r = replies[Math.min(bodies.length, replies.length) - 1]!;
    // `raw`: the stream starts and the connection drops before it ends.
    if (r.raw !== undefined) { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(r.raw, () => response.destroy()); return; }
    if (r.status !== 200 || !body.stream) { response.writeHead(r.status, { 'content-type': 'application/json' }).end(JSON.stringify(r.body)); return; }
    const { message } = (r.body as { choices: { message: Record<string, unknown> }[] }).choices[0]!;
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: message }] })}\n\ndata: [DONE]\n\n`);
  });
});
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => { server.close(); });

function upstream(...next: Reply[]) {
  replies = next;
  bodies = [];
  return bodies;
}

async function run(m: ModelConfig, r: ChatCompletionRequest, stream: boolean) {
  const events: CompatEvent[] = [];
  const opts = { onCompat: (e: CompatEvent) => events.push(e) };
  const target = { ...m, endpoint: url } as ModelConfig;
  const adapter = getProviderAdapter(target);
  if (!stream) await adapter.chatCompletion(r, target, opts);
  else for await (const _ of adapter.streamCompletion(r, target, opts)) { /* drain */ }
  return events;
}

describe('getProviderAdapter, real adapter against a fake upstream (ROUT-1046)', () => {
  for (const provider of ['ollama', 'ollama-cloud']) {
    for (const stream of [false, true]) {
      it(`${provider} ${stream ? 'stream' : 'chat'}: the second turn of a tool loop carries the first reasoning`, async () => {
        const bodies = upstream(ok({ role: 'assistant', content: '', reasoning: 'because', tool_calls: [{ index: 0, ...call('c1') }] }), ok());
        await run(model(provider), req([{ role: 'user', content: 'go' }]), stream);
        const events = await run(model(provider), req(), stream);
        expect(bodies[1]!.messages[1].reasoning).toBe('because');
        expect(events).toEqual([{ kind: 'reasoning-passback', modelId: `${provider}/m`, source: 'gateway', turns: 1 }]);
      });
    }
  }

  it('reports the removal for a model without thinking', async () => {
    const bodies = upstream(ok());
    const events = await run(model('ollama', false), req(history({ reasoning: 'mine' })), false);
    expect(bodies[0]!.messages[1].reasoning).toBeUndefined();
    expect(events).toEqual([{ kind: 'reasoning-removed', modelId: 'ollama/m', reason: 'model_not_thinking' }]);
  });

  const strict = () => req(history({ reasoning_content: 'mine' }));
  const removed = { kind: 'reasoning-removed', modelId: 'groq/m', reason: 'upstream_refused' };
  for (const status of [400, 422]) {
    for (const stream of [false, true]) {
      it(`a fallback provider refusing the history with ${status} is retried once without reasoning (${stream ? 'stream' : 'chat'})`, async () => {
        const bodies = upstream(refused(status, 'extra_forbidden'), ok());
        const events = await run(model('groq'), strict(), stream);
        expect(bodies).toHaveLength(2);
        expect(bodies[1]!.messages[1].reasoning_content).toBeUndefined();
        expect(bodies[1]!.messages[1].tool_calls).toHaveLength(1);
        expect(events).toEqual([removed]);
      });
    }
  }

  for (const stream of [false, true]) {
    it(`when the retry fails too the first error comes out (${stream ? 'stream' : 'chat'})`, async () => {
      const bodies = upstream(refused(400, 'first'), refused(500, 'second'));
      await expect(run(model('groq'), strict(), stream)).rejects.toMatchObject({ status: 400, message: expect.stringContaining('first') });
      expect(bodies).toHaveLength(2);
    });
  }

  for (const status of [401, 429, 500]) {
    it(`no retry on ${status}`, async () => {
      const bodies = upstream(refused(status, 'no'), ok());
      await expect(run(model('groq'), strict(), false)).rejects.toMatchObject({ status });
      expect(bodies).toHaveLength(1);
    });
  }

  it('no retry on 400 without reasoning in the history', async () => {
    const bodies = upstream(refused(400, 'no'), ok());
    await expect(run(model('groq'), req(), false)).rejects.toMatchObject({ status: 400 });
    expect(bodies).toHaveLength(1);
  });

  for (const stream of [false, true]) {
    it(`OpenRouter reasoning_details refused by a fallback provider are dropped on the retry (${stream ? 'stream' : 'chat'})`, async () => {
      const bodies = upstream(refused(400, "property 'reasoning_details' is unsupported"), ok());
      const events = await run(model('groq'), req(history({ reasoning_details: [{ type: 'reasoning.text', text: 't' }] })), stream);
      expect(bodies).toHaveLength(2);
      expect(bodies[0]!.messages[1].reasoning_details).toHaveLength(1);
      expect(bodies[1]!.messages[1]).not.toHaveProperty('reasoning_details');
      expect(bodies[1]!.messages[1].tool_calls).toHaveLength(1);
      expect(events).toEqual([removed]);
    });
  }

  it('no retry once the stream has started', async () => {
    const bodies = upstream({ status: 200, raw: `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'a' } }] })}\n\n` }, ok());
    await expect(run(model('groq'), strict(), true)).rejects.toThrow();
    expect(bodies).toHaveLength(1);
  });
});
