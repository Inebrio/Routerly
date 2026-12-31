import { describe, it, expect, vi, afterEach } from 'vitest';
import Fastify from 'fastify';
import type { RouterConfig } from '@routerly/shared';
import { gzipSync } from 'node:zlib';

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }));
vi.mock('../usage/tracker.js', () => ({ trackUsage: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../usage/activity.js', () => ({ appendActivity: vi.fn().mockResolvedValue(undefined) }));

import { readConfig } from '../config/loader.js';
import { trackUsage } from '../usage/tracker.js';
import { appendActivity } from '../usage/activity.js';
import { forwardPassthroughRaw, routerPassthroughRoutes } from './router-passthrough.js';
import { getResilienceStore, setResilienceStore } from '../resilience/index.js';
import { InMemoryResilienceStore } from '../resilience/store.js';
import { clearProviderQuota } from '../budget/provider-quota.js';
import { traceModule } from '../trace/index.js';
import { TRACE_COMPLETED_TOPIC, type TraceCompletedEvent } from '../trace/publish.js';
import { resetTraceStore } from '../trace/store.js';
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../core/index.js';
import { PROXY_PIPELINE } from '../../core/tokens.js';

const mockReadConfig = vi.mocked(readConfig);
const mockTrackUsage = vi.mocked(trackUsage);
const mockAppendActivity = vi.mocked(appendActivity);

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const plainRouter: RouterConfig = {
  id: 'pr-1', name: 'My Passthrough', kind: 'passthrough', slug: 'my-openai',
  tokens: [], members: [], models: [],
};

async function buildApp(routers: RouterConfig[]) {
  mockReadConfig.mockImplementation(async (key: string) => (key === 'routers' ? routers : []) as never);
  const app = Fastify({ logger: false });
  await app.register(routerPassthroughRoutes);
  await app.ready();
  return app;
}

describe('routerPassthroughRoutes', () => {
  it('a 429 with unified rejected headers leaves resilience and quota readings empty: the client credential is not ours (ROUT-1199)', async () => {
    const store = new InMemoryResilienceStore();
    setResilienceStore(store);
    clearProviderQuota();
    const reset = String(Math.floor(Date.now() / 1000) + 600);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"type":"error","error":{"type":"rate_limit_error","message":"x"}}', {
      status: 429,
      headers: { 'content-type': 'application/json', 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-reset': reset, 'anthropic-ratelimit-unified-5h-utilization': '1', 'anthropic-ratelimit-unified-5h-reset': reset },
    })));
    const app = await buildApp([plainRouter]);
    const res = await app.inject({ method: 'POST', url: '/passthrough/my-openai/v1/messages', headers: { 'x-api-key': 'k', 'content-type': 'application/json' }, payload: '{"model":"claude","max_tokens":1,"messages":[]}' });
    await app.close();
    expect(res.statusCode).toBe(429);
    expect(store.snapshot().entries).toEqual([]);
    const { getProviderQuota } = await import('../budget/provider-quota.js');
    expect(getProviderQuota('pr-1').size).toBe(0);
    expect(getResilienceStore()).toBe(store);
    setResilienceStore(undefined as never);
  });

  it('returns the provider error body on upstream 401 (not empty)', async () => {
    const errBody = JSON.stringify({ error: { message: 'bad key' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(errBody, { status: 401, headers: { 'content-type': 'application/json' } }),
    ));
    const app = await buildApp([plainRouter]);
    const res = await app.inject({
      method: 'POST', url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer bad', 'content-type': 'application/json' },
      payload: '{"model":"gpt-4o","messages":[]}',
    });
    await app.close();
    expect(res.statusCode).toBe(401);
    expect(res.body).toBe(errBody);
  });

  it('streams the provider SSE body when stream:true', async () => {
    const sse = 'data: {"x":1}\n\ndata: [DONE]\n\n';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    ));
    const app = await buildApp([plainRouter]);
    const res = await app.inject({
      method: 'POST', url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
      payload: '{"model":"gpt-4o","stream":true,"messages":[]}',
    });
    await app.close();
    expect(res.body).toBe(sse);
  });

  // ROUT-237: exceptions run only on the token-authenticated lanes. This route is unauthenticated,
  // so a matching model must still be forwarded raw with the client's own credential.
  it('never diverts a request to an exception target, even for a matching model', async () => {
    const withExceptions: RouterConfig = {
      ...plainRouter,
      models: [{ modelId: '__passthrough__' }, { modelId: 'openai/x' }],
      exceptions: [{ id: 'e1', match:'gpt-4o', targetModelId: 'openai/x' }],
    };
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', mockFetch);
    const app = await buildApp([withExceptions]);
    const res = await app.inject({
      method: 'POST', url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer client-key', 'content-type': 'application/json' },
      payload: '{"model":"gpt-4o","messages":[]}',
    });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(JSON.stringify(init.headers).toLowerCase()).toContain('bearer client-key');
    expect(mockTrackUsage.mock.calls.some((c) => (c[0] as { routedBy?: string }).routedBy)).toBe(false);
  });

  it('404s when no passthrough router matches the slug', async () => {
    const app = await buildApp([]);
    const res = await app.inject({ method: 'POST', url: '/passthrough/unknown/v1/chat/completions' });
    await app.close();

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found', message: 'No passthrough router at this path' });
  });

  it('400s on a path that matches no known wire format', async () => {
    const app = await buildApp([plainRouter]);
    const res = await app.inject({ method: 'GET', url: '/passthrough/my-openai/v1/totally-unknown' });
    await app.close();

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('unrecognized_wire_format');
  });

  it('records a non-model path as a proxy event (method + path without query, router, status 400) (ROUT-563)', async () => {
    const app = await buildApp([plainRouter]);
    await app.inject({ method: 'GET', url: '/passthrough/my-openai/v1/models?key=secret-query' });
    await app.close();

    expect(mockAppendActivity).toHaveBeenCalledOnce();
    const event = mockAppendActivity.mock.calls[0]![0];
    expect(event).toMatchObject({ kind: 'proxy', outcome: 'error', name: 'GET /v1/models', status: 400, routerId: 'pr-1' });
    expect(JSON.stringify(event)).not.toContain('secret-query');
    expect(mockTrackUsage).not.toHaveBeenCalled();
  });

  it('does not record model calls as activity (ROUT-563)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })));
    const app = await buildApp([plainRouter]);
    await app.inject({
      method: 'POST', url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, payload: '{"model":"gpt-4o","messages":[]}',
    });
    await app.close();

    expect(mockAppendActivity).not.toHaveBeenCalled();
  });

  it('a failing activity log does not change the 400 response (ROUT-563)', async () => {
    mockAppendActivity.mockRejectedValueOnce(new Error('disk full'));
    const app = await buildApp([plainRouter]);
    const res = await app.inject({ method: 'GET', url: '/passthrough/my-openai/v1/models' });
    await app.close();

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('unrecognized_wire_format');
  });

  it('forwards the client Authorization header byte-for-byte to api.openai.com, no auth check of its own', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion', choices: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const app = await buildApp([plainRouter]);
    const res = await app.inject({
      method: 'POST',
      url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer sk-caller-owns-this', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion', choices: [] }));
    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(init.headers['authorization']).toBe('Bearer sk-caller-owns-this');
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({
      routerId: 'pr-1', modelId: 'gpt-4o', outcome: 'success',
    }));
  });

  it('routes /v1/messages to api.anthropic.com and forwards x-api-key untouched', async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', mockFetch);

    const app = await buildApp([plainRouter]);
    const res = await app.inject({
      method: 'POST',
      url: '/passthrough/my-openai/v1/messages',
      headers: { 'x-api-key': 'sk-ant-caller', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'claude-3-5-sonnet', messages: [{ role: 'user', content: 'hi' }] }),
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(init.headers['x-api-key']).toBe('sk-ant-caller');
  });

  it('forwards a malformed JSON body as-is without erroring (EC2)', async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', mockFetch);

    const app = await buildApp([plainRouter]);
    const res = await app.inject({
      method: 'POST',
      url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer sk-x', 'content-type': 'application/json' },
      payload: '{not valid json',
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit & { body: Buffer }];
    expect(Buffer.from(init.body).toString()).toBe('{not valid json');
  });

  it('strips Expect: 100-continue before forwarding so the request reaches upstream instead of 502ing (B1)', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion', choices: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const app = await buildApp([plainRouter]);
    const res = await app.inject({
      method: 'POST',
      url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer sk-x', 'content-type': 'application/json', expect: '100-continue' },
      payload: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(mockFetch).toHaveBeenCalledOnce();
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(init.headers['expect']).toBeUndefined();
  });

  // PR-E AC5/EC4 — a passthrough router that now holds real target models must still
  // raw-forward exactly as before: family resolution reads only the URL path, never the
  // body's `model` field, even when that field happens to name one of the router's own
  // configured real target models.
  it('a body `model` matching one of the router\'s real target models has zero effect on family resolution or forwarding (AC5/EC4)', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion', choices: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const routerWithRealModels: RouterConfig = {
      ...plainRouter,
      models: [{ modelId: 'gpt-4o' }, { modelId: 'claude-3-5-sonnet' }],
    };
    const app = await buildApp([routerWithRealModels]);
    const res = await app.inject({
      method: 'POST',
      url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer sk-caller-owns-this', 'content-type': 'application/json' },
      // body.model names one of the router's own real target models — must not steer
      // resolution away from the plain path-based family match (still OpenAI, from the URL).
      payload: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe('https://api.openai.com/v1/chat/completions'); // path-based, unaffected by body.model
    expect(init.headers['authorization']).toBe('Bearer sk-caller-owns-this'); // unauthenticated lane, client's own credential forwarded as-is
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ routerId: 'pr-1', modelId: 'gpt-4o', outcome: 'success' }));
  });

  it('a body `model` matching one of the router\'s real target models still resolves to the Anthropic family purely from the URL path (AC5/EC4)', async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', mockFetch);

    const routerWithRealModels: RouterConfig = {
      ...plainRouter,
      models: [{ modelId: 'gpt-4o' }, { modelId: 'claude-3-5-sonnet' }],
    };
    const app = await buildApp([routerWithRealModels]);
    const res = await app.inject({
      method: 'POST',
      url: '/passthrough/my-openai/v1/messages',
      headers: { 'x-api-key': 'sk-ant-caller', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'claude-3-5-sonnet', messages: [{ role: 'user', content: 'hi' }] }),
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
  });

  it('blocks a request matched by a blocking guardrail rule before forwarding', async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);

    const guardedRouter: RouterConfig = {
      ...plainRouter,
      securityEnabled: true,
      guardrails: {
        rules: [{ type: 'regex', target: 'request', block: true, config: { patterns: ['SECRET'] }, enabled: true }],
      },
    };
    const app = await buildApp([guardedRouter]);
    const res = await app.inject({
      method: 'POST',
      url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer sk-x', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'the SECRET word' }] }),
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(res.json().choices[0].finish_reason).toBe('content_filter');
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'blocked' }));
  });

  // ROUT-924: the unauthenticated lane obeys the security switch and bound profile like the pipeline does.
  it('off: the same blocking rule is not applied and the request is forwarded unchanged', async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response('{"choices":[]}', { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', mockFetch);
    const guardedRouter: RouterConfig = {
      ...plainRouter,
      securityEnabled: false,
      guardrails: {
        rules: [{ type: 'regex', target: 'request', block: true, config: { patterns: ['SECRET'] }, enabled: true }],
      },
    };
    const app = await buildApp([guardedRouter]);
    const res = await app.inject({
      method: 'POST',
      url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer sk-x', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'the SECRET word' }] }),
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockTrackUsage).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: 'blocked' }));
  });
});

// RLY-635: the slug lane refuses as the other lanes do.
describe('routerPassthroughRoutes request checks (RLY-635)', () => {
  const blockRule = { type: 'regex' as const, target: 'request' as const, block: true, config: { patterns: ['ZEBRAFISH'] }, enabled: true };
  const responseRule = { ...blockRule, target: 'response' as const };
  const emailReversible = { name: 'mail', enabled: true, target: 'request' as const, mode: 'reversible' as const, entities: ['EMAIL' as const] };
  const guarded: RouterConfig = { ...plainRouter, securityEnabled: true, guardrails: { rules: [blockRule] } };
  const reversible: RouterConfig = { ...plainRouter, securityEnabled: true, pii: { policies: [emailReversible] } };

  async function call(router: RouterConfig, path: string, body: unknown, headers: Record<string, string> = {}) {
    const fetchMock = vi.fn().mockImplementation(async () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const app = await buildApp([router]);
    const res = await app.inject({
      method: 'POST', url: `/passthrough/my-openai${path}`,
      headers: { 'x-api-key': 'k', 'content-type': 'application/json', ...headers },
      payload: Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    await app.close();
    return { res, forwarded: fetchMock.mock.calls.length > 0 };
  }
  const user = (content: string) => [{ role: 'user', content }];
  const records = () => mockTrackUsage.mock.calls.map((c) => c[0]);

  it.each([
    ['/v1/chat/completions', { messages: user('ZEBRAFISH') }, '"finish_reason":"content_filter"', 'data: [DONE]'],
    ['/v1/messages', { messages: user('ZEBRAFISH') }, '"stop_reason":"refusal"', 'event: message_stop'],
    ['/v1/responses', { input: 'ZEBRAFISH' }, '"reason":"content_filter"', 'event: response.completed'],
    ['/v1/completions', { prompt: 'ZEBRAFISH' }, '"finish_reason":"content_filter"', 'data: [DONE]'],
  ])('%s: a streaming client gets the events of its protocol', async (path, body, ...expected) => {
    const { res, forwarded } = await call(guarded, path, { model: 'm', stream: true, ...body });
    expect(forwarded).toBe(false);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    for (const part of expected) expect(res.body).toContain(part);
    expect(records()).toEqual([expect.objectContaining({ outcome: 'blocked' })]);
  });

  it.each([
    ['/v1/embeddings', { input: 'ZEBRAFISH' }],
    ['/v1/images/generations', { prompt: 'ZEBRAFISH' }],
    ['/v1/audio/speech', { voice: 'a', input: 'ZEBRAFISH' }],
    ['/v1/rerank', { query: 'ok', documents: ['one', 'ZEBRAFISH'] }],
    ['/v1/rerank', { query: 'ZEBRAFISH', documents: ['one'] }],
    ['/v1/Rerank', { query: 'ok', documents: ['ZEBRAFISH'] }],
    ['/v1/rerank/', { query: 'ok', documents: ['ZEBRAFISH'] }],
    ['/v1/messages/count_tokens', { messages: user('ZEBRAFISH') }],
    ['/v1/responses/compact', { input: 'ZEBRAFISH' }],
    ['/v1/chat/completions/', { messages: user('ZEBRAFISH') }],
  ])('%s: a 400 content_filter, and the same body without the word goes out', async (path, body) => {
    const blocked = await call(guarded, path, { model: 'm', ...body });
    expect(blocked.forwarded).toBe(false);
    expect(blocked.res.statusCode).toBe(400);
    expect(blocked.res.body).toContain('content_filter');
    const clean = await call(guarded, path, JSON.parse(JSON.stringify({ model: 'm', ...body }).replaceAll('ZEBRAFISH', 'fish')));
    expect(clean.forwarded).toBe(true);
  });

  const compressed = gzipSync(JSON.stringify({ model: 'm', messages: user('hi') }));
  const gzip = { 'content-encoding': 'gzip' };

  it.each(['/v1/chat/completions', '/v1/messages', '/v1/embeddings'])('%s: a compressed body is refused under a request rule', async (path) => {
    const { res, forwarded } = await call(guarded, path, compressed, gzip);
    expect(forwarded).toBe(false);
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('security_unreadable_format');
    expect(res.body).toContain('body_compressed');
    expect(records()).toEqual([expect.objectContaining({ outcome: 'blocked', blockedBy: 'security_unreadable_format' })]);
  });

  it('with response rules only, a compressed body is refused where the answer is checked', async () => {
    const router: RouterConfig = { ...guarded, guardrails: { rules: [responseRule] } };
    expect((await call(router, '/v1/chat/completions', compressed, gzip)).res.statusCode).toBe(422);
    expect((await call(router, '/v1/messages', compressed, gzip)).forwarded).toBe(true);
    expect((await call(router, '/v1/embeddings', compressed, gzip)).forwarded).toBe(true);
  });

  it.each([
    ['Security off', { ...guarded, securityEnabled: false }],
    ['no rule and no PII', { ...plainRouter, securityEnabled: true }],
    ['a disabled rule', { ...guarded, guardrails: { rules: [{ ...blockRule, enabled: false }] } }],
  ])('%s: a compressed body goes out', async (_name, router) => {
    expect((await call(router, '/v1/chat/completions', compressed, gzip)).forwarded).toBe(true);
  });

  it('identity is not a compression', async () => {
    const { forwarded } = await call(guarded, '/v1/chat/completions', { model: 'm', messages: user('hi') }, { 'content-encoding': 'identity' });
    expect(forwarded).toBe(true);
  });

  it.each([
    ['/v1/responses', { input: 'hi' }],
    ['/v1/completions', { prompt: 'hi' }],
    ['/v1/rerank', { query: 'hi', documents: ['a'] }],
    ['/v1/chat/completions', { messages: user('hi') }],
    ['/v1/messages', { messages: user('hi') }],
  ])('%s: reversible PII answers 422 in the protocol, with one record', async (path, body) => {
    const { res, forwarded } = await call(reversible, path, { model: 'm', ...body });
    expect(forwarded).toBe(false);
    expect(res.statusCode).toBe(422);
    expect(res.json().error.message).toContain('Reversible PII');
    expect(records()).toEqual([expect.objectContaining({ outcome: 'blocked', blockedBy: 'pii_reversible_unsupported' })]);
  });

  it.each([
    [{ documents: ['a'] }],
    [{ query: 'q', documents: [{ text: 'a', id: 1 }] }],
  ])('a rerank body the checks cannot read is refused: %j', async (body) => {
    const { res, forwarded } = await call(guarded, '/v1/rerank', { model: 'm', ...body });
    expect(forwarded).toBe(false);
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('field_unreadable');
  });
});

// ROUT-667: the slug lane never enters the pipeline, so it opens its own trace.
describe('forwardPassthroughRaw onAccepted (ROUT-1069)', () => {
  async function run(status: number): Promise<string[]> {
    const order: string[] = [];
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(
      new ReadableStream({ pull(c) { order.push('body'); c.enqueue(new TextEncoder().encode('{}')); c.close(); } }, { highWaterMark: 0 }),
      { status, headers: { 'content-type': 'application/json' } },
    )));
    mockReadConfig.mockResolvedValue([] as never);
    const app = Fastify({ logger: false });
    app.post('/v1/messages', async (req, reply) => {
      await forwardPassthroughRaw(plainRouter, '/v1/messages', 'POST', { 'x-api-key': 'k' },
        Buffer.from('{"model":"claude","messages":[]}'), reply, req.log, undefined, undefined, () => order.push('accepted'));
      return reply;
    });
    await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: '{}' });
    await app.close();
    return order;
  }

  it('is called before the answer is relayed when the provider accepts', async () => {
    expect(await run(200)).toEqual(['accepted', 'body']);
  });

  it('is not called when the provider refuses', async () => {
    expect(await run(400)).not.toContain('accepted');
  });
});

describe('routerPassthroughRoutes tracing', () => {
  const recapOf = (c: TraceCompletedEvent) => c.entries.find((e) => e.message === 'trace:recap')?.details;

  async function tracedApp(routers: RouterConfig[]) {
    resetTraceStore();
    const events = new EventBus();
    const container = new ServiceContainer();
    container.register(PROXY_PIPELINE, new ProcessorRegistry());
    await traceModule.register({ container, events });
    const completed: TraceCompletedEvent[] = [];
    events.subscribe(TRACE_COMPLETED_TOPIC, (_t, p) => { completed.push(p as TraceCompletedEvent); });
    mockReadConfig.mockImplementation(async (key: string) => (key === 'routers' ? routers : []) as never);
    const app = Fastify({ logger: false });
    app.decorate('kernel', { events } as never);
    await app.register(routerPassthroughRoutes);
    await app.ready();
    return { app, completed };
  }

  it('recognises an accessory request on this lane, which skips the pipeline (ROUT-1110)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }),
    ));
    const { app, completed } = await tracedApp([plainRouter]);
    await app.inject({
      method: 'POST', url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer k', 'content-type': 'application/json', 'x-claude-code-request-class': 'auxiliary' },
      payload: '{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}]}',
    });
    await app.close();
    expect(completed[0]!.entries.find(e => e.message === 'request:auxiliary')?.details).toEqual({ kind: 'other', via: 'header' });
  });

  it('emits a trace (request, upstream, recap) and links it to the usage record', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }),
    ));
    const { app, completed } = await tracedApp([plainRouter]);
    const res = await app.inject({
      method: 'POST', url: '/passthrough/my-openai/v1/chat/completions?x=secret',
      headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
      payload: '{"model":"gpt-4o","messages":[{"role":"user","content":"top secret prompt"}]}',
    });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(completed).toHaveLength(1);
    const messages = completed[0]!.entries.map((e) => e.message);
    expect(messages).toEqual(expect.arrayContaining(['passthrough:request', 'passthrough:upstream']));
    expect(completed[0]!.routerId).toBe('pr-1');
    // metadata only: no query string, no prompt text
    expect(JSON.stringify(completed[0]!.entries)).not.toMatch(/secret/);
    expect(mockTrackUsage.mock.calls[0]![0]).toMatchObject({ traceId: completed[0]!.traceId, outcome: 'success' });
    expect(recapOf(completed[0]!)).toMatchObject({ outcome: 'ok', model: 'gpt-4o' });
  });

  it('closes the recap with the same outcome as the usage record on an upstream 401', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response('{"error":"bad key"}', { status: 401, headers: { 'content-type': 'application/json' } }),
    ));
    const { app, completed } = await tracedApp([plainRouter]);
    await app.inject({
      method: 'POST', url: '/passthrough/my-openai/v1/chat/completions',
      headers: { 'content-type': 'application/json' }, payload: '{"model":"gpt-4.1-nano","messages":[]}',
    });
    await app.close();
    expect(mockTrackUsage.mock.calls[0]![0]).toMatchObject({ outcome: 'error' });
    expect(recapOf(completed[0]!)).toMatchObject({ outcome: 'error' });
  });

  it('traces an upstream failure and an unrecognized path too', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')));
    const { app, completed } = await tracedApp([plainRouter]);
    await app.inject({
      method: 'POST', url: '/passthrough/my-openai/v1/chat/completions',
      headers: { 'content-type': 'application/json' }, payload: '{"model":"gpt-4o","messages":[]}',
    });
    await app.inject({ method: 'GET', url: '/passthrough/my-openai/nope' });
    await app.close();
    expect(completed).toHaveLength(2);
    expect(completed[0]!.entries.map((e) => e.message)).toContain('passthrough:error');
    expect(completed[1]!.entries.map((e) => e.message)).toContain('passthrough:error');
    expect(completed.map((c) => recapOf(c)?.outcome)).toEqual(['error', 'error']);
  });

  it('a blocked and a compressed call keep their trace (RLY-635)', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const router: RouterConfig = {
      ...plainRouter, securityEnabled: true,
      guardrails: { rules: [{ type: 'regex', target: 'request', block: true, config: { patterns: ['ZEBRAFISH'] }, enabled: true }] },
    };
    const { app, completed } = await tracedApp([router]);
    const headers = { 'content-type': 'application/json' };
    await app.inject({ method: 'POST', url: '/passthrough/my-openai/v1/chat/completions', headers, payload: '{"model":"m","messages":[{"role":"user","content":"ZEBRAFISH"}]}' });
    await app.inject({ method: 'POST', url: '/passthrough/my-openai/v1/chat/completions', headers: { ...headers, 'content-encoding': 'gzip' }, payload: 'x' });
    await app.close();
    expect(completed).toHaveLength(2);
    expect(completed[0]!.entries.map((e) => e.message)).toEqual(expect.arrayContaining(['guardrail:evaluated', 'guardrail:triggered']));
    expect(completed[1]!.entries.map((e) => e.message)).toContain('passthrough:unreadable');
  });

  it('closes the trace only after a streamed body is drained', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response('data: {"x":1}\n\ndata: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    ));
    const guarded: RouterConfig = { ...plainRouter, pii: { policies: [{ entities: ['EMAIL'] }] } as never };
    const { app, completed } = await tracedApp([guarded]);
    await app.inject({
      method: 'POST', url: '/passthrough/my-openai/v1/chat/completions',
      headers: { 'content-type': 'application/json' }, payload: '{"model":"gpt-4o","stream":true,"messages":[]}',
    });
    await app.close();
    expect(completed).toHaveLength(1);
  });
});

describe('routerPassthroughRoutes privacy requirements', () => {
  it('refuses raw-forward (503, family error shape) and never calls fetch under active requirements', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const app = await buildApp([{ ...plainRouter, privacyRequirements: { zeroRetention: true } }]);
    const res = await app.inject({
      method: 'POST', url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
      payload: '{"model":"gpt-4o","messages":[]}',
    });
    await app.close();
    expect(res.statusCode).toBe(503);
    expect(res.json().error.type).toBe('server_error');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('slug route traces privacy:blocked passthrough_unverifiable with the caller correlation id', async () => {
    vi.stubGlobal('fetch', vi.fn());
    resetTraceStore();
    const events = new EventBus();
    const container = new ServiceContainer();
    container.register(PROXY_PIPELINE, new ProcessorRegistry());
    await traceModule.register({ container, events });
    const completed: TraceCompletedEvent[] = [];
    events.subscribe(TRACE_COMPLETED_TOPIC, (_t, p) => { completed.push(p as TraceCompletedEvent); });
    mockReadConfig.mockImplementation(async (key: string) => (key === 'routers' ? [{ ...plainRouter, privacyRequirements: { noTraining: true } }] : []) as never);
    const app = Fastify({ logger: false });
    app.decorate('kernel', { events } as never);
    await app.register(routerPassthroughRoutes);
    await app.ready();
    const res = await app.inject({
      method: 'POST', url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer k', 'content-type': 'application/json', 'x-routerly-trace': 'corr-ac11' },
      payload: '{"model":"gpt-4o","messages":[]}',
    });
    await app.close();
    expect(res.statusCode).toBe(503);
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ routerId: 'pr-1', correlationId: 'corr-ac11' });
    expect(completed[0]!.entries).toContainEqual(expect.objectContaining({
      message: 'privacy:blocked', details: expect.objectContaining({ reasons: ['passthrough_unverifiable'] }),
    }));
  });

  it('a requirements object that requests nothing ({}) does not block', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })));
    const app = await buildApp([{ ...plainRouter, privacyRequirements: {} }]);
    const res = await app.inject({
      method: 'POST', url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
      payload: '{"model":"gpt-4o","messages":[]}',
    });
    await app.close();
    expect(res.statusCode).toBe(200);
  });
});

describe('routerPassthroughRoutes — requests with tools (ROUT-1128)', () => {
  const withTools = '{"model":"gpt-4o","messages":[],"tools":[{"type":"function","function":{"name":"f"}}]}';

  async function send(status: number, payload: string) {
    const upstreamBody = JSON.stringify({ error: { message: 'tools are not supported', type: 'invalid_request_error' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(upstreamBody, { status, headers: { 'content-type': 'application/json' } }),
    ));
    const app = await buildApp([plainRouter]);
    const res = await app.inject({
      method: 'POST', url: '/passthrough/my-openai/v1/chat/completions',
      headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, payload,
    });
    await app.close();
    return { res, upstreamBody, record: mockTrackUsage.mock.calls[0]![0] };
  }

  it('marks the provider 400 on a request with tools and keeps the error body', async () => {
    const { res, upstreamBody, record } = await send(400, withTools);
    expect(res.statusCode).toBe(400);
    expect(res.body).toBe(upstreamBody);
    expect(record).toMatchObject({ outcome: 'error', withTools: true, requestRejected: true });
  });

  it('keeps a 500 on a request with tools as a model fault', async () => {
    const { record } = await send(500, withTools);
    expect(record).toMatchObject({ outcome: 'error', withTools: true });
    expect(record).not.toHaveProperty('requestRejected');
  });

  it('adds no flag to a request without tools', async () => {
    const { record } = await send(400, '{"model":"gpt-4o","messages":[]}');
    expect(record).not.toHaveProperty('withTools');
    expect(record).not.toHaveProperty('requestRejected');
  });
});
