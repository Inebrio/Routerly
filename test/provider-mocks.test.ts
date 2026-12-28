import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { createResponseAssembler, type ChatCompletionRequest, type ChatCompletionResponse, type ModelConfig, type StreamChunk } from '@routerly/shared';
import { isTruncated } from '../packages/service/src/modules/provider/internal-call.js';
// @ts-expect-error plain ESM tool, no typings
import { startMocks } from '../tools/provider-mocks/index.mjs';
import { AnthropicWebAdapter } from '../packages/service/src/modules/provider/anthropic-web.js';
import { OpenAIWebAdapter } from '../packages/service/src/modules/provider/openai-web.js';
import { AzureOpenAIAdapter } from '../packages/service/src/modules/provider/azure-openai.js';
import { BedrockAdapter } from '../packages/service/src/modules/provider/bedrock.js';
import { VertexAdapter } from '../packages/service/src/modules/provider/vertex.js';
import { OllamaAdapter } from '../packages/service/src/modules/provider/ollama.js';
import { OllamaEmbeddingProvider } from '../packages/service/src/modules/embeddings/ollama.js';
import { detectModelReasoning } from '../packages/service/src/modules/provider/ollama-detect.js';
import { recordProviderQuota, clearProviderQuota } from '../packages/service/src/modules/budget/provider-quota.js';
import { snapshotLimits } from '../packages/service/src/modules/budget/budget.js';
import type { ProviderAdapter } from '../packages/service/src/modules/provider/types.js';

const TEXT = 'Hello from the provider mock';
const req: ChatCompletionRequest = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };

let mocks: { url: string; close: () => Promise<void>; requests: Array<{ path: string }> };
beforeAll(async () => { mocks = await startMocks(); });
afterAll(async () => { await mocks.close(); });
beforeEach(() => { mocks.requests.length = 0; });

type Case = { name: string; adapter: ProviderAdapter; model: (cred: string) => ModelConfig };
const base = { cost: { inputPerMillion: 0, outputPerMillion: 0 } };
const cases: Case[] = [
  { name: 'anthropic-web', adapter: new AnthropicWebAdapter(),
    model: c => ({ ...base, id: 'anthropic-web/claude-mock', name: 'x', provider: 'anthropic-web', endpoint: mocks.url, apiKey: c }) as ModelConfig },
  { name: 'openai-web', adapter: new OpenAIWebAdapter(),
    model: c => ({ ...base, id: 'openai-web/gpt-mock', name: 'x', provider: 'openai-web', endpoint: mocks.url, apiKey: c }) as ModelConfig },
  { name: 'azure-openai', adapter: new AzureOpenAIAdapter(),
    model: c => ({ ...base, id: 'azure-openai/gpt', name: 'x', provider: 'azure-openai', endpoint: mocks.url, apiKey: c, azureResourceName: 'r', azureDeploymentId: 'dep', azureApiVersion: '2024-10-21' }) as ModelConfig },
  { name: 'bedrock', adapter: new BedrockAdapter(),
    model: c => ({ ...base, id: 'bedrock/anthropic.claude-mock-v1:0', name: 'x', provider: 'bedrock', endpoint: mocks.url, awsAccessKeyId: c, awsSecretAccessKey: 's', awsRegion: 'eu-west-1' }) as ModelConfig },
  { name: 'vertex', adapter: new VertexAdapter(),
    model: c => ({ ...base, id: 'vertex/google/gemini-mock', name: 'x', provider: 'vertex', endpoint: mocks.url, apiKey: c, vertexProjectId: 'p', vertexLocation: 'europe-west1' }) as ModelConfig },
];

async function collect(it: AsyncIterable<StreamChunk>): Promise<string> {
  let out = '';
  for await (const c of it) out += (c.choices[0]?.delta?.content as string | undefined) ?? '';
  return out;
}

describe.each(cases)('provider mock: $name', ({ adapter, model }) => {
  it('non-stream returns the canned reply', async () => {
    const r = await adapter.chatCompletion(req, model('mock-ok'));
    expect(r.choices[0]!.message.content).toBe(TEXT);
  });

  it('stream returns the canned reply in several chunks', async () => {
    expect(await collect(adapter.streamCompletion(req, model('mock-ok')))).toBe(TEXT);
  });

  it('401 for a credential that is not a mock one', async () => {
    await expect(adapter.chatCompletion(req, model('sk-real-looking'))).rejects.toThrow(/401|403|auth|key|token|security/i);
  });

  it('rate limit (429) surfaces as an error', async () => {
    await expect(adapter.chatCompletion(req, model('mock-429'))).rejects.toThrow(/429/);
  });

  it('interrupted stream (mock-cut) fails or ends early, never the full reply', async () => {
    const got = await collect(adapter.streamCompletion(req, model('mock-cut'))).catch(() => '<error>');
    expect(got).not.toBe(TEXT);
  });
});

describe('provider mock: web-specific errors', () => {
  it('claude.ai 429 carries Retry-After', async () => {
    const [{ adapter, model }] = cases;
    await expect(adapter.chatCompletion(req, model('mock-429'))).rejects.toThrow(/429.*retry after 30s/s);
  });

  it('chatgpt.com 403 is the Cloudflare challenge page', async () => {
    const { adapter, model } = cases[1]!;
    await expect(adapter.chatCompletion(req, model('mock-403'))).rejects.toThrow(/403.*Cloudflare/s);
  });

  it('request log records the response status', async () => {
    const { adapter, model } = cases[0]!;
    await adapter.chatCompletion(req, model('mock-ok'));
    const raw = await (await fetch(`${mocks.url}/__mock/requests`)).json() as Array<{ status?: number }>;
    expect(raw.length).toBeGreaterThan(0);
    expect(raw.every(r => typeof r.status === 'number')).toBe(true);
  });

  it('claude.ai conversation is deleted after the call', async () => {
    const { adapter, model } = cases[0]!;
    await adapter.chatCompletion(req, model('mock-ok'));
    const raw = await (await fetch(`${mocks.url}/__mock/requests`)).json() as Array<{ method: string }>;
    expect(raw.map(r => r.method)).toContain('DELETE');
  });
});

describe('provider mock: cloud-specific errors', () => {
  it('bedrock 403 AccessDenied and 429 Throttling', async () => {
    const { adapter, model } = cases[3]!;
    await expect(adapter.chatCompletion(req, model('mock-403'))).rejects.toThrow(/AccessDenied|access to the model/);
    await expect(adapter.chatCompletion(req, model('mock-429'))).rejects.toThrow(/Throttl|Too many/);
  });

  it('request secrets are masked in the request log', async () => {
    const { adapter, model } = cases[2]!;
    await adapter.chatCompletion(req, model('mock-secret-value-123'));
    const raw = JSON.stringify(await (await fetch(`${mocks.url}/__mock/requests`)).json());
    expect(raw).not.toContain('mock-secret-value-123');
  });
});

describe('adapters honour the connection endpoint only when set', () => {
  it('azure: default host without endpoint', () => {
    const client = (new AzureOpenAIAdapter() as unknown as { getClient(m: ModelConfig): { baseURL: string } })
      .getClient({ ...cases[2]!.model('k'), endpoint: '' });
    expect(client.baseURL).toBe('https://r.openai.azure.com/openai/deployments/dep');
  });

  it('bedrock: default host without endpoint', () => {
    const url = (new BedrockAdapter() as unknown as { buildUrl(m: ModelConfig, s: boolean): string })
      .buildUrl({ ...cases[3]!.model('k'), endpoint: '' }, false);
    expect(url).toBe('https://bedrock-runtime.eu-west-1.amazonaws.com/model/anthropic.claude-mock-v1%3A0/converse');
  });

  it('requests reach the mock paths', async () => {
    await cases[3]!.adapter.chatCompletion(req, cases[3]!.model('mock-ok'));
    await cases[4]!.adapter.chatCompletion(req, cases[4]!.model('mock-ok'));
    const paths = mocks.requests.map(r => r.path);
    expect(paths).toContain('/model/anthropic.claude-mock-v1%3A0/converse');
    expect(paths).toContain('/v1beta1/projects/p/locations/europe-west1/endpoints/openapi/chat/completions');
  });
});

describe('provider mock: moderation refusals (ROUT-630)', () => {
  const { adapter, model } = cases[2]!; // azure-openai; vertex shares the same handler

  it('mock-refuse is a 400 content_filter error', async () => {
    await expect(adapter.chatCompletion(req, model('mock-refuse'))).rejects.toThrow(/content_filter|content management policy/i);
  });

  it('mock-refusal answers 200 with finish_reason content_filter and no content', async () => {
    const r = await adapter.chatCompletion(req, model('mock-refusal'));
    expect(r.choices[0]!.finish_reason).toBe('content_filter');
    expect(r.choices[0]!.message.content ?? '').toBe('');
  });

  it('mock-refusal-late streams one content chunk, then the content_filter stop', async () => {
    const finishes: Array<string | null | undefined> = [];
    let text = '';
    for await (const c of adapter.streamCompletion(req, model('mock-refusal-late'))) {
      text += (c.choices[0]?.delta?.content as string | undefined) ?? '';
      finishes.push(c.choices[0]?.finish_reason);
    }
    expect(text).toBe('Hello');
    expect(finishes).toContain('content_filter');
  });

  it('mock-refusal streams no content before the content_filter stop', async () => {
    let text = '';
    const finishes: Array<string | null | undefined> = [];
    for await (const c of adapter.streamCompletion(req, model('mock-refusal'))) {
      text += (c.choices[0]?.delta?.content as string | undefined) ?? '';
      finishes.push(c.choices[0]?.finish_reason);
    }
    expect(text).toBe('');
    expect(finishes).toContain('content_filter');
  });
});

describe('provider mock: quota headers feed the provider source of a connection limit', () => {
  afterAll(() => clearProviderQuota());
  it('mock-quota: limit with providerWindow reports source provider, then estimated without data', async () => {
    const m = cases[2]!.model('mock-quota');
    const lim = { metric: 'calls' as const, windowType: 'session' as const, sessionHours: 5, value: 100, providerWindow: 'requests' };
    const scope = { connectionId: 'conn-mock-quota' };
    expect(snapshotLimits([lim], [], new Date(), scope)[0]!.source).toBe('estimated');
    await cases[2]!.adapter.chatCompletion(req, m, { onResponseHeaders: h => recordProviderQuota(scope.connectionId, h) });
    const [s] = snapshotLimits([lim], [], new Date(), scope);
    expect(s).toMatchObject({ source: 'provider', current: 75, remaining: 25, quotaSource: 'header' });
    expect(new Date(s!.resetsAt!).getTime()).toBeGreaterThan(Date.now() + 3_000_000);
  });
});

describe('provider mock: Ollama Cloud (ROUT-649)', () => {
  const cloud = (apiKey?: string) => ({ ...base, id: 'ollama-cloud/gpt-oss:120b', name: 'x', provider: 'ollama-cloud', endpoint: `${mocks.url}/v1`, ...(apiKey ? { apiKey } : {}) }) as ModelConfig;
  const adapter = new OllamaAdapter();

  it('chat with the connection key answers 200 (non-stream and stream)', async () => {
    const r = await adapter.chatCompletion(req, cloud('mock-ok'));
    expect(r.choices[0]!.message.content).toBe(TEXT);
    expect(await collect(adapter.streamCompletion(req, cloud('mock-ok')))).toBe(TEXT);
    // The key reaches the upstream as Bearer, and the request log masks it (secrets never appear in logs).
    const sent = mocks.requests.filter((r: any) => r.path === '/v1/chat/completions') as any[];
    expect(sent.length).toBe(2);
    expect(sent.every(r => String(r.headers.authorization).startsWith('Bearer '))).toBe(true);
    expect(JSON.stringify(sent)).not.toContain('mock-ok');
  });

  it('answers what POST /__mock/reply programmed for the model, stream and non-stream (RLY-614)', async () => {
    const content = '{"reason": "Il testo richiede la pianificazione';
    const program = (body: unknown) => fetch(`${mocks.url}/__mock/reply`, { method: 'POST', body: JSON.stringify(body) });
    expect((await program({ model: req.model })).status).toBe(400);
    expect((await program({ model: 'gpt-oss:120b', content, finishReason: 'length' })).status).toBe(200);
    const ask = { ...req, model: 'gpt-oss:120b' };
    try {
      const r = await adapter.chatCompletion(ask, cloud('mock-ok'));
      expect(r.choices[0]).toMatchObject({ message: { content }, finish_reason: 'length' });
      // The path of a judge call on Ollama: the stream folded back, finish reason kept.
      const assembler = createResponseAssembler();
      for await (const c of adapter.streamCompletion(ask, cloud('mock-ok'))) assembler.push(c);
      const folded = assembler.result().response as unknown as ChatCompletionResponse;
      expect(folded.choices[0]!.message.content).toBe(content);
      expect(isTruncated(folded)).toBe(true);
    } finally {
      await fetch(`${mocks.url}/__mock/reply`, { method: 'DELETE' });
    }
    expect((await adapter.chatCompletion(ask, cloud('mock-ok'))).choices[0]!.message.content).toBe(TEXT);
  });

  it('without a key the mock answers 401 (the Authorization header is the connection key only)', async () => {
    await expect(adapter.chatCompletion(req, cloud())).rejects.toMatchObject({ status: 401 });
  });

  it('embeddings send the key to /api/embed and fail 401 without one', async () => {
    const embedder = new OllamaEmbeddingProvider(`${mocks.url}/v1`, 'mock-ok');
    await expect(embedder.embed(['a'], 'embeddinggemma')).resolves.toMatchObject({ embeddings: [[0.1, 0.2, 0.3]] });
    await expect(new OllamaEmbeddingProvider(`${mocks.url}/v1`).embed(['a'], 'embeddinggemma')).rejects.toThrow('(401)');
  });
});

describe('provider mock: Ollama /api/show for the reasoning probe (ROUT-1322)', () => {
  const conn = (providerId: string, apiKey?: string) => ({ id: 'c', providerId, label: 'o', endpoint: `${mocks.url}/v1`, credentials: apiKey ? { apiKey } : {}, enabled: true }) as never;
  const inst = (upstreamModelId: string) => ({ id: `o/${upstreamModelId}`, connectionId: 'c', upstreamModelId, contextWindow: 0 });

  it('answers the probe for local Ollama (no key) and ollama-cloud (mock key)', async () => {
    expect(await detectModelReasoning(inst('gpt-oss:20b'), conn('ollama'))).toMatchObject({ ok: true, detected: { thinking: true, levels: ['low', 'medium', 'high'] } });
    expect(await detectModelReasoning(inst('qwen3:4b'), conn('ollama-cloud', 'mock-ok'))).toMatchObject({ ok: true, detected: { thinking: true } });
    expect(await detectModelReasoning(inst('llama3.2'), conn('ollama'))).toMatchObject({ ok: true, detected: { thinking: false } });
  });

  it('wrong key 401, unknown model 404, old Ollama without capabilities', async () => {
    expect(await detectModelReasoning(inst('qwen3:4b'), conn('ollama-cloud', 'wrong'))).toEqual({ ok: false, reason: 'unauthorized' });
    expect(await detectModelReasoning(inst('nope'), conn('ollama'))).toEqual({ ok: false, reason: 'not_found' });
    expect(await detectModelReasoning(inst('old-ollama'), conn('ollama'))).toEqual({ ok: false, reason: 'bad_response' });
  });
});

describe('provider mock: GitHub Copilot account models (ROUT-655)', () => {
  it('lists the models only for an exchanged Copilot token', async () => {
    const ok = await fetch(`${mocks.url}/models`, { headers: { authorization: 'Bearer mock-cop-secret-1' } });
    expect(((await ok.json()) as { data: { id: string }[] }).data.map((m) => m.id)).toContain('gpt-4.1');
    expect((await fetch(`${mocks.url}/models`, { headers: { authorization: 'Bearer nope' } })).status).toBe(401);
  });
});

// ROUT-948: the two protocols the verbatim and OAuth lanes forward to. Their end to end run (Routerly in front of
// these routes) is packages/service/src/modules/reverse-proxy/orchestrator-verbatim-attribution.test.ts.
describe.each([
  { name: 'anthropic messages', path: '/v1/messages', headers: (c: string): Record<string, string> => ({ 'x-api-key': c }), text: 'event: message_stop' },
  { name: 'anthropic messages (OAuth)', path: '/v1/messages', headers: (c: string): Record<string, string> => ({ authorization: `Bearer ${c}` }), text: 'event: message_stop' },
  { name: 'codex responses (openai-oauth)', path: '/backend-api/codex/responses', headers: (c: string): Record<string, string> => ({ authorization: `Bearer ${c}.mock.jwt` }), text: 'event: response.completed' },
])('provider mock: $name', ({ path, headers, text }) => {
  const call = (cred: string) => fetch(`${mocks.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers(cred) },
    body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });

  it('streams the canned reply to the end', async () => {
    const res = await call('mock-ok');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('Hello');
    expect(body).toContain(text);
  });

  it.each([['mock-429', 429], ['mock-500', 500], ['mock-503', 503], ['mock-401', 401], ['sk-real-looking', 401]] as const)('%s answers %i', async (cred, status) => {
    expect((await call(cred)).status).toBe(status);
  });

  it('interrupted stream (mock-cut) never reaches the end event', async () => {
    const got = await call('mock-cut').then((r) => r.text()).catch(() => '<error>');
    expect(got).not.toContain(text);
  });
});

describe('provider mock: anthropic messages without streaming', () => {
  it('answers a message with its usage', async () => {
    const res = await fetch(`${mocks.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'mock-ok' }, body: '{"model":"m","messages":[]}' });
    expect(await res.json()).toMatchObject({ type: 'message', content: [{ type: 'text', text: TEXT }], usage: { input_tokens: 7, output_tokens: 5 } });
  });
});

describe('provider mock: simulated Anthropic prompt cache (mock-cache, ROUT-1076)', () => {
  const body = (text: string, extra: object = {}) => ({
    model: 'claude-x', system: [{ type: 'text', text: 'rules '.repeat(50), cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: [{ type: 'text', text, cache_control: { type: 'ephemeral' } }] }], ...extra,
  });
  const post = async (path: string, payload: object, key = 'mock-cache') =>
    (await fetch(`${mocks.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key }, body: JSON.stringify(payload) }));
  const report = async (since: number) => (await (await fetch(`${mocks.url}/__mock/cache?since=${since}`)).json()) as { count: number; violations: Array<{ kind: string }> };

  it('writes, then reads, then forgets once the clock passes the lifetime', async () => {
    const usage = async () => ((await (await post('/v1/messages', body('first question'))).json()) as { usage: Record<string, number> }).usage;
    const first = await usage();
    expect(first.cache_creation_input_tokens).toBeGreaterThan(0);
    expect(first.cache_read_input_tokens).toBe(0);
    const second = await usage();
    expect([second.cache_read_input_tokens, second.cache_creation_input_tokens]).toEqual([first.cache_creation_input_tokens, 0]);
    await post('/__mock/clock', { advanceMs: 5 * 60_000 + 1_000 });
    expect((await usage()).cache_read_input_tokens).toBe(0);
  });

  it('offers a tool loop, streaming too, and reports a rewritten prefix and a model switch', async () => {
    const { count } = await report(0);
    const tools = [{ name: 'Glob', input_schema: { type: 'object' } }];
    const answer = (await (await post('/v1/messages', body('look', { tools }))).json()) as { stop_reason: string; content: Array<{ type: string; name?: string }> };
    expect(answer.stop_reason).toBe('tool_use');
    expect(answer.content[0]).toMatchObject({ type: 'tool_use', name: 'Glob' });
    const stream = await (await post('/v1/messages', body('look again', { tools, stream: true, model: 'claude-y' }))).text();
    expect(stream).toContain('input_json_delta');
    expect(stream).toContain('cache_creation_input_tokens');
    expect((await report(count)).violations.map((v) => v.kind)).toEqual(['model-switch', 'prefix-rewritten']);
  });

  it('leaves the other credentials as they were', async () => {
    const plain = (await (await post('/v1/messages', body('hi'), 'mock-ok')).json()) as { usage: object; content: unknown };
    expect(plain.usage).toEqual({ input_tokens: 7, output_tokens: 5 });
    expect(plain.content).toEqual([{ type: 'text', text: TEXT }]);
  });
});

describe('provider mock: Anthropic quota headers (ROUT-1277)', () => {
  const call = (key: string, stream: boolean) =>
    fetch(`${mocks.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ model: 'm', messages: [], stream }) });

  it.each([false, true])('mock-unified answers 200 with the 5h and 7d windows (stream %s)', async (stream) => {
    const res = await call('mock-unified', stream);
    expect(res.status).toBe(200);
    expect(res.headers.get('anthropic-ratelimit-unified-5h-utilization')).toBe('0.42');
    expect(res.headers.get('anthropic-ratelimit-unified-7d-utilization')).toBe('0.18');
    expect(Number(res.headers.get('anthropic-ratelimit-unified-5h-reset'))).toBeGreaterThan(Date.now() / 1000);
    await res.text();
  });

  it.each([false, true])('mock-unified-429 is a rejected five_hour window without retry-after (stream %s)', async (stream) => {
    const res = await call('mock-unified-429', stream);
    expect(res.status).toBe(429);
    expect(res.headers.get('anthropic-ratelimit-unified-status')).toBe('rejected');
    expect(res.headers.get('anthropic-ratelimit-unified-representative-claim')).toBe('five_hour');
    expect(res.headers.get('retry-after')).toBeNull();
    const reset = Number(res.headers.get('anthropic-ratelimit-unified-reset')) * 1000;
    expect(reset - Date.now()).toBeGreaterThan(9 * 60_000);
    await res.text();
  });

  it.each([false, true])('mock-ratelimit answers 200 with requests and tokens windows (stream %s)', async (stream) => {
    const res = await call('mock-ratelimit', stream);
    expect(res.status).toBe(200);
    expect(res.headers.get('anthropic-ratelimit-requests-limit')).toBe('50');
    expect(res.headers.get('anthropic-ratelimit-tokens-remaining')).toBe('38500');
    expect(Date.parse(res.headers.get('anthropic-ratelimit-tokens-reset')!)).toBeGreaterThan(Date.now());
    await res.text();
  });
});

describe('provider mock: forwarded paths (RLY-636)', () => {
  it('records the length and digest of the raw bytes, also when they are not UTF-8', async () => {
    const bytes = new Uint8Array([0x1f, 0x8b, 0, 255, 254, 13, 10]);
    const res = await fetch(`${mocks.url}/v1/files`, { method: 'POST', headers: { authorization: 'Bearer mock-ok', 'content-type': 'application/octet-stream' }, body: bytes });
    expect(res.status).toBe(200);
    expect(mocks.requests[0]).toMatchObject({ bodyBytes: bytes.length, bodySha256: createHash('sha256').update(bytes).digest('hex') });
  });

  it('answers the same bytes twice and takes the text from x-mock-text', async () => {
    const complete = () => fetch(`${mocks.url}/v1/completions`, {
      method: 'POST', headers: { authorization: 'Bearer mock-ok', 'x-mock-text': 'banana' }, body: '{"prompt":"x","n":2}',
    }).then((r) => r.text());
    const first = await complete();
    expect(await complete()).toBe(first);
    expect((JSON.parse(first) as { choices: Array<{ text: string }> }).choices.map((c) => c.text)).toEqual([TEXT, 'banana']);
  });
});
