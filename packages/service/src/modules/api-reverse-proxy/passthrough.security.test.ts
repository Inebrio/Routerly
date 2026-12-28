/** Security checks on the forwarded formats (RLY-636): what is judged, redacted, refused and left alone. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import type { ModelConfig, RouterConfig } from '@routerly/shared';

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }));
vi.mock('../usage/tracker.js', () => ({ trackUsage: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../usage/activity.js', () => ({ appendActivity: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../auth/auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/auth.js')>()),
  resolveRouterByToken: vi.fn(),
}));

import { readConfig } from '../config/loader.js';
import { resolveRouterByToken } from '../auth/auth.js';
import { trackUsage } from '../usage/tracker.js';
import { appendActivity } from '../usage/activity.js';
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js';
import { EventBus } from '../../core/events/index.js';
import { getPersistableTrace, recordTrace, type TraceEvent } from '../trace/store.js';
import { passthroughPlugin } from './passthrough.js';

const model: ModelConfig = {
  id: 'openai/gpt-4o', name: 'GPT-4o', provider: 'openai', endpoint: 'https://up.test/v1', apiKey: 'sk-openai',
  cost: { inputPerMillion: 5, outputPerMillion: 15 },
};

const regex = (target: 'request' | 'response', block = true) =>
  ({ type: 'regex' as const, target, block, log: true, blockMessage: 'blocked by rule', config: { patterns: ['banana'] } });
const redact = (target: 'request' | 'response' | 'both') =>
  ({ target, entities: ['EMAIL' as const, 'PHONE' as const] });

const router = (over: Partial<RouterConfig> = {}): RouterConfig => ({
  id: 'r1', name: 'R', tokens: [], members: [], models: [{ modelId: model.id }], securityEnabled: true, ...over,
});

const guarded = router({ guardrails: { rules: [regex('request')] } });
const guardedAnswer = router({ guardrails: { rules: [regex('response')] } });

const fetchMock = vi.fn();

beforeEach(() => {
  const { instances, connections } = splitModelsIntoInstancesConnections([model]);
  vi.mocked(readConfig).mockImplementation(async (key: string) =>
    (key === 'connections' ? connections : key === 'instances' ? instances : []) as never);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

async function app(config: RouterConfig) {
  vi.mocked(resolveRouterByToken).mockResolvedValue({ router: config, token: { id: 't1' } } as never);
  const server = Fastify({ bodyLimit: 2 * 1024 * 1024 });
  // Only what the lane needs of the kernel: a bus whose trace events land in the trace store.
  const events = new EventBus();
  events.subscribe('trace/**', (_topic, event) => recordTrace(event as TraceEvent));
  server.decorate('kernel', { events } as never);
  server.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  await server.register(passthroughPlugin);
  return server;
}

async function call(
  config: RouterConfig,
  url: string,
  payload?: unknown,
  headers: Record<string, string> = {},
  method: 'POST' | 'GET' = 'POST',
) {
  const server = await app(config);
  const isText = typeof payload === 'string' || Buffer.isBuffer(payload);
  return server.inject({
    method,
    url,
    headers: { authorization: 'Bearer t', ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(payload === undefined ? {} : { payload: isText ? (payload as string) : JSON.stringify(payload) }),
  });
}

const sent = (i = 0) => fetchMock.mock.calls[i]![1] as { body: string | FormData; headers: Record<string, string> };

async function multipart(fields: Array<[string, string]>, file = Buffer.from([0, 255, 1, 2, 254])) {
  const form = new FormData();
  for (const [k, v] of fields) form.append(k, v);
  form.append('file', new Blob([new Uint8Array(file)], { type: 'audio/wav' }), 'a.wav');
  const res = new Response(form);
  return { body: Buffer.from(await res.arrayBuffer()), headers: { 'content-type': res.headers.get('content-type')! } };
}

describe('request rules', () => {
  it.each([
    ['/v1/completions', { prompt: 'a banana' }],
    ['/v1/completions', { prompt: 'fine', suffix: 'banana' }],
    ['/v1/completions', { prompt: ['fine', 'banana'] }],
    ['/v1/embeddings', { input: ['banana'] }],
    ['/v1/rerank', { query: 'q', documents: ['x', { text: 'banana' }] }],
    ['/v1/moderations', { input: [{ type: 'text', text: 'banana' }, { type: 'image_url', image_url: { url: 'u' } }] }],
    ['/v1/responses/compact', { input: [{ role: 'user', content: [{ type: 'input_text', text: 'banana' }] }] }],
    ['/v1/responses/compact', { input: [{ type: 'function_call_output', output: 'banana' }] }],
    ['/v1/responses/compact', { input: 'x', instructions: 'banana' }],
    ['/v1/responses/compact', { input: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'banana' }] }] }],
    ['/v1/responses/compact', { input: [{ type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'banana' }] }] }],
    ['/v1/images/generations', { prompt: 'banana' }],
    ['/v1/audio/speech', { input: 'banana' }],
  ])('%s does not reach the provider with the forbidden word: %j', async (url, body) => {
    const res = await call(guarded, url, body);
    expect(fetchMock).not.toHaveBeenCalled();
    if (url === '/v1/completions') {
      expect(res.statusCode).toBe(200);
      expect(res.json().choices[0]).toMatchObject({ text: '', finish_reason: 'content_filter' });
    } else {
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatchObject({ code: 'content_filter', message: 'blocked by rule' });
    }
  });

  it('records the block with the rule, the call type and the request type', async () => {
    await call(guarded, '/v1/embeddings', { input: 'banana' });
    expect(vi.mocked(trackUsage)).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'blocked', blockedBy: expect.stringContaining('regex'), callType: 'guardrail', requestType: 'embedding',
      guardrailTriggered: expect.stringContaining('regex'),
    }));
  });

  it('answers a streaming completion refusal as server-sent events', async () => {
    const res = await call(guarded, '/v1/completions', { prompt: 'banana', stream: true });
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.body).toContain('"finish_reason":"content_filter"');
    expect(res.body.endsWith('data: [DONE]\n\n')).toBe(true);
  });

  it('forwards a clean request rebuilt from what was read', async () => {
    const res = await call(guarded, '/v1/completions', '{"prompt":"banana","prompt":"fine","n":1}');
    expect(res.statusCode).toBe(200);
    expect(sent().body).toBe('{"prompt":"fine","n":1}');
  });

  it('forwards a logged match and records it', async () => {
    await call(router({ guardrails: { rules: [regex('request', false)] } }), '/v1/completions', { prompt: 'banana' });
    expect(fetchMock).toHaveBeenCalled();
    expect(vi.mocked(trackUsage)).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'success', guardrailTriggered: expect.stringContaining('regex'),
    }));
  });
});

describe('what cannot be read', () => {
  it.each([
    ['/v1/files', { purpose: 'x' }, {}, 'path_not_supported'],
    ['/v1/images/variations', {}, {}, 'path_not_supported'],
    ['/v1/completions/', { prompt: 'banana' }, {}, 'path_alias'],
    ['//v1/completions', { prompt: 'banana' }, {}, 'path_alias'],
    ['/V1/Completions', { prompt: 'banana' }, {}, 'path_alias'],
    ['/v1/%63ompletions', { prompt: 'banana' }, {}, 'path_alias'],
    ['/v1/completions', { prompt: [1, 2, 3] }, {}, 'token_input'],
    ['/v1/embeddings', { input: [[1, 2]] }, {}, 'token_input'],
    ['/chat/completions', { messages: [] }, {}, 'path_alias'],
    ['/v1/completions', { prompt: ['a', 1] }, {}, 'field_unreadable'],
    ['/v1/completions', { prompt: 1 }, {}, 'field_unreadable'],
    ['/v1/completions', { prompt: [1.5] }, {}, 'field_unreadable'],
    ['/v1/completions', { prompt: [-1] }, {}, 'field_unreadable'],
    ['/v1/completions', { prompt: [[1], []] }, {}, 'field_unreadable'],
    ['/v1/completions', { prompt: 'x', suffix: [1] }, {}, 'field_unreadable'],
    ['/v1/audio/speech', { input: [1] }, {}, 'field_unreadable'],
    ['/v1/embeddings', {}, {}, 'field_unreadable'],
    ['/v1/rerank', { query: 'q', documents: [{ title: 't', text: 'x' }] }, {}, 'field_unreadable'],
    ['/v1/responses/compact', { input: [{ type: 'item_reference', id: 'i' }] }, {}, 'field_unreadable'],
    ['/v1/responses/compact', { previous_response_id: 'r' }, {}, 'previous_response_id'],
    ['/v1/responses/compact', { previous_response_id: 'r', input: 'fine' }, {}, 'previous_response_id'],
    ['/v1/completions', '{broken', {}, 'body_invalid'],
    ['/v1/completions', '', {}, 'body_empty'],
    ['/v1/completions', Buffer.from([31, 139, 8, 0]), { 'content-encoding': 'gzip' }, 'body_compressed'],
    ['/v1/completions', 'prompt=banana', { 'content-type': 'application/x-www-form-urlencoded' }, 'body_invalid'],
    ['/v1/audio/transcriptions', { prompt: 'x' }, {}, 'body_invalid'],
  ])('%s is refused (%j)', async (url, body, headers, reason) => {
    const res = await call(guarded, url, body, headers);
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({ code: 'security_unreadable_format', type: 'invalid_request_error' });
    expect(res.json().error.message).toContain(`(${reason})`);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses another method on a listed path', async () => {
    const res = await call(guarded, '/v1/completions', undefined, {}, 'GET');
    expect(res.json().error.message).toContain('method_not_supported');
  });

  it('answers an Anthropic path in the Anthropic shape', async () => {
    const res = await call(guarded, '/v1/messages/batches', { requests: [] });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } });
    expect(res.json().error.message).toContain('security_unreadable_format:');
  });

  it('records a path that is not a model call as a blocked activity, with the code and the trace', async () => {
    await call(guarded, '/v1/files', { purpose: 'secret-purpose' });
    expect(vi.mocked(appendActivity)).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'blocked', status: 422, errorMessage: 'security_unreadable_format', blockedBy: 'security_unreadable_format',
    }));
    const { trace } = vi.mocked(appendActivity).mock.calls[0]![0];
    expect(trace?.map((e) => e.message)).toEqual(['passthrough:request', 'passthrough:unreadable', 'passthrough:outcome']);
    expect(JSON.stringify(trace)).not.toContain('secret-purpose');
    expect(vi.mocked(trackUsage)).not.toHaveBeenCalled();
  });

  it('records a blocked moderation with the rule and the trace', async () => {
    await call(guarded, '/v1/moderations', { input: 'my own words banana' });
    const [event] = vi.mocked(appendActivity).mock.calls[0]!;
    expect(event).toMatchObject({ outcome: 'blocked', status: 400, blockedBy: expect.stringContaining('regex') });
    expect(event.trace?.map((e) => e.message)).toContain('guardrail:triggered');
    expect(JSON.stringify(event.trace)).not.toContain('my own words');
  });

  it('refuses reversible PII', async () => {
    const res = await call(router({ pii: { policies: [{ ...redact('request'), mode: 'reversible' }] } }), '/v1/completions', { prompt: 'x' });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('pii_reversible_unsupported');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a request it cannot read when only the answer has rules', async () => {
    const res = await call(guardedAnswer, '/v1/files', { purpose: 'x' });
    expect(res.statusCode).toBe(422);
  });
});

describe('unread forwarding authorised by the router', () => {
  const open = router({ guardrails: { rules: [regex('request')] }, forwardUnreadableRequests: true });

  it('says how to authorise only where authorising helps', async () => {
    const hint = 'forwardUnreadableRequests';
    expect((await call(guarded, '/v1/files', { purpose: 'x' })).json().error.message).toContain(hint);
    expect((await call(guarded, '/v1/embeddings', { input: [1] })).json().error.message).toContain(hint);
    expect((await call(guarded, '/v1/completions/', { prompt: 'x' })).json().error.message).not.toContain(hint);
    expect((await call(guarded, '/v1/completions', { prompt: ['a', 1] })).json().error.message).not.toContain(hint);
  });

  it('names the previous response id as what cannot be read, and how to authorise it', async () => {
    const res = await call(guarded, '/v1/responses/compact', { previous_response_id: 'r', input: 'fine' });
    expect(res.json().error.message).toBe(
      'Security checks are on and cannot read POST /v1/responses/compact: the request refers to text the provider keeps (previous_response_id). To forward it unread, set forwardUnreadableRequests on the router.',
    );
  });

  it('forwards an unreadable path with the body as sent', async () => {
    const res = await call(open, '/v1/files', { purpose: 'banana' });
    expect(res.statusCode).toBe(200);
    expect(sent().body).toBe('{"purpose":"banana"}');
    expect(vi.mocked(appendActivity)).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', status: 200 }));
  });

  it('forwards an unreadable path despite reversible PII', async () => {
    const res = await call(router({ pii: { policies: [{ ...redact('request'), mode: 'reversible' }] }, forwardUnreadableRequests: true }), '/v1/files', { purpose: 'x' });
    expect(res.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalled();
  });

  it.each([
    '/chat/completions',
    '/v1beta/openai/chat/completions',
    '/v1/completions/',
    '/v1/%63ompletions',
    '//completions',
    '/v1/completions%2F.',
  ])('still refuses %s, another address of a readable format', async (url) => {
    const res = await call(open, url, { prompt: 'banana' });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.message).toContain('(path_alias)');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['/v1/completions', { prompt: ['a', 1] }, {}, 'field_unreadable'],
    ['/v1/completions', '{broken', {}, 'body_invalid'],
    ['/v1/completions', '', {}, 'body_empty'],
    ['/v1/completions', Buffer.from([31, 139, 8, 0]), { 'content-encoding': 'gzip' }, 'body_compressed'],
  ])('still refuses %s with %j', async (url, body, headers, reason) => {
    const res = await call(open, url, body, headers);
    expect(res.json().error.message).toContain(`(${reason})`);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still refuses another method on a listed path', async () => {
    expect((await call(open, '/v1/completions', undefined, {}, 'GET')).json().error.message).toContain('method_not_supported');
  });

  it('forwards embeddings made only of token numbers', async () => {
    const res = await call(open, '/v1/embeddings', { input: [[1, 2], [3]] });
    expect(res.statusCode).toBe(200);
    expect(sent().body).toBe('{"input":[[1,2],[3]]}');
  });

  it('still checks the other texts of a tokenised completion', async () => {
    const res = await call(open, '/v1/completions', { prompt: [1, 2], suffix: 'banana' });
    expect(res.json().choices[0].finish_reason).toBe('content_filter');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('takes a previous response id on compaction and still checks the rest', async () => {
    expect((await call(open, '/v1/responses/compact', { previous_response_id: 'r', input: 'fine' })).statusCode).toBe(200);
    fetchMock.mockClear();
    const res = await call(open, '/v1/responses/compact', { previous_response_id: 'r', input: 'banana' });
    expect(res.json().error.code).toBe('content_filter');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes an answer in a content type it cannot read, and records its status', async () => {
    fetchMock.mockImplementation(async () => new Response('<p>banana</p>', { headers: { 'content-type': 'text/html' } }));
    const answer = router({ guardrails: { rules: [regex('response')] }, forwardUnreadableRequests: true });
    const res = await call(answer, '/v1/completions', { prompt: 'x' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('<p>banana</p>');
    expect(vi.mocked(trackUsage)).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
  });

  it('records a provider that cannot be reached as 502', async () => {
    fetchMock.mockRejectedValue(new Error('down'));
    expect((await call(open, '/v1/files', { purpose: 'x' })).statusCode).toBe(502);
    expect(vi.mocked(appendActivity)).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', status: 502 }));
  });
});

// The real `fetch` refuses `Expect`, which curl adds above 1 MB: a stubbed one would not show the 502.
describe('a large upload announced with Expect: 100-continue', () => {
  const big = 'a'.repeat(1_100_000);

  it.each([
    ['security off', router({ securityEnabled: false }), '/v1/files', { purpose: big }],
    ['an unread forward the router authorises', router({ guardrails: { rules: [regex('request')] }, forwardUnreadableRequests: true }), '/v1/files', { purpose: big }],
    ['a checked format', guarded, '/v1/embeddings', { input: big }],
  ])('reaches the provider with %s', async (_name, config, url, body) => {
    vi.unstubAllGlobals();
    let received = 0;
    const provider = createServer((req, res) => {
      req.on('data', (chunk: Buffer) => { received += chunk.length; });
      req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'));
    });
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    const { instances, connections } = splitModelsIntoInstancesConnections([{ ...model, endpoint }]);
    vi.mocked(readConfig).mockImplementation(async (key: string) =>
      (key === 'connections' ? connections : key === 'instances' ? instances : []) as never);

    try {
      const res = await call(config, url, body, { expect: '100-continue' });
      expect(res.statusCode).toBe(200);
      expect(received).toBeGreaterThan(big.length);
    } finally {
      provider.closeAllConnections();
      provider.close();
    }
  });
});

describe('the mark of what left unread (RLY-703)', () => {
  const allow = { forwardUnreadableRequests: true };
  const open = router({ guardrails: { rules: [regex('request')] }, ...allow });
  const openAnswer = router({ guardrails: { rules: [regex('response')] }, ...allow });
  const openBoth = router({ guardrails: { rules: [regex('request'), regex('response')] }, ...allow });
  const html = () => new Response('<p>hi</p>', { headers: { 'content-type': 'text/html' } });

  const usage = async () => {
    await vi.waitFor(() => expect(vi.mocked(trackUsage)).toHaveBeenCalled());
    return vi.mocked(trackUsage).mock.calls[0]![0];
  };
  const activity = async () => {
    await vi.waitFor(() => expect(vi.mocked(appendActivity)).toHaveBeenCalled());
    return vi.mocked(appendActivity).mock.calls[0]![0];
  };
  /** Both destinations: which one a path writes to is decided by `requestTypeFromPath`. */
  const records = async (n = 1) => {
    const all = () => [...vi.mocked(trackUsage).mock.calls, ...vi.mocked(appendActivity).mock.calls].map(([r]) => r);
    await vi.waitFor(() => expect(all()).toHaveLength(n));
    return all();
  };
  const unreadEntries = (trace: Array<{ message: string; details: Record<string, unknown> }> | undefined) =>
    (trace ?? []).filter((e) => e.message === 'passthrough:forwarded-unread').map((e) => e.details);

  it('marks an unreadable path in the activity log, with a trace that carries no client text', async () => {
    await call(open, '/v1/files?purpose=secret-query', { purpose: 'secret-purpose' });
    const event = await activity();
    expect(event.forwardedUnread).toBe('path_not_supported');
    expect(event.name).toBe('POST /v1/files');
    expect(event.trace?.map((e) => e.message)).toEqual(
      ['passthrough:request', 'passthrough:forwarded-unread', 'passthrough:upstream', 'passthrough:outcome']);
    expect(unreadEntries(event.trace)).toEqual([{ reason: 'path_not_supported', method: 'POST', path: '/v1/files' }]);
    // This lane uses the key of the model's connection, unlike the slug lane: the trace says so.
    expect(event.trace?.find((e) => e.message === 'passthrough:upstream')?.details).toMatchObject({ lane: 'connection' });
    expect(JSON.stringify(event)).not.toContain('secret');
  });

  it('marks an unreadable model call on its usage record', async () => {
    await call(open, '/v1/images/variations', {});
    expect(await usage()).toMatchObject({ outcome: 'success', forwardedUnread: 'path_not_supported', traceId: expect.any(String) });
  });

  it.each([
    ['a provider error', () => fetchMock.mockImplementation(async () => Response.json({}, { status: 500 })), 500],
    ['a provider that cannot be reached', () => fetchMock.mockRejectedValue(new Error('down')), 502],
  ])('keeps the mark with %s', async (_name, arrange, status) => {
    arrange();
    await call(open, '/v1/files', { purpose: 'x' });
    expect(await activity()).toMatchObject({ outcome: 'error', status, forwardedUnread: 'path_not_supported' });
  });

  it.each([
    ['/v1/embeddings', { input: [1, 2] }, 'token_input'],
    ['/v1/responses/compact', { previous_response_id: 'r', input: 'fine' }, 'previous_response_id'],
  ])('marks %s %j as %s, on an error too', async (url, body, reason) => {
    await call(open, url, body);
    fetchMock.mockRejectedValue(new Error('down'));
    await call(open, url, body);
    expect((await records(2)).map((r) => r.forwardedUnread)).toEqual([reason, reason]);
  });

  it.each([
    ['a tokenised prompt with a forbidden suffix', '/v1/completions', { prompt: [1], suffix: 'banana' }],
    ['a previous response id with a forbidden input', '/v1/responses/compact', { previous_response_id: 'r', input: 'banana' }],
  ])('does not mark %s: it is blocked before anything leaves', async (_name, url, body) => {
    await call(open, url, body);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await records())[0]!.forwardedUnread).toBeUndefined();
  });

  it('keeps the mark of the request when a rule blocks the answer', async () => {
    fetchMock.mockImplementation(async () => Response.json({ choices: [{ text: 'banana' }] }));
    await call(openAnswer, '/v1/completions', { prompt: [1] });
    expect(await usage()).toMatchObject({ outcome: 'blocked', forwardedUnread: 'token_input' });
  });

  it('marks an answer it cannot read', async () => {
    fetchMock.mockImplementation(async () => html());
    await call(openAnswer, '/v1/completions', { prompt: 'x' });
    expect(await usage()).toMatchObject({ outcome: 'success', forwardedUnread: 'response_content_type' });
  });

  it('names the answer when both sides left unread, and traces the two', async () => {
    fetchMock.mockImplementation(async () => html());
    await call(openBoth, '/v1/responses/compact', { previous_response_id: 'r', input: 'fine' });
    const record = (await records())[0]!;
    expect(record.forwardedUnread).toBe('response_content_type');
    // A compaction is a model call: its trace is kept by the usage record, read back by its id.
    const trace = getPersistableTrace((record as { traceId: string }).traceId);
    expect(unreadEntries(trace ?? undefined).map((d) => d['reason'])).toEqual(['previous_response_id', 'response_content_type']);
  });

  it.each([
    ['security off', router({ securityEnabled: false, ...allow }), '/v1/files', { purpose: 'x' }],
    ['a checked call', open, '/v1/completions', { prompt: 'fine' }],
    ['a refusal without the authorisation', guarded, '/v1/files', { purpose: 'x' }],
    ['a path alias', open, '/v1/completions/', { prompt: 'x' }],
    ['an unreadable answer without the authorisation', guardedAnswer, '/v1/completions', { prompt: 'x' }],
    ['a broken answer', openAnswer, '/v1/completions', { prompt: 'x' }],
  ])('does not mark %s', async (name, config, url, body) => {
    fetchMock.mockImplementation(async () => (name === 'an unreadable answer without the authorisation' ? html()
      : name === 'a broken answer' ? new Response('nope', { headers: { 'content-type': 'application/json' } })
        : Response.json({ choices: [{ text: 'fine' }] })));
    await call(config, url, body);
    await vi.waitFor(() => expect(vi.mocked(trackUsage).mock.calls.length + vi.mocked(appendActivity).mock.calls.length).toBeGreaterThan(0));
    for (const [record] of [...vi.mocked(trackUsage).mock.calls, ...vi.mocked(appendActivity).mock.calls]) {
      expect(record).not.toHaveProperty('forwardedUnread');
    }
  });
});

describe('without checks', () => {
  const inject = router({ guardrails: { rules: [{ type: 'topic', inject: true, config: { allowedTopics: 'x', modelId: model.id } }] } });

  it.each([
    ['security off', router({ securityEnabled: false })],
    ['no rule that reads text', inject],
    ['a disabled rule', router({ guardrails: { rules: [{ ...regex('request'), enabled: false }] } })],
  ])('forwards as before with %s', async (_name, config) => {
    const res = await call(config, '/v1/files', { purpose: 'banana' });
    expect(res.statusCode).toBe(200);
    expect(sent().body).toBe('{"purpose":"banana"}');
    expect(sent().headers['content-type']).toBe('application/json');
  });

  it('answers a broken body as it always did', async () => {
    const res = await call(router(), '/v1/completions', '{broken');
    expect(res.statusCode).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards multipart and compressed bytes untouched', async () => {
    const form = await multipart([['model', 'whisper-1']]);
    await call(router(), '/v1/audio/transcriptions', form.body, form.headers);
    expect(Buffer.compare(sent().body as unknown as Buffer, form.body)).toBe(0);
  });
});

describe('PII redaction of the request', () => {
  const pii = router({ pii: { policies: [redact('request')] } });

  it('sends the placeholder', async () => {
    await call(pii, '/v1/completions', { prompt: 'mail mario@example.com' });
    expect(sent().body).toBe('{"prompt":"mail [EMAIL]"}');
    expect(vi.mocked(trackUsage)).toHaveBeenCalledWith(expect.objectContaining({ piiRedacted: ['EMAIL'] }));
  });

  it('redacts the multipart prompt and keeps the file byte for byte', async () => {
    const file = Buffer.from([0, 255, 128, 13, 10, 3]);
    const form = await multipart([['model', 'whisper-1'], ['prompt', 'mario@example.com'], ['prompt', 'luigi@example.com']], file);
    fetchMock.mockImplementation(async () => Response.json({ text: 'ok' }));
    await call(pii, '/v1/audio/transcriptions', form.body, form.headers);
    const out = sent().body as FormData;
    expect(out.getAll('prompt')).toEqual(['[EMAIL]', '[EMAIL]']);
    expect(out.get('model')).toBe('whisper-1');
    const sentFile = out.get('file') as File;
    expect(sentFile.name).toBe('a.wav');
    expect(Buffer.compare(Buffer.from(await sentFile.arrayBuffer()), file)).toBe(0);
    expect(sent().headers['content-type']).toBeUndefined();
  });
});

// ─── Answers ────────────────────────────────────────────────────────────────

const completion = (...texts: string[]) => Response.json({
  choices: texts.map((text, index) => ({ index, text, logprobs: { tokens: [text] }, finish_reason: 'stop' })),
});

const events = (type: string, ...data: unknown[]) =>
  new Response(data.map((d) => `data: ${typeof d === 'string' ? d : JSON.stringify(d)}\n\n`).join(''), { headers: { 'content-type': type } });

const completionStream = (...pieces: Array<[number, string]>) => events('text/event-stream',
  ...pieces.map(([index, text]) => ({ choices: [{ index, text, finish_reason: null }] })),
  { choices: [{ index: 0, text: '', finish_reason: 'stop' }] },
  '[DONE]');

describe('response rules', () => {
  it.each([
    ['a completion', () => completion('fine', 'ban' + 'ana'), {}],
    ['a streamed completion', () => completionStream([0, 'a ban'], [0, 'ana']), { stream: true }],
    ['the second choice of a stream', () => completionStream([0, 'fine'], [1, 'banana']), { stream: true }],
  ])('does not deliver the word in %s', async (_name, answer, extra) => {
    fetchMock.mockImplementation(async () => answer());
    const res = await call(guardedAnswer, '/v1/completions', { prompt: 'x', ...extra });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('content_filter');
    expect(res.body).not.toContain('ban' + 'ana');
    expect(res.body).not.toContain('"ana"');
    expect(vi.mocked(trackUsage)).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'blocked' }));
  });

  const srt = '1\n00:00:00,000 --> 00:00:01,000\nbanana\n\n';
  const vtt = 'WEBVTT\n\n00:00.000 --> 00:01.000\nbanana\n';
  it.each([
    ['json', () => Response.json({ text: 'banana' })],
    ['verbose_json', () => Response.json({ text: 'a', segments: [{ text: 'banana' }], words: [{ word: 'x' }] })],
    ['text', () => new Response('banana', { headers: { 'content-type': 'text/plain' } })],
    ['srt', () => new Response(srt, { headers: { 'content-type': 'text/plain' } })],
    ['vtt', () => new Response(vtt, { headers: { 'content-type': 'text/vtt' } })],
    ['sse', () => events('text/event-stream', { type: 'transcript.text.delta', delta: 'banana' }, { type: 'transcript.text.done', text: 'banana' })],
  ])('does not deliver the word in a %s transcript', async (_name, answer) => {
    fetchMock.mockImplementation(async () => answer());
    const form = await multipart([['model', 'whisper-1']]);
    const res = await call(guardedAnswer, '/v1/audio/transcriptions', form.body, form.headers);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('content_filter');
    expect(res.body).not.toContain('banana');
  });

  it('delivers a clean answer with the provider bytes', async () => {
    fetchMock.mockImplementation(async () => new Response('{ "choices": [ {"text":"fine"} ] }', { headers: { 'content-type': 'application/json' } }));
    const res = await call(guardedAnswer, '/v1/completions', { prompt: 'x' });
    expect(res.body).toBe('{ "choices": [ {"text":"fine"} ] }');
    expect(sent().headers['accept-encoding']).toBeUndefined();
  });

  it.each([
    ['a content type that cannot be read', () => new Response('<p>banana</p>', { headers: { 'content-type': 'text/html' } }), 'response_content_type'],
    ['a body that is not what it says', () => new Response('banana', { headers: { 'content-type': 'application/json' } }), 'response_invalid'],
    ['an event that cannot be read', () => events('text/event-stream', '{banana'), 'response_invalid'],
  ])('refuses %s', async (_name, answer, reason) => {
    fetchMock.mockImplementation(async () => answer());
    const res = await call(guardedAnswer, '/v1/completions', { prompt: 'x' });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.message).toContain(reason);
    expect(res.body).not.toContain('<p>');
  });

  // Some OpenAI-compatible servers write `"error": null` on every chunk: it is not an error event.
  it.each([
    ['a completion chunk with a null error', { error: null, choices: [{ index: 0, text: 'banana' }] }],
    ['a completion chunk with an error and text', { error: { message: 'x' }, choices: [{ index: 0, text: 'banana' }] }],
  ])('judges %s', async (_name, chunk) => {
    fetchMock.mockImplementation(async () => events('text/event-stream', chunk, '[DONE]'));
    const res = await call(guardedAnswer, '/v1/completions', { prompt: 'x', stream: true });
    expect(res.body).toContain('content_filter');
    expect(res.body).not.toContain('banana');
  });

  it.each([
    ['a delta', { type: 'transcript.text.delta', delta: 'banana', error: null }],
    ['a final text', { type: 'transcript.text.done', text: 'banana', error: null }],
  ])('judges %s of a transcript with a null error', async (_name, event) => {
    fetchMock.mockImplementation(async () => events('text/event-stream', event));
    const form = await multipart([['model', 'whisper-1']]);
    const res = await call(guardedAnswer, '/v1/audio/transcriptions', form.body, form.headers);
    expect(res.json().error.code).toBe('content_filter');
    expect(res.body).not.toContain('banana');
  });

  it.each([
    ['chat delta in a completion', '/v1/completions', { choices: [{ index: 0, delta: { content: 'banana' } }] }],
    ['chat message in a completion', '/v1/completions', { choices: [{ index: 0, message: { content: 'banana' } }] }],
    ['text outside the choices', '/v1/completions', { error: null, text: 'banana' }],
    ['text beside a transcript delta', '/v1/audio/transcriptions', { type: 'transcript.text.delta', delta: 'a', text: 'banana' }],
    ['an error with text of an unknown event', '/v1/audio/transcriptions', { error: { message: 'x' }, delta: 'banana' }],
  ])('refuses %s, which it would not read', async (_name, url, event) => {
    fetchMock.mockImplementation(async () => events('text/event-stream', event));
    const form = await multipart([['model', 'whisper-1']]);
    const res = url === '/v1/completions'
      ? await call(guardedAnswer, url, { prompt: 'x', stream: true })
      : await call(guardedAnswer, url, form.body, form.headers);
    expect(res.statusCode).toBe(422);
    expect(res.body).not.toContain('banana');
  });

  it('passes an error event of the provider that carries no text', async () => {
    fetchMock.mockImplementation(async () => events('text/event-stream', { error: { message: 'overloaded' } }));
    const res = await call(guardedAnswer, '/v1/completions', { prompt: 'x', stream: true });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('data: {"error":{"message":"overloaded"}}\n\n');
  });

  describe('a stream that is cut when no rule can block', () => {
    const logged = router({ guardrails: { rules: [regex('response', false)] } });
    const good = 'data: {"choices":[{"index":0,"text":"first"}]}\n\n';

    it('ends with an error event and is recorded as blocked', async () => {
      fetchMock.mockImplementation(async () => new Response(`${good}data: {broken\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } }));
      const res = await call(logged, '/v1/completions', { prompt: 'x', stream: true });
      expect(res.body.startsWith(good)).toBe(true);
      const last = JSON.parse(res.body.slice(good.length).replace(/^data: /, ''));
      expect(last.error).toMatchObject({ code: 'security_unreadable_format', type: 'invalid_request_error' });
      expect(last.error.message).toContain('(response_invalid)');
      expect(res.body).not.toContain('[DONE]');
      await vi.waitFor(() => expect(vi.mocked(trackUsage)).toHaveBeenCalledWith(expect.objectContaining({
        outcome: 'blocked', blockedBy: 'security_unreadable_format', errorMessage: 'security_unreadable_format',
      })));
      expect(vi.mocked(trackUsage)).toHaveBeenCalledTimes(1);
    });

    it('says so and records an error when the provider interrupts it', async () => {
      fetchMock.mockImplementation(async () => {
        let sentFirst = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sentFirst) return controller.error(new Error('socket closed'));
            sentFirst = true;
            controller.enqueue(new TextEncoder().encode(`${good}data: {"choi`));
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      });
      const res = await call(logged, '/v1/completions', { prompt: 'x', stream: true });
      expect(res.body.startsWith(good)).toBe(true);
      expect(res.body).toContain('"code":"upstream_error"');
      await vi.waitFor(() => expect(vi.mocked(trackUsage)).toHaveBeenCalledWith(expect.objectContaining({
        outcome: 'error', errorStatus: 502, errorMessage: 'upstream answer interrupted',
      })));
      expect(vi.mocked(trackUsage).mock.calls[0]![0].blockedBy).toBeUndefined();
    });
  });

  it('passes a provider error as it is', async () => {
    fetchMock.mockImplementation(async () => Response.json({ error: { message: 'banana' } }, { status: 429 }));
    const res = await call(guardedAnswer, '/v1/completions', { prompt: 'x' });
    expect(res.statusCode).toBe(429);
    expect(res.json().error.message).toBe('banana');
  });
});

describe('PII redaction of the answer', () => {
  const pii = router({ pii: { policies: [redact('response')] } });

  it('redacts a completion and drops logprobs, which repeat the text', async () => {
    fetchMock.mockImplementation(async () => completion('mario@example.com'));
    const res = await call(pii, '/v1/completions', { prompt: 'x' });
    expect(res.json().choices[0]).toMatchObject({ text: '[EMAIL]', logprobs: null });
    expect(res.body).not.toContain('mario');
  });

  it('redacts a value split across stream events, per choice', async () => {
    fetchMock.mockImplementation(async () => completionStream([0, 'write mar'], [1, 'call +39 333 '], [0, 'io@example.com now'], [1, '1234567 ok']));
    const res = await call(pii, '/v1/completions', { prompt: 'x', stream: true });
    const text = (index: number) => res.body.split('\n\n').filter((l) => l.startsWith('data: {'))
      .flatMap((l) => JSON.parse(l.slice(6)).choices).filter((c) => c.index === index).map((c) => c.text).join('');
    expect(text(0)).toBe('write [EMAIL] now');
    expect(text(1)).toBe('call [PHONE_NUMBER] ok');
    expect(res.body.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(vi.mocked(trackUsage)).toHaveBeenCalledWith(expect.objectContaining({ piiRedacted: expect.arrayContaining(['EMAIL', 'PHONE']) }));
  });

  it('redacts a phone split over words and subtitle lines', async () => {
    fetchMock.mockImplementation(async () => Response.json({
      text: 'call +39 333 1234567', words: ['call', '+39', '333', '1234567'].map((word, i) => ({ word, start: i })),
    }));
    const form = await multipart([['model', 'whisper-1']]);
    const json = await call(pii, '/v1/audio/transcriptions', form.body, form.headers);
    expect(json.json().words.map((w: { word: string }) => w.word)).toEqual(['call', '[PHONE_NUMBER]', '', '']);
    expect(json.json().words[3].start).toBe(3);

    fetchMock.mockImplementation(async () => new Response(
      '1\n00:00:00,000 --> 00:00:01,000\ncall +39 333\n\n2\n00:00:01,000 --> 00:00:02,000\n1234567 now\n',
      { headers: { 'content-type': 'application/x-subrip' } },
    ));
    const srt = await call(pii, '/v1/audio/translations', form.body, form.headers);
    expect(srt.body).toContain('call [PHONE_NUMBER]');
    expect(srt.body).not.toContain('1234567');
    expect(srt.body).toContain('00:00:01,000 --> 00:00:02,000');
  });

  describe('a custom pattern written with a space', () => {
    const named = router({ pii: { policies: [{ target: 'response', entities: ['PHONE'], customPatterns: ['John Smith'] }] } });
    const transcribe = async (answer: () => Response) => {
      fetchMock.mockImplementation(async () => answer());
      const form = await multipart([['model', 'whisper-1']]);
      return call(named, '/v1/audio/transcriptions', form.body, form.headers);
    };

    it.each([
      ['bare', ['I', 'am', 'John', 'Smith', 'ok'], ['I', 'am', '[REDACTED]', '', 'ok']],
      ['with their own leading space', [' I', ' am', ' John', ' Smith', ' ok'], [' I', ' am', ' [REDACTED]', ' ', ' ok']],
      ['with an empty one in between', ['John', '', 'Smith'], ['[REDACTED]', '', '']],
    ])('is found across words %s', async (_name, words, expected) => {
      const res = await transcribe(() => Response.json({ text: 'x', words: words.map((word, start) => ({ word, start })) }));
      expect(res.json().words).toEqual(expected.map((word, start) => ({ word, start })));
    });

    it('is found across segments, as is a phone whose pieces start with a space', async () => {
      const res = await transcribe(() => Response.json({
        text: 'x', segments: [{ text: ' I am John' }, { text: ' Smith, +39 333' }, { text: ' 1234567 bye' }],
      }));
      expect(res.json().segments.map((s: { text: string }) => s.text)).toEqual([' I am [REDACTED]', ' , [PHONE_NUMBER]', '  bye']);
    });

    it.each([
      ['srt', 'application/x-subrip', '1\r\n00:00:00,000 --> 00:00:01,000\r\nI am John\r\n\r\n2\r\n00:00:01,000 --> 00:00:02,000\r\nSmith ok\r\n'],
      ['vtt', 'text/vtt', 'WEBVTT\n\n00:00.000 --> 00:01.000\nI am John\nSmith ok\n'],
    ])('is found across the lines of %s', async (_name, type, body) => {
      const res = await transcribe(() => new Response(body, { headers: { 'content-type': type } }));
      expect(res.body).toBe(body.replace('John', '[REDACTED]').replace('Smith', ''));
    });

    it('is found across streamed segments and deltas', async () => {
      const res = await transcribe(() => events('text/event-stream',
        { type: 'transcript.text.delta', delta: 'this is a long enough line about John ' },
        { type: 'transcript.text.segment', text: 'about John', start: 0 },
        { type: 'transcript.text.delta', delta: 'Smith and his friends' },
        { type: 'transcript.text.segment', text: 'Smith and', start: 1 },
        { type: 'transcript.text.done', text: 'about John Smith and' }));
      expect(res.body).not.toMatch(/John|Smith/);
      const sentOn = res.body.split('\n\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
      expect(sentOn.filter((e) => e.type === 'transcript.text.segment').map((e) => [e.start, e.text]))
        .toEqual([[0, 'about [REDACTED]'], [1, ' and']]);
      expect(sentOn.at(-1)).toMatchObject({ type: 'transcript.text.done', text: 'about [REDACTED] and' });
    });
  });

  it('redacts a streamed transcript', async () => {
    fetchMock.mockImplementation(async () => events('text/event-stream',
      { type: 'transcript.text.delta', delta: 'mail mario@' },
      { type: 'transcript.text.delta', delta: 'example.com' },
      { type: 'transcript.text.done', text: 'mail mario@example.com' }));
    const form = await multipart([['model', 'whisper-1']]);
    const res = await call(pii, '/v1/audio/transcriptions', form.body, form.headers);
    expect(res.body).not.toContain('mario');
    expect(res.body).toContain('[EMAIL]');
  });

  it('redacts compaction output, rerank documents and revised prompts', async () => {
    fetchMock.mockImplementation(async () => Response.json({ output: [
      { type: 'message', content: [{ type: 'output_text', text: 'a@b.com' }] },
      { type: 'compaction', encrypted_content: 'zzz' },
    ] }));
    expect((await call(pii, '/v1/responses/compact', { input: 'x' })).body).toContain('[EMAIL]');
    fetchMock.mockImplementation(async () => Response.json({ results: [{ index: 0, document: { text: 'a@b.com' } }] }));
    expect((await call(pii, '/v1/rerank', { query: 'q', documents: ['d'] })).body).toContain('[EMAIL]');
    fetchMock.mockImplementation(async () => Response.json({ data: [{ revised_prompt: 'a@b.com', url: 'u' }] }));
    expect((await call(pii, '/v1/images/generations', { prompt: 'x' })).body).toContain('[EMAIL]');
  });
});
