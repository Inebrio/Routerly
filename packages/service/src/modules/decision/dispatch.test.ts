import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ModelConfig } from '@routerly/shared';
import { decide, decideSafe, decisionTraceEntry, decisionErrorCode } from './dispatch.js';

const model = { id: 'typesafe/jev-latest', provider: 'typesafe', apiKey: 'k-secret', upstreamModelId: 'jev-latest', cost: { inputPerMillion: 0, outputPerMillion: 0 } } as unknown as ModelConfig;
const q = { q1: { type: 'noul' as const, instructions: 'Yes?' } };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.unstubAllGlobals());

describe('decision dispatch', () => {
  it('parses noul, choice and score answers and usage', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(200, {
      model: 'jev-1',
      answers: {
        a: { type: 'noul', noul: 0.9 },
        b: { type: 'choice', choice: 'x', confidence: 0.8, probabilities: { x: 0.8, y: 0.2 } },
        c: { type: 'score', score: 3.2, confidence: 0.7, legend: {}, probabilities: { '1': 0.1 } },
      },
      usage: { input_tokens: 12, output_tokens: 0 },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await decide(model, 'hello', q);
    expect(r.answers['a']).toEqual({ type: 'noul', probability: 0.9 });
    expect(r.answers['b']).toMatchObject({ type: 'choice', choice: 'x', confidence: 0.8 });
    expect(r.answers['c']).toMatchObject({ type: 'score', score: 3.2 });
    expect(r.inputTokens).toBe(12);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.typesafe.ai/v1/systemone');
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer k-secret');
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'jev-latest', state: 'hello' });
  });

  it('decideSafe: 401 returns ok:false without leaking the key', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(401, { detail: { error_type: 'authentication_error', message: 'Cannot authenticate' } })));
    const r = await decideSafe(model, 's', q);
    expect(r).toMatchObject({ ok: false, timedOut: false });
    expect((r as { error: string }).error).toBe('HTTP 401: Cannot authenticate');
    expect(JSON.stringify(r)).not.toContain('k-secret');
  });

  it('decideSafe: 422 list, network error, malformed JSON, unknown provider never throw', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(422, { detail: [{ loc: ['body'], msg: 'bad', type: 'x' }] })));
    expect(await decideSafe(model, 's', q)).toMatchObject({ ok: false, error: 'HTTP 422: bad' });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    expect(await decideSafe(model, 's', q)).toMatchObject({ ok: false, error: 'fetch failed' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not json', { status: 200 })));
    expect(await decideSafe(model, 's', q)).toMatchObject({ ok: false });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(200, { answers: { a: { type: 'weird' } } })));
    expect(await decideSafe(model, 's', q)).toMatchObject({ ok: false });
    expect(await decideSafe({ ...model, provider: 'openai' } as ModelConfig, 's', q)).toMatchObject({ ok: false });
  });

  it('decideSafe: timeout is reported', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('t', 'TimeoutError')));
    expect(await decideSafe(model, 's', q, { timeoutMs: 5 })).toMatchObject({ ok: false, timedOut: true });
  });
});

describe('decisionTraceEntry', () => {
  it('reports a failed call as an error entry without the key, success with usage', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(401, { error: { type: 'authentication_error', message: 'bad key' } })));
    const bad = await decideSafe(model, 'x', q);
    const e = decisionTraceEntry(model, bad);
    expect(e.message).toBe('decision:error');
    expect(e.details['model']).toBe('typesafe/jev-latest');
    expect(String(e.details['error'])).toContain('401');
    expect(JSON.stringify(e)).not.toContain('k-secret');
    const ok = decisionTraceEntry(model, { ok: true, result: { model: 'jev', answers: {}, inputTokens: 5, outputTokens: 0, latencyMs: 90 } });
    expect(ok).toMatchObject({ message: 'decision:ok', details: { latencyMs: 90, inputTokens: 5 } });
  });

  it('carries the purpose of the caller, decision when not given (ROUT-1102)', () => {
    const ok = { ok: true as const, result: { model: 'jev', answers: {}, inputTokens: 5, outputTokens: 0, latencyMs: 90 } };
    const bad = { ok: false as const, error: 'x', latencyMs: 1, timedOut: false };
    expect(decisionTraceEntry(model, ok).details['purpose']).toBe('decision');
    expect(decisionTraceEntry(model, ok, 'ranking').details['purpose']).toBe('ranking');
    expect(decisionTraceEntry(model, bad, 'call-config').details['purpose']).toBe('call-config');
  });
});

describe('decisionTraceEntry cost (ROUT-893)', () => {
  const ok = { ok: true as const, result: { model: 'jev', inputTokens: 1000, outputTokens: 500, latencyMs: 4, answers: {} } };
  it('is the price of the tokens, null when not tracked, 0 on failure', () => {
    const priced = { ...model, cost: { inputPerMillion: 1, outputPerMillion: 2 } };
    expect(decisionTraceEntry(priced, ok).details.totalCostUsd).toBe(0.002);
    const { cost: _cost, ...untracked } = model;
    expect(decisionTraceEntry(untracked as ModelConfig, ok).details.totalCostUsd).toBeNull();
    expect(decisionTraceEntry(untracked as ModelConfig, { ok: false, error: 'x', latencyMs: 1, timedOut: true }).details.totalCostUsd).toBe(0);
    expect(decisionTraceEntry(untracked as ModelConfig, { ok: false, error: 'The operation was aborted due to timeout', latencyMs: 1, timedOut: true }).details.code).toBe('timeout');
    expect(decisionTraceEntry(untracked as ModelConfig, { ok: false, error: 'fetch failed', latencyMs: 1, timedOut: false }).details.code).toBe('unreachable');
    // A chat decision model (e.g. Ollama) fails through the provider SDK, which says "Connection error." (ROUT-1016).
    expect(decisionTraceEntry(untracked as ModelConfig, { ok: false, error: 'Connection error.', latencyMs: 1, timedOut: false }).details.code).toBe('unreachable');
    expect(decisionTraceEntry(untracked as ModelConfig, { ok: false, error: '401 invalid key', latencyMs: 1, timedOut: false }).details.code).toBe('upstream_error');
  });
});

describe('decision dispatch: faults for the resilience store (ROUT-1086)', () => {
  it('a 429 of the decision service keeps its status and retry-after and is classified as a rate limit', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: 'slow down' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '45' } })));
    const out = await decideSafe(model, 'hello', q);
    expect(out).toMatchObject({ ok: false, timedOut: false, fault: { category: 'rate-limit', retryAfterMs: 45_000 } });
  });

  it('a 401 is an auth fault; a network failure is a server fault', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(401, { detail: 'bad key' })));
    expect(await decideSafe(model, 'hello', q)).toMatchObject({ ok: false, fault: { category: 'auth' } });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    expect(await decideSafe(model, 'hello', q)).toMatchObject({ ok: false, fault: { category: 'server' } });
  });

  it('our own deadline (a timeout) carries no fault: the provider did not fail', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })));
    const out = await decideSafe(model, 'hello', q);
    expect(out).toMatchObject({ ok: false, timedOut: true });
    expect(out).not.toHaveProperty('fault');
  });
});

describe('typesafe: the body fails after the status line (ROUT-1004)', () => {
  const broken = (status: number, err: Error, headers: Record<string, string> = {}) =>
    new Response(new ReadableStream({ start: c => c.error(err) }), { status, headers });
  const ask = async (res: Response) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));
    const r = await decideSafe(model, 's', q);
    if (r.ok) throw new Error('expected a failure');
    return r;
  };

  it('a deadline while reading the body is a timeout with no fault', async () => {
    const r = await ask(broken(200, new DOMException('The operation was aborted due to timeout', 'TimeoutError')));
    expect(r.timedOut).toBe(true);
    expect(r.fault).toBeUndefined();
    expect(decisionErrorCode(r)).toBe('timeout');
  });

  it('a body that is not JSON says so', async () => {
    const r = await ask(new Response('not json', { status: 200 }));
    expect(r.error).toBe('Malformed response: the answer is not JSON');
  });

  it('a connection dropped during the body is unreachable', async () => {
    const r = await ask(broken(200, new TypeError('terminated')));
    expect(r.error).toBe('terminated');
    expect(decisionErrorCode(r)).toBe('unreachable');
  });

  it('JSON without answers is still "missing answers"', async () => {
    expect((await ask(json(200, {}))).error).toBe('Malformed response: missing answers');
  });

  it('an HTTP error with an unreadable body keeps its status and rate limit', async () => {
    const r = await ask(broken(429, new TypeError('terminated'), { 'retry-after': '30' }));
    expect(r.error).toMatch(/^HTTP 429/);
    expect(r.fault).toMatchObject({ category: 'rate-limit', retryAfterMs: 30_000 });
  });
});
