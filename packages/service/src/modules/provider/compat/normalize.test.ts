import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ChatCompletionRequest, ModelConfig } from '@routerly/shared';
import { normalizeRequest, normalizeForModel, sanitizeSchema, upstreamModelName } from './normalize.js';
import { getProviderDescriptor } from '../descriptor.js';
import { getProviderAdapter } from '../registry.js';

afterEach(() => { vi.unstubAllGlobals(); });

const schema = { type: 'object', properties: { path: { type: 'string', pattern: '^[^\\0]*$' }, pattern: { type: 'string' }, list: { type: 'array', items: { type: 'string', pattern: 'x' } } } };
const tools = [{ type: 'function', function: { name: 'Artifact', parameters: schema } }];
const history = [
  { role: 'user', content: 'go' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'r' },
];
const req = (extra: Record<string, unknown> = {}) => ({ model: 'm', messages: history, tools, ...extra }) as unknown as ChatCompletionRequest;
const model = (provider: string): ModelConfig => ({ id: `${provider}/m`, name: 'm', provider, endpoint: 'http://x/v1', apiKey: 'k' }) as ModelConfig;

describe('sanitizeSchema', () => {
  it('drops the keyword recursively and keeps a property named like it', () => {
    expect(sanitizeSchema(schema, ['pattern'])).toEqual({ type: 'object', properties: { path: { type: 'string' }, pattern: { type: 'string' }, list: { type: 'array', items: { type: 'string' } } } });
  });
});

describe('normalizeRequest — every registered provider follows its profile', () => {
  const ids = ['openai', 'openai-oauth', 'anthropic', 'anthropic-oauth', 'gemini', 'ollama', 'deepseek', 'groq', 'together', 'perplexity', 'xai', 'mistral', 'cohere', 'fireworks', 'cerebras', 'zerogpu', 'deepinfra', 'azure-openai', 'bedrock', 'vertex', 'custom'];
  for (const id of ids) {
    it(`${id}: tool schema keywords`, () => {
      const drop = getProviderDescriptor(id)?.compat?.schemaDropKeywords ?? [];
      const sent = JSON.stringify(normalizeForModel(req(), model(id)).tools);
      for (const k of ['pattern']) {
        expect(sent.includes(`"${k}":"`)).toBe(!drop.includes(k));
      }
      expect(sent).toContain('"pattern":{"type":"string"}'); // argument named pattern is never dropped
    });
    it(`${id}: reasoning passback`, () => {
      const pb = getProviderDescriptor(id)?.compat?.reasoningPassback;
      const out = normalizeForModel(req(), model(id)) as unknown as Record<string, unknown>;
      expect(out.thinking).toEqual(pb ? { type: 'disabled' } : undefined);
    });
  }
  it('custom connection on a known host gets that provider profile (deepseek, ROUT-703)', () => {
    const on = (endpoint: string) => ({ ...model('custom'), endpoint }) as ModelConfig;
    const sent = (m: ModelConfig) => JSON.stringify((normalizeForModel(req(), m) as any).tools);
    expect(sent(on('https://api.deepseek.com/v1'))).not.toContain('"pattern":"');
    expect((normalizeForModel(req(), on('https://API.DeepSeek.com/v1')) as any).thinking).toEqual({ type: 'disabled' });
    expect(sent(on('https://other.example/v1'))).toContain('"pattern":"');
    expect(sent(on('not a url'))).toContain('"pattern":"');
  });
  it('does not mutate and returns the same object when nothing applies', () => {
    const r = req();
    expect(normalizeRequest(r, undefined)).toBe(r);
    const before = JSON.stringify(r);
    normalizeForModel(r, model('openai-oauth'));
    expect(JSON.stringify(r)).toBe(before);
  });
  it('reasoning passback leaves the request alone with reasoning_content, no tools, or a client choice', () => {
    const m = model('deepseek');
    const withR = [history[0], { ...history[1], reasoning_content: 'r' }, history[2]];
    expect((normalizeForModel(req({ messages: withR }), m) as any).thinking).toBeUndefined();
    expect((normalizeForModel(req({ tools: undefined }), m) as any).thinking).toBeUndefined();
    expect((normalizeForModel(req({ thinking: { type: 'enabled' } }), m) as any).thinking).toEqual({ type: 'enabled' });
  });
  it('toolsDefaults (ROUT-669): openai gpt-5.6+/gpt-6+ with tools and no effort get reasoning_effort none', () => {
    const eff = (id: string, extra: Record<string, unknown> = {}, provider = 'openai') =>
      (normalizeForModel(req(extra), { ...model(provider), id: `${provider}/${id}` }) as any).reasoning_effort;
    for (const id of ['gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-6-sol', 'gpt-6.1-sol']) expect(eff(id)).toBe('none');
    for (const id of ['gpt-5.2', 'gpt-5.5', 'gpt-5', 'gpt-4o', 'o3']) expect(eff(id)).toBeUndefined();
    expect(eff('gpt-5.6-terra', { reasoning_effort: 'low' })).toBe('low');
    expect(eff('gpt-5.6-terra', { tools: undefined })).toBeUndefined();
    expect(eff('gpt-5.6-terra', {}, 'azure-openai')).toBeUndefined();
    expect(eff('gpt-5.6-terra', {}, 'openai-oauth')).toBeUndefined();
  });
  it('toolsDefaults honours upstreamModelId', () => {
    const m = { ...model('openai'), id: 'openai/alias', upstreamModelId: 'gpt-5.6-terra' } as ModelConfig;
    expect((normalizeForModel(req(), m) as any).reasoning_effort).toBe('none');
  });
  it('dropParams removes top-level params', () => {
    const out = normalizeRequest({ model: 'm', messages: [], temperature: 1, top_p: 1 } as any, { dropParams: ['temperature'] });
    expect(out).toEqual({ model: 'm', messages: [], top_p: 1 });
  });
  it('dropMessageFields removes rejected fields from every message without mutating the input', () => {
    const withRd = { model: 'm', messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok', reasoning_details: [{ type: 'reasoning.text', text: 't' }] },
    ] } as any;
    const before = JSON.stringify(withRd);
    const out = normalizeRequest(withRd, { dropMessageFields: ['reasoning_details'] });
    expect(out.messages[0]).toEqual({ role: 'user', content: 'hi' });
    expect(JSON.stringify(out.messages)).not.toContain('reasoning_details');
    expect(JSON.stringify(withRd)).toBe(before);
    // the groq profile drops it end-to-end
    expect(JSON.stringify(normalizeForModel(withRd, model('groq')).messages)).not.toContain('reasoning_details');
  });
  it('groq: drops reasoning_content too — groq 400s on it as well', () => {
    const withRc = { model: 'm', messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok', reasoning_content: 'thinking' },
    ] } as any;
    const before = JSON.stringify(withRc);
    const out = normalizeForModel(withRc, model('groq'));
    expect(JSON.stringify(out.messages)).not.toContain('reasoning_content');
    expect(out.messages[1]).toEqual({ role: 'assistant', content: 'ok' });
    expect(JSON.stringify(withRc)).toBe(before);
    // a provider that wants the reasoning passback keeps its own field
    const ds = normalizeForModel({ ...withRc, thinking: { type: 'enabled' } } as any, model('deepseek'));
    expect(JSON.stringify(ds.messages)).toContain('reasoning_content');
  });
});

describe('getProviderAdapter applies the profile on the real adapter (fetch level)', () => {
  it('groq: stream body drops reasoning_details the upstream rejects with 400', async () => {
    const f = vi.fn().mockResolvedValue({ ok: true, status: 200, headers: new Headers(), json: async () => ({ choices: [], usage: {} }), body: (async function* () { yield new TextEncoder().encode('data: [DONE]\n'); })() });
    vi.stubGlobal('fetch', f);
    const withRd = { model: 'm', messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok', reasoning_details: [{ type: 'reasoning.text', text: 't' }], reasoning_content: 'thinking' },
    ] } as any;
    const a = getProviderAdapter(model('groq'));
    for await (const _ of a.streamCompletion(withRd, model('groq'))) { /* drain */ }
    expect(f).toHaveBeenCalledTimes(1);
    const call = f.mock.calls.at(0);
    if (!call) throw new Error('fetch was not called');
    expect(String(call[1].body)).not.toContain('reasoning_details');
    expect(String(call[1].body)).not.toContain('reasoning_content');
  });
  it('deepseek: chat and stream bodies carry thinking disabled', async () => {
    const f = vi.fn().mockResolvedValue({ ok: true, status: 200, headers: new Headers(), json: async () => ({ choices: [], usage: {} }), body: (async function* () { yield new TextEncoder().encode('data: [DONE]\n'); })() });
    vi.stubGlobal('fetch', f);
    const a = getProviderAdapter(model('deepseek'));
    await a.chatCompletion(req(), model('deepseek'));
    for await (const _ of a.streamCompletion(req(), model('deepseek'))) { /* drain */ }
    for (const c of f.mock.calls) expect(JSON.parse(c[1].body as string).thinking).toEqual({ type: 'disabled' });
  });
});

// ROUT-704: reasoning round-trip. A mock upstream answers 400 when an assistant turn with tool_calls
// reaches it in thinking mode without reasoning_content, exactly as DeepSeek did.
describe('reasoning round-trip (ROUT-704)', () => {
  const sse = (chunks: unknown[]) => (async function* () {
    for (const c of chunks) yield new TextEncoder().encode(`data: ${JSON.stringify(c)}\n`);
    yield new TextEncoder().encode('data: [DONE]\n');
  })();
  const turn1 = (id: string) => ({ id: 'x', model: 'm', choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, reasoning_content: `why-${id}`, tool_calls: [{ id, type: 'function', function: { name: 'f', arguments: '{}' } }] } }] });
  const cont = (id: string, extra: Record<string, unknown> = {}) => req({
    messages: [history[0], { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', tool_call_id: id, content: 'r' }],
    ...extra,
  });
  let sent: Record<string, any>[];
  const upstream = (first: (body: any) => unknown) => {
    sent = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      sent.push(body);
      const bad = body.thinking?.type !== 'disabled' && body.messages.some((m: any) => m.role === 'assistant' && m.tool_calls && typeof m.reasoning_content !== 'string');
      if (bad) return { ok: false, status: 400, headers: new Headers(), text: async () => '{"error":"The reasoning_content in the thinking mode must be passed back to the API."}' };
      const out = body.stream ? { body: sse((first(body) as any[])) } : { json: async () => first(body) };
      return { ok: true, status: 200, headers: new Headers(), ...out };
    }));
  };

  it('non-stream: reasoning from the previous response is restored, thinking stays on', async () => {
    upstream(() => turn1('call_a'));
    const a = getProviderAdapter(model('deepseek'));
    await a.chatCompletion(req(), model('deepseek'));
    await a.chatCompletion(cont('call_a'), model('deepseek')); // would be 400 without restore (and not disabled)
    expect(sent[1]!.messages[1].reasoning_content).toBe('why-call_a');
    expect(sent[1]).not.toHaveProperty('thinking');
  });
  it('stream: deltas are passed through unchanged and the reasoning is remembered', async () => {
    const chunks = [
      { choices: [{ delta: { reasoning_content: 'th' } }] },
      { choices: [{ delta: { reasoning_content: 'ink' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_s', type: 'function', function: { name: 'f', arguments: '{}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ];
    upstream(() => chunks);
    const a = getProviderAdapter(model('deepseek'));
    const got: unknown[] = [];
    for await (const c of a.streamCompletion({ ...req(), stream: true }, model('deepseek'))) got.push(c);
    expect(got).toEqual(chunks);
    await a.chatCompletion(cont('call_s'), model('deepseek'));
    expect(sent[1]!.messages[1].reasoning_content).toBe('think');
    expect(sent[1]).not.toHaveProperty('thinking');
  });
  it('carried by the client: nothing is touched; unknown to the store: thinking is disabled (fallback)', async () => {
    upstream(() => turn1('call_z'));
    const a = getProviderAdapter(model('deepseek'));
    const withRc = cont('call_c');
    (withRc.messages[1] as any).reasoning_content = 'client';
    await a.chatCompletion(withRc, model('deepseek'));
    expect(sent[0]!.messages[1].reasoning_content).toBe('client');
    expect(sent[0]).not.toHaveProperty('thinking');
    await a.chatCompletion(cont('never_seen'), model('deepseek'));
    expect(sent[1]!.thinking).toEqual({ type: 'disabled' });
  });
  it('a turn without tool calls is found again by its text; several tool calls share the reasoning', async () => {
    const plain = { id: 'x', model: 'm', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hello there', reasoning_content: 'plain-why' } }] };
    const multi = { id: 'x', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: null, reasoning_content: 'multi-why', tool_calls: [1, 2].map(n => ({ id: `m${n}`, type: 'function', function: { name: 'f', arguments: '{}' } })) } }] };
    upstream((b) => (b.messages.length === 1 ? plain : multi));
    const a = getProviderAdapter(model('deepseek'));
    await a.chatCompletion(req({ messages: [history[0]] }), model('deepseek'));
    await a.chatCompletion(req({ messages: [history[0]], tools: [...tools] , model: 'n' }), model('deepseek'));
    await a.chatCompletion(req({ messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'hello there' }, { role: 'user', content: 'b' }] }), model('deepseek'));
    expect(sent[2]!.messages[1].reasoning_content).toBe('plain-why');
    await a.chatCompletion(req({ messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'm2', type: 'function', function: { name: 'f', arguments: '{}' } }] }] }), model('deepseek'));
    expect(sent[3]!.messages[0].reasoning_content).toBe('multi-why');
  });
  it('providers without reasoningPassback get nothing injected or remembered (openai, anthropic, ollama)', async () => {
    upstream(() => turn1('call_o'));
    for (const id of ['openai', 'ollama', 'anthropic']) {
      expect(normalizeForModel(cont('call_o'), model(id)).messages[1]).not.toHaveProperty('reasoning_content');
    }
    await getProviderAdapter(model('openai')).chatCompletion(req(), model('openai')).catch(() => {});
    expect(normalizeForModel(cont('call_o'), model('deepseek')).messages[1]).not.toHaveProperty('reasoning_content');
  });
  it('a custom endpoint on deepseek.com follows the DeepSeek profile; others do not', () => {
    const c = (endpoint: string) => ({ ...model('custom'), endpoint }) as ModelConfig;
    expect((normalizeForModel(cont('zz'), c('https://api.deepseek.com/v1')) as any).thinking).toEqual({ type: 'disabled' });
    expect(normalizeForModel(cont('zz'), c('https://example.com/v1'))).not.toHaveProperty('thinking');
  });
});

describe('Anthropic lane continuation (ROUT-704)', () => {
  it('tool_use ids from the Messages request find the reasoning of the chat response', async () => {
    const { anthropicToChatRequest } = await import('../messages-compat.js');
    const { rememberReasoning } = await import('./reasoning-replay.js');
    rememberReasoning({ content: null, tool_calls: [{ id: 'toolu_1' }] }, 'anthropic-lane-why');
    const chat = anthropicToChatRequest({
      model: 'm', max_tokens: 10, tools: [{ name: 'f', input_schema: { type: 'object' } }],
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'f', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
      ],
    } as any);
    const out = normalizeForModel(chat, model('deepseek'));
    expect((out.messages[1] as any).reasoning_content).toBe('anthropic-lane-why');
    expect(out).not.toHaveProperty('thinking');
  });
});

describe('upstreamModelName', () => {
  const m = (o: object) => ({ id: 'v/name', provider: 'custom', ...o }) as ModelConfig
  it('prefers upstreamModelId, else strips the vendor prefix, else the id', () => {
    expect(upstreamModelName(m({ upstreamModelId: 'real' }))).toBe('real')
    expect(upstreamModelName(m({}))).toBe('name')
    expect(upstreamModelName(m({ id: 'plain' }))).toBe('plain')
  })
})
