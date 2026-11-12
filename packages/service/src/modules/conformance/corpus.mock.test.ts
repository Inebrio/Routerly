import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EffectiveModel } from '@routerly/shared';
import { runConformance } from './runner.js';
import { CORPUS } from './corpus.js';
import { invokerFor } from './invoker.js';

// CI gate (ROUT-713 AC3): the fixed corpus runs through the real adapter and compat pipeline against a local
// mock provider. No real provider, no credential.

const FIXED_CASE_IDS = [
  'basic-chat', 'system-messages-multiple', 'streaming', 'tool-call', 'tool-result-continuation',
  'tool-result-continuation-client-stripped', 'json-mode', 'vision', 'thinking',
];

let rejectTools = false;
const bodies: Array<Record<string, any>> = [];
let server: http.Server;
let endpoint = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      bodies.push(body);
      const send = (status: number, payload: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
      if (rejectTools && body.tools) return send(400, { error: { message: 'tools not supported' } });
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      const msgs = body.messages as Array<{ role: string }>;
      const message = body.tools && msgs[msgs.length - 1]!.role !== 'tool'
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"code":"ABC"}' } }] }
        : { role: 'assistant', content: body.response_format ? '{"a":1}' : 'ok' };
      send(200, { id: 'x', object: 'chat.completion', created: 0, model: 'm', choices: [{ index: 0, message, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));

const model = (): EffectiveModel => ({
  id: 'groq/mock-model', name: 'mock', provider: 'groq', endpoint, apiKey: 'mock-key', connectionId: 'mock-conn',
  cost: { inputPerMillion: 0, outputPerMillion: 0 },
}) as EffectiveModel;
const log = { info() {}, warn() {}, error() {}, debug() {} } as never;

describe('conformance corpus on a mock provider', () => {
  it('the corpus is fixed: same cases, same order', () => {
    expect(CORPUS.map(c => c.id)).toEqual(FIXED_CASE_IDS);
  });

  it('a compliant provider passes every declared case and proves its capabilities', async () => {
    rejectTools = false; bodies.length = 0;
    const r = await runConformance(invokerFor(model(), log), { functionCalling: true, json: true, vision: true, thinking: true });
    expect(r.cases.map(c => [c.id, c.status])).toEqual(FIXED_CASE_IDS.map(id => [id, 'pass']));
    expect(r.status).toBe('conformant');
    expect(r.verified).toMatchObject({ functionCalling: true, json: true, vision: true, thinking: true, streaming: true });
    expect(bodies.length).toBeGreaterThanOrEqual(FIXED_CASE_IDS.length);
  });

  it('a provider that rejects tools is marked limited, not conformant', async () => {
    rejectTools = true;
    const r = await runConformance(invokerFor(model(), log), { functionCalling: true });
    expect(r.status).toBe('limited');
    expect(r.verified.functionCalling).toBe(false);
    expect(r.cases.find(c => c.id === 'tool-call')).toMatchObject({ status: 'fail', detail: expect.stringContaining('400') });
  });
});
