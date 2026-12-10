/**
 * ROUT-998: function tools that chat completions refuses go to `/v1/responses`.
 * ROUT-1127: with tools the effort is adjusted by the compat seam; a refusal is retried with `none`.
 * Real OpenAI SDK against a local fake upstream.
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChatCompletionRequest, MessagesRequest, ModelConfig, StreamChunk } from '@routerly/shared';
import { getProviderAdapter } from './registry.js';
import { anthropicToChatRequest } from './messages-compat.js';
import { responsesToChatRequest } from './responses-compat.js';
import { chatToResponsesPayload } from './responses-compat.js';

type Body = Record<string, any>;

// The 400 OpenAI answered on 2026-12-02 (ROUT-998 traces).
const REFUSAL = (m: string) => ({ error: { message: `Function tools with reasoning_effort are not supported for ${m} in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.`, type: 'invalid_request_error', param: null, code: null } });
const REJECTS_NONE = { error: { message: "Unsupported value: 'reasoning_effort' does not support 'none' with this model.", type: 'invalid_request_error', param: 'reasoning_effort', code: 'unsupported_value' } };

let server: Server;
let endpoint: string;
let calls: Array<{ path: string; body: Body }> = [];
let chatReply: (body: Body) => { status: number; json: unknown };
let responsesReply: (body: Body, res: ServerResponse) => void;

const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const sse = (res: ServerResponse, events: Body[]) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'req_up' });
  res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
};
const completed = (extra: Body = {}, type = 'response.completed') => ({
  type, response: { id: 'resp_1', usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140, input_tokens_details: { cached_tokens: 64 }, output_tokens_details: { reasoning_tokens: 30 } }, ...extra },
});
const toolAnswer: Body[] = [
  { type: 'response.created', response: { id: 'resp_1', model: 'gpt-6-luna-2026' } },
  { type: 'response.output_item.added', item: { type: 'reasoning', id: 'rs_1' } },
  { type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_1', call_id: 'call_a', name: 'get_weather' } },
  { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"city":' },
  { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '"Rome"}' },
  { type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_2', call_id: 'call_b', name: 'get_weather' } },
  { type: 'response.output_item.done', item: { type: 'function_call', id: 'fc_2', call_id: 'call_b', name: 'get_weather', arguments: '{"city":"Milan"}' } },
  completed(),
];

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw) as Body;
      calls.push({ path: req.url!, body });
      if (req.url === '/v1/responses') return responsesReply(body, res);
      const r = chatReply(body);
      if (body.stream && r.status === 200) return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(r.json)}\n\ndata: [DONE]\n\n`);
      json(res, r.status, r.json);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => { server.close(); });
beforeEach(() => {
  calls = [];
  chatReply = (b) => ({ status: 400, json: REFUSAL(b.model) });
  responsesReply = (_b, res) => sse(res, toolAnswer);
});

// Memory is per endpoint and model: every test takes its own model name.
const model = (name: string, extra: Partial<ModelConfig> = {}, provider = 'openai') =>
  ({ id: `${provider}/${name}`, name, provider, endpoint, apiKey: 'sk-test', cost: { inputPerMillion: 1, outputPerMillion: 2 }, ...extra }) as ModelConfig;
const tools = [{ type: 'function', function: { name: 'get_weather', description: 'w', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
const req = (extra: Body = {}) => ({ model: 'x', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }], tools, ...extra }) as ChatCompletionRequest;
const chat = (m: ModelConfig, r = req(), o?: Parameters<ReturnType<typeof getProviderAdapter>['chatCompletion']>[2]) => getProviderAdapter(m).chatCompletion(r, m, o);
const stream = async (m: ModelConfig, r = req()) => {
  const out: any[] = [];
  for await (const c of getProviderAdapter(m).streamCompletion({ ...r, stream: true }, m)) out.push(c);
  return out;
};
let seq = 0;
/** A model name never used before: what chat refused is remembered per model. */
const fresh = (name: string) => `${name}-t${++seq}`;
const paths = () => calls.map((c) => c.path.replace('/v1/', ''));
const ok = { id: 'c', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] };

describe('OpenAI function tools: fallback to /v1/responses (ROUT-998)', () => {
  it('client effort: retried on responses with the same effort, then sent there directly', async () => {
    const m = model('gpt-6-luna');
    const answer = await chat(m, req({ reasoning_effort: 'low', max_tokens: 500, temperature: 0.7, top_p: 0.9 }));
    expect(paths()).toEqual(['chat/completions', 'responses']);
    expect(calls[1]!.body).toMatchObject({ model: 'gpt-6-luna', stream: true, store: false, reasoning: { effort: 'low' }, max_output_tokens: 500, temperature: 0.7, top_p: 0.9 });
    expect(calls[1]!.body.input).toEqual([{ type: 'message', role: 'system', content: 'sys' }, { type: 'message', role: 'user', content: 'hi' }]);
    expect(calls[1]!.body.tools[0]).toMatchObject({ type: 'function', name: 'get_weather', strict: false });
    expect(answer.model).toBe('gpt-6-luna-2026');
    expect(answer.choices[0]!.finish_reason).toBe('tool_calls');
    expect((answer.choices[0]!.message as any).tool_calls).toEqual([
      { id: 'call_a', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Rome"}' } },
      { id: 'call_b', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Milan"}' } },
    ]);
    expect(answer.usage).toEqual({ prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, prompt_tokens_details: { cached_tokens: 64 }, completion_tokens_details: { reasoning_tokens: 30 } });
    calls = [];
    await chat(m, req({ reasoning_effort: 'high' }));
    expect(paths()).toEqual(['responses']);
  });

  it('upstream headers are forwarded, without the event-stream content type on a JSON answer', async () => {
    let headers: Record<string, string> = {};
    await chat(model('gpt-6-headers'), req({ reasoning_effort: 'low' }), { onResponseHeaders: (h) => { headers = h; } });
    expect(headers['x-request-id']).toBe('req_up');
    expect(headers).not.toHaveProperty('content-type');
  });

  it('stream: role chunk first, indexed tool calls, usage on the closing chunk', async () => {
    const chunks = await stream(model('gpt-6-sol'), req({ reasoning_effort: 'medium' }));
    expect(chunks[0].choices[0].delta).toEqual({ role: 'assistant', content: '' });
    expect(chunks.flatMap((c) => c.choices[0]?.delta.tool_calls ?? []).map((t: any) => t.index)).toEqual([0, 0, 0, 1, 1]);
    expect(chunks.at(-1).choices[0].finish_reason).toBe('tool_calls');
    expect(chunks.at(-1).usage.completion_tokens_details.reasoning_tokens).toBe(30);
  });

  it('stream with include_usage: usage on its own chunk without choices', async () => {
    const chunks = await stream(model('gpt-6-sol-usage'), req({ reasoning_effort: 'low', stream_options: { include_usage: true } }));
    expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 100 } });
    expect(chunks.at(-2).usage).toBeUndefined();
    expect(calls[1]!.body).not.toHaveProperty('stream_options');
  });

  it('router effort alone is asked on responses', async () => {
    await chat(model('gpt-6.1-terra'), req(), { callSettings: { effort: 'high' } });
    expect(calls[0]!.body.reasoning_effort).toBe('none');
    expect(calls[1]!.body.reasoning).toEqual({ effort: 'high' });
  });

  it('no effort: chat gets none; a model rejecting none is retried without effort and remembered, effort calls apart', async () => {
    chatReply = () => ({ status: 400, json: REJECTS_NONE });
    const m = model('gpt-6-astra');
    await chat(m);
    expect(paths()).toEqual(['chat/completions', 'responses']);
    expect(calls[0]!.body.reasoning_effort).toBe('none');
    expect(calls[1]!.body).not.toHaveProperty('reasoning');
    calls = [];
    await chat(m);
    expect(paths()).toEqual(['responses']);
    calls = [];
    chatReply = () => ({ status: 200, json: ok });
    await chat(m, req({ reasoning_effort: 'low' }));
    expect(paths()).toEqual(['chat/completions']);
  });

  it('gpt-5.5: the effort is removed and the call stays on chat', async () => {
    chatReply = (b) => (b.reasoning_effort ? { status: 400, json: REFUSAL(b.model) } : { status: 200, json: ok });
    const m = model('gpt-5.5');
    await chat(m);
    expect(calls[0]!.body).not.toHaveProperty('reasoning_effort');
    await chat(m, req({ reasoning_effort: 'low' }), { callSettings: { effort: 'high' } });
    expect(paths()).toEqual(['chat/completions', 'chat/completions']);
    expect(calls[1]!.body).not.toHaveProperty('reasoning_effort');
  });

  it.each([
    ['client none', 'gpt-6-n1', req({ reasoning_effort: 'none' }), undefined],
    ['stop sequence', 'gpt-6-n3', req({ reasoning_effort: 'low', stop: ['END'] }), undefined],
    ['n > 1', 'gpt-6-n4', req({ reasoning_effort: 'low', n: 2 }), undefined],
    ['no tools', 'gpt-6-n5', req({ reasoning_effort: 'low', tools: undefined }), undefined],
    ['empty tools', 'gpt-6-n6', req({ reasoning_effort: 'low', tools: [] }), undefined],
  ])('%s: the chat error is returned, no retry', async (_l, name, r, o) => {
    await expect(chat(model(name), r, o)).rejects.toMatchObject({ status: 400 });
    expect(paths()).toEqual(['chat/completions']);
  });

  it.each(['azure-openai', 'openai-oauth'])('%s keeps chat only: refused with an effort, retried once with none (ROUT-1127)', async (provider) => {
    await expect(chat(model('gpt-6-other', {}, provider), req({ reasoning_effort: 'low' }))).rejects.toBeDefined();
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.body.reasoning_effort)).toEqual(['low', 'none']);
  });

  it('an unrelated 400 is not retried', async () => {
    chatReply = () => ({ status: 400, json: { error: { message: 'bad image', param: 'messages' } } });
    await expect(chat(model('gpt-6-unrelated'), req({ reasoning_effort: 'low' }))).rejects.toThrow('bad image');
    expect(paths()).toEqual(['chat/completions']);
  });

  it('endpoint without /v1/responses (404): original 400, nothing remembered', async () => {
    responsesReply = (_b, res) => json(res, 404, { error: { message: 'not found' } });
    const m = model('gpt-6-404');
    await expect(chat(m, req({ reasoning_effort: 'low' }))).rejects.toThrow('/v1/responses or set');
    calls = [];
    await expect(chat(m, req({ reasoning_effort: 'low' }))).rejects.toMatchObject({ status: 400 });
    expect(paths()).toEqual(['chat/completions', 'responses']);
  });

  it.each([400, 429])('a %i from responses reaches the candidate loop', async (status) => {
    responsesReply = (_b, res) => json(res, status, { error: { message: `upstream ${status}` } });
    await expect(stream(model(`gpt-6-e${status}`), req({ reasoning_effort: 'low' }))).rejects.toMatchObject({ status });
  });

  it('response.failed mid-stream is an error and the model is not remembered', async () => {
    responsesReply = (_b, res) => sse(res, [toolAnswer[1]!, { type: 'response.failed', response: { error: { code: 'server_error', message: 'boom' } } }]);
    const m = model('gpt-6-failed');
    await expect(stream(m, req({ reasoning_effort: 'low' }))).rejects.toMatchObject({ message: 'boom', status: 500 });
    calls = [];
    await expect(chat(m, req({ reasoning_effort: 'low' }))).rejects.toThrow('boom');
    expect(paths()).toEqual(['chat/completions', 'responses']);
  });

  it('a stream that ends without a result is an error', async () => {
    responsesReply = (_b, res) => sse(res, [toolAnswer[1]!]);
    await expect(chat(model('gpt-6-cut'), req({ reasoning_effort: 'low' }))).rejects.toThrow('without a result');
  });

  it('truncation while reasoning: finish_reason length', async () => {
    responsesReply = (_b, res) => sse(res, [toolAnswer[1]!, completed({ incomplete_details: { reason: 'max_output_tokens' } }, 'response.incomplete')]);
    const answer = await chat(model('gpt-6-length'), req({ reasoning_effort: 'high' }));
    expect(answer.choices[0]).toMatchObject({ finish_reason: 'length', message: { content: null } });
  });

  it('text and refusal come back', async () => {
    responsesReply = (_b, res) => sse(res, [{ type: 'response.output_item.added', item: { type: 'message', id: 'm' } }, { type: 'response.output_text.delta', delta: 'Hi' }, { type: 'response.refusal.delta', delta: 'no' }, completed()]);
    const answer = await chat(model('gpt-6-text'), req({ reasoning_effort: 'low' }));
    expect(answer.choices[0]).toMatchObject({ finish_reason: 'stop', message: { content: 'Hi', refusal: 'no' } });
  });

  it('non-streaming answers are bounded by the model timeout', async () => {
    responsesReply = (_b, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': open\n\n'); };
    await expect(chat(model('gpt-6-slow', { timeout: 200 }), req({ reasoning_effort: 'low' }))).rejects.toThrow('timed out');
    server.closeAllConnections();
  });

  it('a caller that leaves ends the stream quietly and closes the upstream', async () => {
    let closed = false;
    responsesReply = (_b, res) => { res.on('close', () => { closed = true; }); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(`event: ${toolAnswer[1]!.type}\ndata: ${JSON.stringify(toolAnswer[1])}\n\n`); };
    const m = model('gpt-6-abort');
    const abort = new AbortController();
    const seen: StreamChunk[] = [];
    for await (const c of getProviderAdapter(m).streamCompletion(req({ reasoning_effort: 'low' }), m, { signal: abort.signal })) { seen.push(c); abort.abort(); }
    expect(seen).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(closed).toBe(true);
  });
});

describe('tools effort on chat (ROUT-669, ROUT-1127)', () => {
  const effortSent = async (name: string, extra: Body = {}, over: Partial<ModelConfig> = {}, o?: Parameters<typeof chat>[2]) => {
    chatReply = () => ({ status: 200, json: ok });
    calls = [];
    await chat(model(fresh(name), over), req(extra), o);
    return calls[0]!.body;
  };
  it('gpt-5.6+/gpt-6+ with tools and no effort get none', async () => {
    for (const name of ['gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-6-sol', 'gpt-6.1-sol']) expect((await effortSent(name)).reasoning_effort).toBe('none');
    for (const name of ['gpt-5.2', 'gpt-5.5', 'gpt-5', 'gpt-4o', 'o3']) expect(await effortSent(name)).not.toHaveProperty('reasoning_effort');
  });
  it('gpt-6 always gets none: client effort, router effort, reasoning object and summary are replaced', async () => {
    expect((await effortSent('gpt-5.6-terra', { reasoning_effort: 'low' })).reasoning_effort).toBe('none');
    expect((await effortSent('gpt-6-sol', { reasoning_effort: 'high' }, {}, { callSettings: { effort: 'high' } })).reasoning_effort).toBe('none');
    const b = await effortSent('gpt-6-luna', { reasoning: { effort: 'high', summary: 'auto' }, reasoning_summary: 'auto' });
    expect(b.reasoning_effort).toBe('none');
    expect(b).not.toHaveProperty('reasoning');
    expect(b).not.toHaveProperty('reasoning_summary');
  });
  it('without tools the effort arrives unchanged; gpt-5.2 with tools is unchanged', async () => {
    expect((await effortSent('gpt-6-sol', { tools: undefined, reasoning_effort: 'high' })).reasoning_effort).toBe('high');
    expect((await effortSent('gpt-6-sol', { tools: [], reasoning_effort: 'high' })).reasoning_effort).toBe('high');
    expect((await effortSent('gpt-5.2', { reasoning_effort: 'high' })).reasoning_effort).toBe('high');
    expect((await effortSent('gpt-6-sol', { tools: undefined }, {}, { callSettings: { effort: 'medium' } })).reasoning_effort).toBe('medium');
  });
  it('gpt-5.5 keeps none and loses any other effort', async () => {
    expect((await effortSent('gpt-5.5', { reasoning_effort: 'none' })).reasoning_effort).toBe('none');
    expect(await effortSent('gpt-5.5', { reasoning_effort: 'medium' })).not.toHaveProperty('reasoning_effort');
    expect(await effortSent('gpt-5.5', {}, {}, { callSettings: { effort: 'high' } })).not.toHaveProperty('reasoning_effort');
  });
  it('upstreamModelId and the catalog strip are honoured; a model declared without effort still gets none', async () => {
    expect((await effortSent('alias', {}, { upstreamModelId: 'gpt-5.6-terra' })).reasoning_effort).toBe('none');
    expect(await effortSent('gpt-6-sol', {}, { catalogDefaults: { stripParams: ['reasoning_effort'] } } as Partial<ModelConfig>)).not.toHaveProperty('reasoning_effort');
    expect((await effortSent('gpt-6-sol', {}, { capabilities: { reasoningEffort: false } } as Partial<ModelConfig>)).reasoning_effort).toBe('none');
    expect((await effortSent('gpt-6-sol', { reasoning_effort: 'high' }, { capabilities: { reasoningEffort: false } } as Partial<ModelConfig>)).reasoning_effort).toBe('none');
  });
  it('a custom connection to api.openai.com gets the same rule', async () => {
    const { applyToolsEffort } = await import('./compat/tools-effort.js');
    const m = model('gpt-6-luna', { endpoint: 'https://api.openai.com/v1' }, 'custom');
    const out = applyToolsEffort(req({ reasoning_effort: 'high' }), m, undefined);
    expect(out.request.reasoning_effort).toBe('none');
    const other = applyToolsEffort(req({ reasoning_effort: 'high' }), model('gpt-6-luna', { endpoint: 'https://example.com/v1' }, 'custom'), undefined);
    expect(other.request.reasoning_effort).toBe('high');
  });
  it('the adjustment is reported once, with what was asked and what was sent', async () => {
    const events: any[] = [];
    await effortSent('gpt-6-luna', { reasoning_effort: 'high' }, {}, { onCompat: (e) => events.push(e) });
    await effortSent('gpt-6-luna', {}, {}, { onCompat: (e) => events.push(e) });
    await effortSent('gpt-6-luna', { reasoning_effort: 'none' }, {}, { onCompat: (e) => events.push(e) });
    await effortSent('gpt-5.5', { reasoning_effort: 'low' }, {}, { onCompat: (e) => events.push(e) });
    await effortSent('gpt-5.2', { reasoning_effort: 'low' }, {}, { onCompat: (e) => events.push(e) });
    expect(events).toEqual([
      { kind: 'effort-adjusted', reason: 'tools_unsupported', modelId: expect.stringMatching(/^openai\/gpt-6-luna-t/), requested: 'high', sent: 'none' },
      { kind: 'effort-adjusted', reason: 'tools_unsupported', modelId: expect.stringMatching(/^openai\/gpt-6-luna-t/), sent: 'none' },
      { kind: 'effort-adjusted', reason: 'tools_unsupported', modelId: expect.stringMatching(/^openai\/gpt-5\.5-t/), requested: 'low' },
    ]);
  });
});

describe('Anthropic Messages and Responses requests with tools on gpt-6 (ROUT-1127)', () => {
  const anthropic = (extra: Body = {}) => ({
    model: 'x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }], output_config: { effort: 'medium' },
    tools: [{ name: 'get_weather', description: 'w', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }], ...extra,
  }) as unknown as MessagesRequest;
  const run = async (name: string, request: ChatCompletionRequest, streaming: boolean) => {
    chatReply = () => ({ status: 200, json: ok });
    calls = [];
    if (streaming) await stream(model(fresh(name)), request);
    else await chat(model(fresh(name)), request);
    return calls[0]!.body;
  };
  it.each(['gpt-6-luna', 'gpt-6-sol'])('%s: effort medium becomes none on messages, stream and not, and on responses', async (name) => {
    for (const streaming of [false, true]) {
      const b = await run(name, anthropicToChatRequest(anthropic()), streaming);
      expect(b.reasoning_effort).toBe('none');
      expect(b).not.toHaveProperty('reasoning');
      const r = await run(name, responsesToChatRequest({ model: 'x', input: 'hi', reasoning: { effort: 'medium', summary: 'auto' }, tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object' } }] } as any), streaming);
      expect(r.reasoning_effort).toBe('none');
      expect(r).not.toHaveProperty('reasoning');
    }
  });
});

describe('refusal about function tools with an effort (ROUT-1127)', () => {
  const refuse = (b: Body) => ({ status: 400, json: REFUSAL(b.model) });
  const OTHER = { status: 400, json: { error: { message: 'bad image', param: 'messages' } } };

  it('one new attempt with none, for every provider that speaks the OpenAI protocol', async () => {
    for (const provider of ['openai-oauth', 'azure-openai', 'custom']) {
      calls = [];
      chatReply = (b) => (b.reasoning_effort === 'none' ? { status: 200, json: ok } : refuse(b));
      await chat(model(`gpt-6-x-${provider}`, {}, provider), req({ reasoning_effort: 'low', reasoning: { effort: 'low' } }));
      expect(calls.map((c) => c.body.reasoning_effort)).toEqual(['low', 'none']);
      expect(calls[1]!.body).not.toHaveProperty('reasoning');
    }
  });
  it('the retry is reported with the effort asked and none sent', async () => {
    const events: any[] = [];
    chatReply = (b) => (b.reasoning_effort === 'none' ? { status: 200, json: ok } : refuse(b));
    await chat(model('gpt-6-x-event', {}, 'azure-openai'), req({ reasoning_effort: 'high' }), { onCompat: (e) => events.push(e) });
    expect(events).toEqual([{ kind: 'effort-adjusted', reason: 'upstream_400_retry', modelId: 'azure-openai/gpt-6-x-event', requested: 'high', sent: 'none' }]);
  });
  it('another 400 is not retried', async () => {
    chatReply = () => OTHER;
    await expect(chat(model('gpt-6-x-other', {}, 'azure-openai'), req({ reasoning_effort: 'low' }))).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(1);
  });
  it('a second refusal is returned: the candidate loop moves on', async () => {
    chatReply = refuse;
    await expect(chat(model('gpt-6-x-twice', {}, 'azure-openai'), req({ reasoning_effort: 'low' }))).rejects.toMatchObject({ status: 400 });
    expect(calls.map((c) => c.body.reasoning_effort)).toEqual(['low', 'none']);
  });
  it('without tools or without an effort there is no retry', async () => {
    chatReply = refuse;
    await expect(chat(model('gpt-6-x-nt', {}, 'azure-openai'), req({ reasoning_effort: 'low', tools: undefined }))).rejects.toBeDefined();
    await expect(chat(model('gpt-6-x-ne', {}, 'azure-openai'), req())).rejects.toBeDefined();
    expect(calls).toHaveLength(2);
  });
  it('a stream refused before the first chunk is retried with none', async () => {
    chatReply = (b) => (b.reasoning_effort === 'none' ? { status: 200, json: { id: 'c', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] } } : refuse(b));
    const chunks = await stream(model('gpt-6-x-stream', {}, 'azure-openai'), req({ reasoning_effort: 'low' }));
    expect(calls.map((c) => c.body.reasoning_effort)).toEqual(['low', 'none']);
    expect(chunks).toHaveLength(1);
  });
});

describe('Claude Code requests (captured from 2.1.334, texts redacted)', () => {
  const [first, second] = JSON.parse(readFileSync(new URL('./claude-code-requests.fixture.json', import.meta.url), 'utf-8')) as MessagesRequest[];

  it.each([['first turn', first!], ['tool result turn', second!]])('%s: served by responses without losing fields', async (label, anthropic) => {
    const request = anthropicToChatRequest(anthropic);
    await stream(model(`gpt-6-luna-cc-${label.replace(/ /g, '-')}`), request);
    expect(paths()).toEqual(['chat/completions', 'responses']);
    const sent = calls[1]!.body;
    expect(sent).toMatchObject({ reasoning: { effort: 'medium' }, max_output_tokens: 128000, stream: true, store: false });
    expect(sent.tools.map((t: Body) => t.name)).toEqual((anthropic as Body).tools.map((t: Body) => t.name));
    expect(sent.tools.map((t: Body) => t.parameters)).toEqual((request as Body).tools.map((t: Body) => t.function.parameters));
    expect(sent.input.filter((i: Body) => i.role === 'system').length).toBe(2);
    if (label === 'tool result turn') {
      const call = sent.input.find((i: Body) => i.type === 'function_call');
      expect(call).toMatchObject({ call_id: 'toolu_1', name: 'Bash' });
      expect(sent.input.at(-1)).toEqual({ type: 'function_call_output', call_id: 'toolu_1', output: 'hello' });
    }
  });
});

describe('chatToResponsesPayload', () => {
  const base = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };

  it('translates every parameter that has an equivalent', () => {
    const p = chatToResponsesPayload({
      ...base,
      messages: [{ role: 'developer', content: 'd' }, { role: 'user', content: [{ type: 'text', text: 't' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }, { type: 'file', file: { file_id: 'f1' } }] }, { role: 'assistant', content: 'a', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'r' }] }],
      tools: [{ type: 'function', function: { name: 'f', strict: true, parameters: {} } }],
      tool_choice: { type: 'allowed_tools', allowed_tools: { mode: 'required', tools: [{ type: 'function', function: { name: 'f' } }] } },
      parallel_tool_calls: false, max_completion_tokens: 9, verbosity: 'low', user: 'u', metadata: { a: 'b' }, service_tier: 'flex', prompt_cache_key: 'k', safety_identifier: 's', store: true, seed: 1,
      response_format: { type: 'json_schema', json_schema: { name: 'n', schema: {}, strict: true } },
      n: 1, presence_penalty: 0, frequency_penalty: 0, logprobs: false, stop: [], logit_bias: {}, modalities: ['text'], stream: true, stream_options: {},
    });
    expect(p).toEqual({
      model: 'm', store: true, parallel_tool_calls: false, user: 'u', metadata: { a: 'b' }, service_tier: 'flex', prompt_cache_key: 'k', safety_identifier: 's', max_output_tokens: 9,
      input: [
        { type: 'message', role: 'developer', content: 'd' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 't' }, { type: 'input_image', image_url: 'data:image/png;base64,AA', detail: 'auto' }, { type: 'input_file', file_id: 'f1' }] },
        { type: 'message', role: 'assistant', content: 'a' },
        { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: 'r' },
      ],
      tools: [{ type: 'function', name: 'f', description: '', parameters: {}, strict: true }],
      tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'function', name: 'f' }] },
      text: { verbosity: 'low', format: { type: 'json_schema', name: 'n', schema: {}, strict: true } },
    });
  });

  it.each([
    { stop: 'END' }, { n: 3 }, { logprobs: true }, { logit_bias: { 1: 2 } }, { presence_penalty: 1 }, { frequency_penalty: 0.5 },
    { modalities: ['text', 'audio'] }, { audio: {} }, { prediction: {} }, { tools: [{ type: 'custom' }] }, { response_format: { type: 'other' } },
    { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: {} }] }] }, { messages: [{ role: 'function', content: 'x' }] },
  ])('%o has no equivalent', (extra) => {
    expect(chatToResponsesPayload({ ...base, ...extra })).toBeNull();
  });
});
