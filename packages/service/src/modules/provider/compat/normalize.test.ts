import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ChatCompletionRequest, ModelConfig } from '@routerly/shared';
import { normalizeRequest, normalizeRequestDetailed, normalizeForModel, sanitizeSchema, upstreamModelName, isReasoningRejected } from './normalize.js';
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
      expect(out.thinking).toEqual(pb?.disableWith ? { type: 'disabled' } : undefined);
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
    // ROUT-1057: a tool-call turn without reasoning turns thinking off even when the client asked for it.
    expect((normalizeForModel(req({ thinking: { type: 'enabled' } }), m) as any).thinking).toEqual({ type: 'disabled' });
    expect((normalizeForModel(req({ thinking: { type: 'enabled' }, messages: withR }), m) as any).thinking).toEqual({ type: 'enabled' });
  });
  it('dropParams removes top-level params', () => {
    const out = normalizeRequest({ model: 'm', messages: [], temperature: 1, top_p: 1 } as any, { dropParams: ['temperature'] });
    expect(out).toEqual({ model: 'm', messages: [], top_p: 1 });
  });
});

describe('getProviderAdapter applies the profile on the real adapter (fetch level)', () => {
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

// ROUT-1057: thinking off when a tool-call turn has no reasoning, whatever the client asked for; one retry on
// the provider's 400 about reasoning_content; nothing else is retried.
const REFUSAL = '{"error":"The reasoning_content in the thinking mode must be passed back to the API."}';
const refusal = () => ({ ok: false, status: 400, headers: new Headers(), text: async () => REFUSAL });
const answer = () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ choices: [], usage: {} }) });
const frames = (chunks: unknown[]) => (async function* () {
  for (const c of chunks) yield new TextEncoder().encode(`data: ${JSON.stringify(c)}\n`);
  yield new TextEncoder().encode('data: [DONE]\n');
})();
const withReasoningEffort = (extra: Record<string, unknown> = {}) => req({
  thinking: { type: 'enabled' }, reasoning_effort: 'high', reasoning: { effort: 'high' }, ...extra,
});

describe('ROUT-1057 missing reasoning turns thinking off', () => {
  it('a tool-call turn without reasoning drops the client reasoning controls and turns thinking off', () => {
    const out = normalizeRequestDetailed(withReasoningEffort(), getProviderDescriptor('deepseek')?.compat, 'm');
    expect(out.thinkingDisabled).toBe(true);
    expect(out.request).toMatchObject({ thinking: { type: 'disabled' } });
    expect(out.request).not.toHaveProperty('reasoning_effort');
    expect(out.request).not.toHaveProperty('reasoning');
  });
  it('reasoning present in the turn: nothing is turned off, the client choice stays', () => {
    const withR = [history[0], { ...history[1], reasoning_content: 'r' }, history[2]];
    const out = normalizeRequestDetailed(withReasoningEffort({ messages: withR }), getProviderDescriptor('deepseek')?.compat, 'm');
    expect(out.thinkingDisabled).toBe(false);
    expect(out.request).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'high' });
  });
  // ROUT-673: a real call to api.deepseek.com (flash and v4-pro, test of 05/12) answers 200 for a plain
  // text assistant turn without reasoning_content, with tools and thinking on: only tool-call turns need it.
  it('with tools, a plain assistant turn from another model leaves the client choice alone', () => {
    const plain = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'hello from another model' }, { role: 'user', content: 'b' }];
    const out = normalizeRequestDetailed(req({ messages: plain, thinking: { type: 'enabled' }, reasoning_effort: 'medium' }), getProviderDescriptor('deepseek')?.compat, 'm');
    expect(out.thinkingDisabled).toBe(false);
    expect(out.request).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'medium' });
  });
  it('without tools (or with an empty list), a plain assistant turn leaves the client choice alone', () => {
    const plain = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'hello from another model' }, { role: 'user', content: 'b' }];
    for (const t of [undefined, []]) {
      const out = normalizeRequestDetailed(req({ messages: plain, tools: t, thinking: { type: 'enabled' } }), getProviderDescriptor('deepseek')?.compat, 'm');
      expect(out.thinkingDisabled).toBe(false);
      expect(out.request).toMatchObject({ thinking: { type: 'enabled' } });
    }
  });
  it('a plain DeepSeek turn the gateway remembers keeps thinking on, sent back as a string or as one text block', async () => {
    const { rememberReasoning } = await import('./reasoning-replay.js');
    rememberReasoning({ content: 'deepseek said this' }, 'ds-why');
    for (const content of ['deepseek said this', [{ type: 'text', text: 'deepseek said this' }]]) {
      const msgs = [{ role: 'user', content: 'a' }, { role: 'assistant', content }, { role: 'user', content: 'b' }];
      const out = normalizeRequestDetailed(req({ messages: msgs }), getProviderDescriptor('deepseek')?.compat, 'm');
      expect(out.thinkingDisabled).toBe(false);
      expect(out.request).not.toHaveProperty('thinking');
      expect((out.request.messages[1] as any).reasoning_content).toBe('ds-why');
      expect((out.request.messages[1] as any).content).toEqual(content); // the payload is not rewritten
    }
  });
  it('mixed history: a foreign text turn next to a remembered DeepSeek tool-call turn keeps thinking on', async () => {
    const { rememberReasoning } = await import('./reasoning-replay.js');
    rememberReasoning({ content: null, tool_calls: [{ id: 'mix_ds' }] }, 'mix-why');
    const msgs = [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'from claude' },
      { role: 'user', content: 'b' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'mix_ds', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'mix_ds', content: 'r' },
    ];
    const out = normalizeRequestDetailed(req({ messages: msgs }), getProviderDescriptor('deepseek')?.compat, 'm');
    expect(out.thinkingDisabled).toBe(false);
    expect(out.request).not.toHaveProperty('thinking');
    expect((out.request.messages[3] as any).reasoning_content).toBe('mix-why');
    expect(out.request.messages[1]).not.toHaveProperty('reasoning_content');
  });
  it('a provider without disableWith is never turned off', () => {
    const out = normalizeRequestDetailed(withReasoningEffort(), getProviderDescriptor('minimax')?.compat, 'm');
    expect(out.thinkingDisabled).toBe(false);
  });
});

describe('ROUT-1057 retry on a refused reasoning turn', () => {
  let calls: Record<string, any>[];
  const fake = (respond: (body: Record<string, any>) => unknown) => {
    calls = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      return respond(body);
    }));
  };
  const streamAnswer = (chunks: unknown[]) => ({ ok: true, status: 200, headers: new Headers(), body: frames(chunks) });
  const plainReq = () => req({ messages: [{ role: 'user', content: 'hi' }] });

  it('isReasoningRejected matches only the HTTP 400 about reasoning_content', () => {
    expect(isReasoningRejected(Object.assign(new Error(`deepseek returned 400: ${REFUSAL}`), { status: 400 }))).toBe(true);
    expect(isReasoningRejected(Object.assign(new Error('deepseek returned 400: invalid tool_choice'), { status: 400 }))).toBe(false);
    expect(isReasoningRejected(Object.assign(new Error(`deepseek returned 500: ${REFUSAL}`), { status: 500 }))).toBe(false);
    expect(isReasoningRejected(new Error(REFUSAL))).toBe(false);
  });

  it('chat: retried once with thinking off, and the decision is reported', async () => {
    fake(b => (b.thinking?.type === 'disabled' ? answer() : refusal()));
    const onCompat = vi.fn();
    await getProviderAdapter(model('deepseek')).chatCompletion(plainReq(), model('deepseek'), { onCompat });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.thinking).toEqual({ type: 'disabled' });
    expect(onCompat).toHaveBeenCalledTimes(1);
    expect(onCompat).toHaveBeenCalledWith({ kind: 'thinking-disabled', reason: 'upstream_400_retry', modelId: 'deepseek/m' });
  });

  it('chat: a 400 for another reason is not retried and propagates', async () => {
    fake(() => ({ ok: false, status: 400, headers: new Headers(), text: async () => '{"error":"invalid tool_choice"}' }));
    const onCompat = vi.fn();
    await expect(getProviderAdapter(model('deepseek')).chatCompletion(plainReq(), model('deepseek'), { onCompat })).rejects.toThrow(/invalid tool_choice/);
    expect(calls).toHaveLength(1);
    expect(onCompat).not.toHaveBeenCalled();
  });

  it('chat: a profile without disableWith (minimax) is not retried', async () => {
    fake(() => refusal());
    await expect(getProviderAdapter(model('minimax')).chatCompletion(plainReq(), model('minimax'))).rejects.toThrow(/reasoning_content/);
    expect(calls).toHaveLength(1);
  });

  it('chat: thinking already off before the first attempt, a second refusal is not retried again', async () => {
    fake(() => refusal());
    const toolTurn = req({ messages: [history[0], { role: 'assistant', content: null, tool_calls: [{ id: 'z1', type: 'function', function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'z1', content: 'r' }] });
    await expect(getProviderAdapter(model('deepseek')).chatCompletion(toolTurn, model('deepseek'))).rejects.toThrow(/reasoning_content/);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.thinking).toEqual({ type: 'disabled' });
  });

  it('chat: a missing reasoning turn reports missing_reasoning before the call', async () => {
    fake(() => answer());
    const onCompat = vi.fn();
    const toolTurn = req({ messages: [history[0], { role: 'assistant', content: null, tool_calls: [{ id: 'z2', type: 'function', function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'z2', content: 'r' }] });
    await getProviderAdapter(model('deepseek')).chatCompletion(toolTurn, model('deepseek'), { onCompat, callSettings: { effort: 'high' } } as any);
    expect(onCompat).toHaveBeenCalledWith({ kind: 'thinking-disabled', reason: 'missing_reasoning', modelId: 'deepseek/m' });
    expect(calls[0]).not.toHaveProperty('reasoning_effort');
  });

  it('stream: refused before the first chunk, retried once with thinking off', async () => {
    fake(b => (b.thinking?.type === 'disabled' ? streamAnswer([{ choices: [{ delta: { content: 'ok' } }] }]) : refusal()));
    const onCompat = vi.fn();
    const got: unknown[] = [];
    for await (const c of getProviderAdapter(model('deepseek')).streamCompletion({ ...plainReq(), stream: true }, model('deepseek'), { onCompat })) got.push(c);
    expect(calls).toHaveLength(2);
    expect(got).toEqual([{ choices: [{ delta: { content: 'ok' } }] }]);
    expect(onCompat).toHaveBeenCalledWith({ kind: 'thinking-disabled', reason: 'upstream_400_retry', modelId: 'deepseek/m' });
  });

  it('stream: a refusal after a chunk has been sent is not retried', async () => {
    const broken = async function* () {
      yield new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a"}}]}\n');
      throw Object.assign(new Error(`deepseek returned 400: ${REFUSAL}`), { status: 400 });
    };
    fake(() => ({ ok: true, status: 200, headers: new Headers(), body: broken() }));
    const got: unknown[] = [];
    await expect((async () => { for await (const c of getProviderAdapter(model('deepseek')).streamCompletion({ ...plainReq(), stream: true }, model('deepseek'))) got.push(c); })()).rejects.toThrow(/reasoning_content/);
    expect(calls).toHaveLength(1);
    expect(got).toHaveLength(1);
  });
});

describe('ROUT-1127 stream refused for function tools with an effort', () => {
  const REFUSED = '{"error":{"message":"Function tools with reasoning_effort are not supported for gpt-6-x in /v1/chat/completions."}}';
  const refused = () => ({ ok: false, status: 400, headers: new Headers(), text: async () => REFUSED });
  const sentEfforts: unknown[] = [];
  const fake = (respond: (b: Record<string, any>) => unknown) => {
    sentEfforts.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      sentEfforts.push(body.reasoning_effort);
      return respond(body);
    }));
  };
  const request = () => ({ ...req({ reasoning_effort: 'high' }), stream: true });
  const run = async (m: ModelConfig, onCompat = vi.fn()) => {
    const got: unknown[] = [];
    await (async () => { for await (const c of getProviderAdapter(m).streamCompletion(request(), m, { onCompat })) got.push(c); })();
    return { got, onCompat };
  };

  it('retried once with none before the first chunk, and reported', async () => {
    fake(b => (b.reasoning_effort === 'none' ? { ok: true, status: 200, headers: new Headers(), body: frames([{ choices: [{ delta: { content: 'ok' } }] }]) } : refused()));
    const { got, onCompat } = await run(model('custom'));
    expect(sentEfforts).toEqual(['high', 'none']);
    expect(got).toHaveLength(1);
    expect(onCompat).toHaveBeenCalledWith({ kind: 'effort-adjusted', reason: 'upstream_400_retry', modelId: 'custom/m', requested: 'high', sent: 'none' });
  });

  it('not retried once a chunk went out', async () => {
    const broken = async function* () {
      yield new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a"}}]}\n');
      throw Object.assign(new Error(`400 ${REFUSED}`), { status: 400 });
    };
    fake(() => ({ ok: true, status: 200, headers: new Headers(), body: broken() }));
    await expect(run(model('custom'))).rejects.toThrow(/Function tools with reasoning_effort/);
    expect(sentEfforts).toEqual(['high']);
  });

  it('a second refusal propagates', async () => {
    fake(() => refused());
    await expect(run(model('custom'))).rejects.toThrow(/Function tools with reasoning_effort/);
    expect(sentEfforts).toEqual(['high', 'none']);
  });
});

// ROUT-673: a conversation started on Claude and continued on DeepSeek through /v1/messages. The fake
// upstream answers as api.deepseek.com did on the real calls of 05/12: with tools and thinking on, an
// earlier assistant turn with tool calls and no reasoning_content is refused with HTTP 400; a plain
// text turn without it is accepted.
describe('ROUT-673 Messages lane: Claude history continued on DeepSeek', () => {
  let calls: Record<string, any>[];
  const deepseek = (reply: (body: Record<string, any>) => unknown) => {
    calls = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      const refused = Array.isArray(body.tools) && body.tools.length && body.thinking?.type !== 'disabled'
        && body.messages.some((m: any) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length && typeof m.reasoning_content !== 'string');
      if (refused) return refusal();
      const out = reply(body);
      return body.stream
        ? { ok: true, status: 200, headers: new Headers(), body: frames(out as unknown[]) }
        : { ok: true, status: 200, headers: new Headers(), json: async () => out };
    }));
  };
  const done = { id: 'x', model: 'm', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }], usage: {} };
  const doneChunks = [{ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }];
  const tool = { name: 'Read', input_schema: { type: 'object', properties: { path: { type: 'string' } } } };
  const claudeToolHistory = [
    { role: 'user', content: 'read the file' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'claude thought', signature: 'sig' }, { type: 'text', text: 'Reading it.' }, { type: 'tool_use', id: 'toolu_claude_1', name: 'Read', input: { path: 'a' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_claude_1', content: 'file body' }] },
  ];
  const claudeTextHistory = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'claude thought', signature: 'sig' }, { type: 'text', text: 'Hi, how can I help?' }] },
    { role: 'user', content: [{ type: 'text', text: 'read the file', cache_control: { type: 'ephemeral' } }] },
  ];
  const messagesBody = (messages: unknown[], stream: boolean) => ({
    model: 'deepseek-v4-flash', max_tokens: 100, stream, tools: [tool], output_config: { effort: 'medium' }, messages,
  });

  const send = async (history: unknown[], stream: boolean, onCompat: (event: any) => void) => {
    const { anthropicToChatRequest } = await import('../messages-compat.js');
    const chat = anthropicToChatRequest(messagesBody(history, stream) as any);
    expect(chat).toMatchObject({ reasoning_effort: 'medium' }); // what the client asked for
    const a = getProviderAdapter(model('deepseek'));
    if (stream) { for await (const _c of a.streamCompletion(chat, model('deepseek'), { onCompat })) { /* drain */ } }
    else await a.chatCompletion(chat, model('deepseek'), { onCompat });
  };

  for (const stream of [false, true]) {
    it(`tool_use history, ${stream ? 'stream' : 'non-stream'}: one upstream call, thinking off, no reasoning_effort`, async () => {
      deepseek(() => (stream ? doneChunks : done));
      const onCompat = vi.fn();
      await send(claudeToolHistory, stream, onCompat);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.thinking).toEqual({ type: 'disabled' });
      expect(calls[0]).not.toHaveProperty('reasoning_effort');
      expect(onCompat).toHaveBeenCalledTimes(1);
      expect(onCompat).toHaveBeenCalledWith({ kind: 'thinking-disabled', reason: 'missing_reasoning', modelId: 'deepseek/m' });
    });
    it(`plain text history, ${stream ? 'stream' : 'non-stream'}: one upstream call, the client effort kept, nothing turned off`, async () => {
      deepseek(() => (stream ? doneChunks : done));
      const onCompat = vi.fn();
      await send(claudeTextHistory, stream, onCompat);
      expect(calls).toHaveLength(1);
      expect(calls[0]).not.toHaveProperty('thinking');
      expect(calls[0]).toMatchObject({ reasoning_effort: 'medium' });
      expect(onCompat).not.toHaveBeenCalled();
    });
  }

  it('a conversation on DeepSeek alone keeps thinking on at the next turn (stream, plain text and tool answers)', async () => {
    const { anthropicToChatRequest, openAIChunksToAnthropicSSE } = await import('../messages-compat.js');
    const answers = [
      [{ choices: [{ delta: { reasoning_content: 'plan ' } }] }, { choices: [{ delta: { content: 'Sure, ' } }] }, { choices: [{ delta: { content: 'reading.' }, finish_reason: 'stop' }] }],
      [{ choices: [{ delta: { reasoning_content: 'call it' } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_ds_673', type: 'function', function: { name: 'Read', arguments: '{"path":"a"}' } }] }, finish_reason: 'tool_calls' }] }],
      doneChunks,
    ];
    let turn = 0;
    deepseek(() => answers[turn++]);
    const onCompat = vi.fn();
    const a = getProviderAdapter(model('deepseek'));
    const history: any[] = [{ role: 'user', content: 'hello' }];
    for (let i = 0; i < 3; i++) {
      const chat = anthropicToChatRequest(messagesBody(history, true) as any);
      const chunks: any[] = [];
      for await (const c of a.streamCompletion(chat, model('deepseek'), { onCompat })) chunks.push(c);
      // What an Anthropic client keeps of the answer: the blocks of the translated SSE.
      const blocks: any[] = [];
      for await (const frame of openAIChunksToAnthropicSSE((async function* () { yield* chunks; })(), `msg_${i}`, 'deepseek-v4-flash')) {
        const data = JSON.parse(String(frame).split('data: ')[1]!);
        if (data.type === 'content_block_start') blocks.push({ ...data.content_block });
        if (data.type === 'content_block_delta' && data.delta.type === 'text_delta') blocks.at(-1).text += data.delta.text;
      }
      history.push({ role: 'assistant', content: blocks });
      const toolUse = blocks.find(b => b.type === 'tool_use');
      history.push(toolUse
        ? { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: 'file body' }] }
        : { role: 'user', content: 'go on' });
    }
    expect(calls).toHaveLength(3);
    expect(calls[1]!.messages[1].reasoning_content).toBe('plan ');
    expect(calls[2]!.messages[3].reasoning_content).toBe('call it');
    for (const c of calls) expect(c).not.toHaveProperty('thinking');
    expect(calls[2]).toMatchObject({ reasoning_effort: 'medium' });
    // Nothing turned off: the only decisions are the reasoning sent back (ROUT-1046).
    expect(onCompat.mock.calls.map(([e]) => e.kind)).toEqual(['reasoning-passback', 'reasoning-passback']);
  });
});
