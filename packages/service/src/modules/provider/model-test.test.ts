import { describe, it, expect, vi } from 'vitest';
import type { EffectiveModel } from '@routerly/shared';

const chat = vi.hoisted(() => vi.fn());
vi.mock('./registry.js', () => ({ getProviderAdapter: () => ({ chatCompletion: chat }) }));
const embed = vi.hoisted(() => vi.fn());
const embedProvider = vi.hoisted(() => vi.fn());
vi.mock('../embeddings/dispatch.js', () => ({ getEmbeddingProvider: (...a: unknown[]) => { embedProvider(...a); return { embed }; }, embeddingTypeFor: (p: string) => (p === 'ollama' || p === 'ollama-cloud' ? 'ollama' : 'openai'), }));
vi.mock('../decision/dispatch.js', () => ({ decide: vi.fn() }));

import { classifyTestError, testModelConfig, PING_MAX_TOKENS } from './model-test.js';

const model = (id: string, over: Partial<EffectiveModel> = {}): EffectiveModel =>
  ({ id: `openai/${id}`, upstreamModelId: id, provider: 'openai', connectionId: 'c', cost: { inputPerMillion: 0, outputPerMillion: 0 }, ...over }) as EffectiveModel;

describe('classifyTestError (real OpenAI errors, ROUT-862 probe)', () => {
  it.each([
    [{ status: 404, message: '404 The model `gpt-6.2-astra-law` does not exist or you do not have access to it.' }, 'model_not_offered'],
    [{ status: 404, message: '404 The model `o3-mini` has been deprecated' }, 'model_not_offered'],
    [{ status: 404, message: '404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-mythos-5-2"}}' }, 'model_not_offered'], // Anthropic (ROUT-870)
    [{ status: 404, message: '404 This is not a chat model and thus not supported in the v1/chat/completions endpoint.' }, 'not_chat_model'],
    [{ status: 404, message: '404 This model is only supported in v1/responses' }, 'not_chat_model'],
    [{ status: 400, message: '400 This model requires that either input content or output modality contain audio.' }, 'requires_audio'],
    [{ status: 400, code: 'unsupported_parameter', message: "400 Unsupported parameter: 'max_tokens'" }, 'unsupported_parameter'],
    [{ status: 401, message: '401 bad key' }, 'auth_failed'],
    [{ status: 429, message: '429 slow down' }, 'rate_limited'],
    [new Error('fetch failed'), 'unreachable'],
    [{ status: 500, message: 'boom' }, 'upstream_error'],
  ])('%j -> %s', (err, code) => expect(classifyTestError(err)).toBe(code));
});

describe('testModelConfig: refused OAuth token (ROUT-935)', () => {
  it('names the connection when an OAuth model answers 401', async () => {
    chat.mockRejectedValueOnce(Object.assign(new Error('401 {"error":{"message":"OAuth access token is invalid."}}'), { status: 401 }));
    const r = await testModelConfig(model('claude-haiku-4-5', { provider: 'anthropic-oauth', connectionLabel: 'Claude Max' } as Partial<EffectiveModel>));
    expect(r).toMatchObject({ ok: false, code: 'auth_failed' });
    expect(r.detail).toBe('The OAuth token of connection "Claude Max" is invalid or expired. Reconnect the account or save a new token.')
    expect(r.connection).toBe('Claude Max');
  });
  it('keeps the provider text for a 401 of an API-key model', async () => {
    chat.mockRejectedValueOnce(Object.assign(new Error('401 invalid x-api-key'), { status: 401 }));
    const r = await testModelConfig(model('gpt-5.1'));
    expect(r).toMatchObject({ ok: false, code: 'auth_failed', detail: '401 invalid x-api-key' });
    expect(r.connection).toBeUndefined();
  });
})

describe('testModelConfig: Ollama Cloud key (ROUT-649)', () => {
  it('says where to create the key when Ollama Cloud answers 401, never the key', async () => {
    chat.mockRejectedValueOnce(Object.assign(new Error('401 Unauthorized'), { status: 401 }));
    const r = await testModelConfig(model('gpt-oss:120b', { provider: 'ollama-cloud', endpoint: 'https://ollama.com/v1', apiKey: 'k-secret' } as Partial<EffectiveModel>));
    expect(r).toMatchObject({ ok: false, code: 'auth_failed' });
    expect(r.detail).toBe('401 Unauthorized (Ollama Cloud rejected the API key: create one at https://ollama.com/settings/keys)');
    expect(r.detail).not.toContain('k-secret');
  });
  it('keeps the plain text for a 401 of local ollama', async () => {
    chat.mockRejectedValueOnce(Object.assign(new Error('401 nope'), { status: 401 }));
    const r = await testModelConfig(model('llama3.1', { provider: 'ollama', endpoint: 'http://localhost:11434/v1' } as Partial<EffectiveModel>));
    expect(r.detail).toBe('401 nope');
  });
});

describe('testModelConfig', () => {
  it('pings a chat model with the 32 token budget; a length stop is ok', async () => {
    chat.mockResolvedValue({ choices: [{ finish_reason: 'length' }] });
    const r = await testModelConfig(model('gpt-5.1'));
    expect(r).toMatchObject({ ok: true, kind: 'chat' });
    expect(chat.mock.calls[0]![0]).toMatchObject({ max_tokens: PING_MAX_TOKENS });
    expect(PING_MAX_TOKENS).toBe(32);
  });
  it('a 400 output-limit answer from a reasoning model is a passed test, not upstream_error', async () => {
    const msg = '400 Could not finish the message because max_tokens or model output limit was reached. Please try again with higher max_tokens.';
    chat.mockRejectedValueOnce(Object.assign(new Error(msg), { status: 400 }));
    const r = await testModelConfig(model('o3'));
    expect(r).toMatchObject({ ok: true, kind: 'chat' });
    expect(r.code).toBeUndefined();
  });
  it('does not call the upstream for a kind the gateway cannot serve', async () => {
    chat.mockClear();
    for (const [id, kind] of [['gpt-realtime-2', 'realtime'], ['gpt-audio', 'audio'], ['gpt-5-pro', 'responses_only']] as const) {
      expect(await testModelConfig(model(id))).toEqual({ ok: false, latencyMs: 0, code: 'not_testable', kind });
    }
    expect(chat).not.toHaveBeenCalled();
  });
  it('probes an Ollama embedding model on /embeddings with the upstream id, never on chat (ROUT-1019)', async () => {
    chat.mockClear(); embed.mockResolvedValue({ embeddings: [[0.1]], inputTokens: 0 });
    const m = model('nomic-embed-text', { id: 'ollama/nomic-embed-text', provider: 'ollama', endpoint: 'http://taz:11434/v1', capabilities: { embedding: true } } as Partial<EffectiveModel>);
    expect(await testModelConfig(m)).toMatchObject({ ok: true, kind: 'embedding' });
    expect(embedProvider).toHaveBeenLastCalledWith('ollama', 'http://taz:11434/v1', undefined);
    expect(embed).toHaveBeenLastCalledWith(['ping'], 'nomic-embed-text');
    expect(chat).not.toHaveBeenCalled();
  });
  it('an embedding probe failure is classified like a chat one (ROUT-1019)', async () => {
    embed.mockRejectedValueOnce(Object.assign(new Error('Ollama embedding request failed (404): model "nomic-embed-text" not found'), { status: 404 }));
    const m = model('nomic-embed-text', { id: 'ollama/nomic-embed-text', provider: 'ollama', capabilities: { embedding: true } } as Partial<EffectiveModel>);
    expect(await testModelConfig(m)).toMatchObject({ ok: false, kind: 'embedding', code: 'model_not_offered', missing: true });
  });
  it('classifies an upstream failure and keeps the raw text as detail', async () => {
    chat.mockRejectedValue(Object.assign(new Error('404 The model `x` does not exist'), { status: 404 }));
    const r = await testModelConfig(model('x'));
    expect(r).toMatchObject({ ok: false, code: 'model_not_offered', detail: '404 The model `x` does not exist' });
  });
});

import { modelMissing } from './model-test.js'
describe('modelMissing', () => {
  it('is true for a 404 that names the model or says model_not_found', () => {
    expect(modelMissing({ status: 404, message: '404 The model `x` does not exist or you do not have access to it.' }, 'x')).toBe(true)
    expect(modelMissing({ status: 404, code: 'model_not_found', message: 'nope' }, 'x')).toBe(true)
  })
  it('is false for a bare 404, HTML, another model id, or another status', () => {
    expect(modelMissing({ status: 404, message: '404 Not Found' }, 'x')).toBe(false)
    expect(modelMissing({ status: 404, message: '<html>404 not found</html>' }, 'x')).toBe(false)
    expect(modelMissing({ status: 404, message: '404 The model `y` does not exist' }, 'x')).toBe(false)
    expect(modelMissing({ status: 400, message: 'The model `x` does not exist' }, 'x')).toBe(false)
  })
})
