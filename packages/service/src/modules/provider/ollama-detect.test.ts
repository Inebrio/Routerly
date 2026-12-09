import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ModelInstance, ProviderConnection } from '@routerly/shared';

vi.mock('../config/loader.js', () => {
  const store: Record<string, unknown> = {};
  const readConfig = vi.fn(async (key: string) => structuredClone(store[key] ?? []));
  const writeConfig = vi.fn(async (key: string, value: unknown) => { store[key] = structuredClone(value); });
  const updateConfig = vi.fn(async (key: string, mutate: (current: unknown) => unknown) => {
    const current = await readConfig(key);
    const next = await mutate(current);
    if (next !== current) await writeConfig(key, next);
    return next;
  });
  return { readConfig, writeConfig, updateConfig, __store: store };
});

import * as loader from '../config/loader.js';
import { parseOllamaShow, ollamaShowUrl, detectModelReasoning, refreshDetectedReasoning } from './ollama-detect.js';

const store = (loader as unknown as { __store: Record<string, unknown> }).__store;
const now = new Date('2026-12-09T10:00:00.000Z');
const at = now.toISOString();

const SHOW = {
  qwen3: { capabilities: ['completion', 'tools', 'thinking'], model_info: { 'general.architecture': 'qwen3' }, details: { family: 'qwen3' } },
  gptoss: { capabilities: ['completion', 'tools', 'thinking'], model_info: { 'general.architecture': 'gptoss' }, details: { family: 'gptoss' } },
  llama: { capabilities: ['completion', 'tools'], model_info: { 'general.architecture': 'llama' }, details: { family: 'llama' } },
};

const conn = (over: Partial<ProviderConnection> = {}): ProviderConnection =>
  ({ id: 'c1', providerId: 'ollama', label: 'ollama', endpoint: 'http://h:11434/v1/', credentials: {}, enabled: true, ...over }) as ProviderConnection;
const inst = (id: string, over: Partial<ModelInstance> = {}): ModelInstance =>
  ({ id: `ollama/${id}`, connectionId: 'c1', upstreamModelId: id, contextWindow: 0, ...over });

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('parseOllamaShow', () => {
  it('reads thinking from capabilities and the levels from the architecture table', () => {
    expect(parseOllamaShow(SHOW.qwen3, now)).toEqual({ thinking: true, source: 'ollama', at });
    expect(parseOllamaShow(SHOW.gptoss, now)).toEqual({ thinking: true, levels: ['low', 'medium', 'high'], source: 'ollama', at });
    expect(parseOllamaShow(SHOW.llama, now)).toEqual({ thinking: false, source: 'ollama', at });
  });
  it('falls back to details.family, and an unknown architecture stays boolean', () => {
    expect(parseOllamaShow({ capabilities: ['thinking'], details: { family: 'gptoss' } }, now)?.levels).toEqual(['low', 'medium', 'high']);
    expect(parseOllamaShow({ capabilities: ['thinking'], model_info: { 'general.architecture': 'brandnew' } }, now)).toEqual({ thinking: true, source: 'ollama', at });
  });
  it('levels are never set on a model that does not think', () => {
    expect(parseOllamaShow({ capabilities: ['completion'], model_info: { 'general.architecture': 'gptoss' } }, now)).toEqual({ thinking: false, source: 'ollama', at });
  });
  it('returns null without a capabilities array (old Ollama)', () => {
    expect(parseOllamaShow({ details: { family: 'llama' } }, now)).toBeNull();
    expect(parseOllamaShow('nope', now)).toBeNull();
    expect(parseOllamaShow({ capabilities: 'thinking' }, now)).toBeNull();
  });
});

describe('ollamaShowUrl', () => {
  it('drops trailing slashes and /v1, defaults to the local Ollama', () => {
    expect(ollamaShowUrl('http://h:11434/v1/')).toBe('http://h:11434/api/show');
    expect(ollamaShowUrl('http://h:11434')).toBe('http://h:11434/api/show');
    expect(ollamaShowUrl('https://ollama.com/v1')).toBe('https://ollama.com/api/show');
    expect(ollamaShowUrl(undefined)).toBe('http://localhost:11434/api/show');
  });
});

describe('detectModelReasoning', () => {
  it('POSTs the upstream model to /api/show, without a key on local Ollama', async () => {
    const fetchImpl = vi.fn(async () => json(200, SHOW.gptoss));
    const r = await detectModelReasoning(inst('gpt-oss:20b'), conn(), { fetchImpl, now: () => now });
    expect(r).toEqual({ ok: true, detected: { thinking: true, levels: ['low', 'medium', 'high'], source: 'ollama', at } });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://h:11434/api/show');
    expect(JSON.parse(init.body as string)).toEqual({ model: 'gpt-oss:20b' });
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
  });
  it('sends the connection key as Bearer on ollama-cloud, at the default endpoint', async () => {
    const fetchImpl = vi.fn(async () => json(200, SHOW.qwen3));
    await detectModelReasoning(inst('qwen3:4b'), conn({ providerId: 'ollama-cloud', endpoint: '', credentials: { apiKey: 'sk-secret' } }), { fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://ollama.com/api/show');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-secret');
  });
  it.each([
    [401, 'unauthorized'], [403, 'unauthorized'], [404, 'not_found'], [500, 'bad_response'],
  ] as const)('HTTP %i -> %s', async (status, reason) => {
    const r = await detectModelReasoning(inst('x'), conn(), { fetchImpl: async () => json(status, { error: 'no' }) });
    expect(r).toEqual({ ok: false, reason });
  });
  it('a response without capabilities is bad_response', async () => {
    expect(await detectModelReasoning(inst('x'), conn(), { fetchImpl: async () => json(200, { details: {} }) })).toEqual({ ok: false, reason: 'bad_response' });
    expect(await detectModelReasoning(inst('x'), conn(), { fetchImpl: async () => new Response('not json', { status: 200 }) })).toEqual({ ok: false, reason: 'bad_response' });
  });
  it('a network error is offline, an abort after the timeout is timeout; never throws', async () => {
    expect(await detectModelReasoning(inst('x'), conn(), { fetchImpl: async () => { throw new TypeError('fetch failed'); } })).toEqual({ ok: false, reason: 'offline' });
    const hang = (_u: unknown, init?: RequestInit) => new Promise<Response>((_r, reject) =>
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    expect(await detectModelReasoning(inst('x'), conn(), { fetchImpl: hang as typeof fetch, timeoutMs: 20 })).toEqual({ ok: false, reason: 'timeout' });
  });
  it('never puts the key in the outcome or the logs', async () => {
    const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const results = [
      await detectModelReasoning(inst('x'), conn({ providerId: 'ollama-cloud', credentials: { apiKey: 'sk-secret' } }), { fetchImpl: async () => json(401, { error: 'bad key sk-secret' }) }),
      await detectModelReasoning(inst('x'), conn({ providerId: 'ollama-cloud', credentials: { apiKey: 'sk-secret' } }), { fetchImpl: async () => { throw new Error('boom sk-secret'); } }),
    ];
    expect(JSON.stringify(results)).not.toContain('sk-secret');
    for (const s of spies) { expect(JSON.stringify(s.mock.calls)).not.toContain('sk-secret'); s.mockRestore(); }
  });
});

describe('refreshDetectedReasoning', () => {
  beforeEach(() => { for (const k of Object.keys(store)) delete store[k]; });

  it('writes only detectedDefaults: capabilities, thinkingLevel and fieldOverrides stay as they are', async () => {
    store.connections = [conn()];
    store.instances = [inst('qwen3:4b', {
      capabilities: { thinking: true, thinkingLevel: 'high', tools: true },
      fieldOverrides: { capabilities: true, contextWindow: true },
    })];
    const summary = await refreshDetectedReasoning({}, { fetchImpl: async () => json(200, SHOW.llama), now: () => now });
    expect(summary).toEqual({ detected: ['ollama/qwen3:4b'], unchanged: [], failed: [] });
    expect((store.instances as ModelInstance[])[0]).toEqual(inst('qwen3:4b', {
      capabilities: { thinking: true, thinkingLevel: 'high', tools: true },
      fieldOverrides: { capabilities: true, contextWindow: true },
      detectedDefaults: { thinking: false, source: 'ollama', at },
    }));
  });

  it('a failure keeps the previous detected value; the same answer is unchanged (no write)', async () => {
    const prev = { thinking: true, source: 'ollama' as const, at: '2026-12-01T00:00:00.000Z' };
    store.connections = [conn()];
    store.instances = [inst('a', { detectedDefaults: prev }), inst('b', { detectedDefaults: prev })];
    const write = vi.mocked(loader.writeConfig); write.mockClear();
    const fetchImpl = vi.fn(async (_u: unknown, init?: RequestInit) =>
      JSON.parse(String(init?.body)).model === 'a' ? json(404, {}) : json(200, SHOW.qwen3));
    const summary = await refreshDetectedReasoning({}, { fetchImpl: fetchImpl as unknown as typeof fetch, now: () => now });
    expect(summary).toEqual({ detected: [], unchanged: ['ollama/b'], failed: [{ modelId: 'ollama/a', reason: 'not_found' }] });
    expect((store.instances as ModelInstance[]).map(i => i.detectedDefaults)).toEqual([prev, prev]);
    expect(write).not.toHaveBeenCalled();
  });

  it('Ollama offline: one call per connection, every model failed, no throw', async () => {
    store.connections = [conn()];
    store.instances = Array.from({ length: 6 }, (_, i) => inst(`m${i}`));
    const fetchImpl = vi.fn(async () => { throw new TypeError('fetch failed'); });
    const summary = await refreshDetectedReasoning({}, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(summary.failed).toEqual(Array.from({ length: 6 }, (_, i) => ({ modelId: `ollama/m${i}`, reason: 'offline' })));
    expect((store.instances as ModelInstance[]).every(i => i.detectedDefaults === undefined)).toBe(true);
  });

  it('401 on the first model fails the whole connection with one call; 404 does not', async () => {
    store.connections = [conn()];
    store.instances = Array.from({ length: 6 }, (_, i) => inst(`m${i}`));
    const unauthorized = vi.fn(async () => json(401, {}));
    expect((await refreshDetectedReasoning({}, { fetchImpl: unauthorized })).failed.every(f => f.reason === 'unauthorized')).toBe(true);
    expect(unauthorized).toHaveBeenCalledTimes(1);
    const notFound = vi.fn(async () => json(404, {}));
    await refreshDetectedReasoning({}, { fetchImpl: notFound });
    expect(notFound).toHaveBeenCalledTimes(6);
  });

  it('keeps at most 4 probes in flight', async () => {
    store.connections = [conn()];
    store.instances = Array.from({ length: 12 }, (_, i) => inst(`m${i}`));
    let inFlight = 0; let max = 0;
    const fetchImpl = vi.fn(async () => {
      inFlight++; max = Math.max(max, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight--;
      return json(200, SHOW.qwen3);
    });
    const summary = await refreshDetectedReasoning({}, { fetchImpl });
    expect(summary.detected).toHaveLength(12);
    expect(max).toBeLessThanOrEqual(4);
  });

  it('never calls nor changes models of other providers or of disabled connections', async () => {
    store.connections = [conn(), conn({ id: 'c2', providerId: 'openai', label: 'openai' }), conn({ id: 'c3', label: 'off', enabled: false })];
    const other = inst('gpt-4o', { id: 'openai/gpt-4o', connectionId: 'c2', capabilities: { thinking: true } });
    const off = inst('q', { id: 'off/q', connectionId: 'c3' });
    store.instances = [other, off];
    const fetchImpl = vi.fn(async () => json(200, SHOW.qwen3));
    expect(await refreshDetectedReasoning({}, { fetchImpl })).toEqual({ detected: [], unchanged: [], failed: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(store.instances).toEqual([other, off]);
  });

  it('filters by connection, by catalogSync and by model ids', async () => {
    store.connections = [conn(), conn({ id: 'c2', label: 'o2', catalogSync: true })];
    store.instances = [inst('a'), inst('b', { id: 'o2/b', connectionId: 'c2' })];
    const fetchImpl = vi.fn(async () => json(200, SHOW.qwen3));
    expect((await refreshDetectedReasoning({ connectionId: 'c1' }, { fetchImpl })).detected).toEqual(['ollama/a']);
    expect((await refreshDetectedReasoning({ catalogSyncOnly: true }, { fetchImpl })).detected).toEqual(['o2/b']);
    expect((await refreshDetectedReasoning({ modelIds: ['o2/b'] }, { fetchImpl })).unchanged).toEqual(['o2/b']);
  });

  it('does not write onto a model that changed upstream or was removed while probing', async () => {
    store.connections = [conn()];
    store.instances = [inst('a'), inst('b')];
    const fetchImpl = vi.fn(async () => {
      // The operator rebinds a and deletes b while the probe is in flight.
      store.instances = [inst('other', { id: 'ollama/a' })];
      return json(200, SHOW.qwen3);
    });
    await refreshDetectedReasoning({}, { fetchImpl });
    expect(store.instances).toEqual([inst('other', { id: 'ollama/a' })]);
  });
});
