import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ChatCompletionRequest, ModelConfig } from '@routerly/shared';
import { getCompatProfile, getProviderDescriptor } from './descriptor.js';
import { getProviderAdapter } from './registry.js';
import { minimaxBaseRespError } from './custom.js';
import { normalizeForModel } from './compat/normalize.js';
import { catalogListEntry } from '../catalog/sync.js';

afterEach(() => { vi.unstubAllGlobals(); });

const model = (): ModelConfig => ({ id: 'minimax/MiniMax-M3', name: 'MiniMax-M3', provider: 'minimax', endpoint: 'https://api.minimax.io/v1', apiKey: 'k', upstreamModelId: 'MiniMax-M3' }) as ModelConfig;
const plain = (extra: Record<string, unknown> = {}) => ({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...extra }) as unknown as ChatCompletionRequest;
const okJson = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body), body: null });
const sse = (frames: string[]) => ({
  ok: true, status: 200, headers: new Headers(), json: async () => ({}), text: async () => '',
  body: (async function* () { for (const f of frames) yield new TextEncoder().encode(f); })(),
});
const statusOf = (e: unknown) => (e as { status?: number } | undefined)?.status;
const drain = async (it: AsyncIterable<unknown>) => { const out: unknown[] = []; for await (const c of it) out.push(c); return out; };

describe('MiniMax descriptor (ROUT-975)', () => {
  it('is an OpenAI-protocol provider on api.minimax.io with reasoning_split by default', () => {
    expect(getProviderDescriptor('minimax')?.protocol).toBe('openai');
    expect(getProviderDescriptor('minimax')?.hosts).toEqual(['api.minimax.io']);
    expect(getCompatProfile('minimax')?.bodyDefaults).toEqual({ reasoning_split: true });
  });

  it('bodyDefaults fill only what the client did not send (a client value always wins)', () => {
    const forwarded = normalizeForModel(plain(), model()) as Record<string, unknown>;
    expect(forwarded.reasoning_split).toBe(true);
    const client = normalizeForModel(plain({ reasoning_split: false }), model()) as Record<string, unknown>;
    expect(client.reasoning_split).toBe(false);
  });

  it('a custom connection on api.minimax.io gets the same profile', () => {
    expect(getCompatProfile('custom', 'https://api.minimax.io/v1')?.bodyDefaults).toEqual({ reasoning_split: true });
  });
});

describe('MiniMax wire format (fetch level)', () => {
  it('sends reasoning_split true and gives the reasoning back on the next tool turn', async () => {
    const first = { id: 'a', choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: '', reasoning_content: 'think A', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'f', arguments: '{}' } }] } }], usage: {} };
    const f = vi.fn().mockResolvedValueOnce(okJson(first)).mockResolvedValueOnce(okJson({ choices: [], usage: {} }));
    vi.stubGlobal('fetch', f);
    const a = getProviderAdapter(model());
    await a.chatCompletion(plain({ tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }] }), model());
    await a.chatCompletion({
      model: 'm',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'r' },
      ],
      tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    } as unknown as ChatCompletionRequest, model());
    const second = JSON.parse(f.mock.calls[1]![1].body as string);
    expect(second.reasoning_split).toBe(true);
    expect(second.messages[1].reasoning_content).toBe('think A');
  });

  it('HTTP 200 with base_resp error becomes an error with the mapped status (1002 → 429)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okJson({ base_resp: { status_code: 1002, status_msg: 'rate limit' } })));
    const err = await getProviderAdapter(model()).chatCompletion(plain(), model()).catch(e => e);
    expect(err.status).toBe(429);
    expect(err.error.error.code).toBe('1002');
  });

  it('an SSE frame carrying base_resp (no choices) fails before any chunk', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(['data: {"base_resp":{"status_code":1004,"status_msg":"auth"}}\n\n'])));
    const err = await drain(getProviderAdapter(model()).streamCompletion(plain({ stream: true }), model())).catch(e => e);
    expect(err.status).toBe(401);
  });

  it('a plain JSON answer to a stream request with base_resp is an error, not an empty stream', async () => {
    const body = JSON.stringify({ base_resp: { status_code: 2013, status_msg: 'invalid params' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse([body])));
    const err = await drain(getProviderAdapter(model()).streamCompletion(plain({ stream: true }), model())).catch(e => e);
    expect(err.status).toBe(400);
  });

  it('a normal stream is passed through unchanged', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse(['data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', 'data: [DONE]\n\n'])));
    const chunks = await drain(getProviderAdapter(model()).streamCompletion(plain({ stream: true }), model()));
    expect(chunks).toEqual([{ choices: [{ delta: { content: 'hi' } }] }]);
  });
});

describe('minimaxBaseRespError', () => {
  it('maps the documented codes and sends unknown ones to 502', () => {
    expect(statusOf(minimaxBaseRespError({ base_resp: { status_code: 1008, status_msg: 'balance' } }, 'minimax'))).toBe(402);
    expect(statusOf(minimaxBaseRespError({ base_resp: { status_code: 2049, status_msg: 'key' } }, 'minimax'))).toBe(401);
    expect(statusOf(minimaxBaseRespError({ base_resp: { status_code: 2022, status_msg: 'model' } }, 'minimax'))).toBe(404);
    expect(statusOf(minimaxBaseRespError({ base_resp: { status_code: 9999, status_msg: '?' } }, 'minimax'))).toBe(502);
  });

  it('is silent on success, on answers with choices, and on bodies without base_resp', () => {
    expect(minimaxBaseRespError({ base_resp: { status_code: 0, status_msg: 'success' } }, 'minimax')).toBeUndefined();
    expect(minimaxBaseRespError({ base_resp: { status_code: 1002 }, choices: [{}] }, 'minimax')).toBeUndefined();
    expect(minimaxBaseRespError({ choices: [] }, 'minimax')).toBeUndefined();
    expect(minimaxBaseRespError(null, 'minimax')).toBeUndefined();
  });
});

describe('MiniMax catalog entry (ROUT-975)', () => {
  it('lists the M3 price tier above 512k input tokens per 1k, next to the base price', () => {
    const entry = catalogListEntry('minimax', {
      id: 'MiniMax-M3', input: 0.3, output: 1.2, cache: 0.06, contextWindow: 1000000,
      pricingTiers: [{ metric: 'context_tokens', above: 512000, input: 0.6, output: 2.4, cache: 0.12 }],
    });
    expect(entry.pricing).toEqual({ inputPer1kTokens: 0.0003, outputPer1kTokens: 0.0012 });
    expect(entry.pricingTiers).toEqual([{ metric: 'context_tokens', above: 512000, inputPer1kTokens: 0.0006, outputPer1kTokens: 0.0024 }]);
    expect(entry.contextWindow).toBe(1000000);
  });
});
