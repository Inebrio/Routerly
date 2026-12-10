/**
 * ROUT-998: a call that chat completions refuses and `/v1/responses` serves is recorded with the
 * input tokens the provider read from its prompt cache, and priced at the cache rate.
 * Real OpenAI adapter and SDK against a local fake upstream; only the usage store is mocked.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionRequest, ModelConfig } from '@routerly/shared';

vi.mock('../budget/budget.js', () => ({ isAllowed: vi.fn().mockResolvedValue(true), isAllowedForRoutingModel: vi.fn().mockResolvedValue(true), getLimitUsageSnapshot: vi.fn().mockResolvedValue([]), getModelLimitStatus: vi.fn().mockResolvedValue([]) }));
vi.mock('../usage/tracker.js', () => ({ trackUsage: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }));

import { llmChat, llmStream } from './execute.js';
import { trackUsage } from '../usage/tracker.js';
import { calculateCost } from '../../lib/cost.js';

const mockTrackUsage = vi.mocked(trackUsage);

const REFUSAL = (m: string) => ({ error: { message: `Function tools with reasoning_effort are not supported for ${m} in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.`, type: 'invalid_request_error', param: null, code: null } });
// Second identical send of a long prompt: OpenAI served 7330 of 9885 input tokens from its cache (box test, ROUT-998).
const answer = [
  { type: 'response.created', response: { id: 'resp_c', model: 'gpt-6-luna-2026' } },
  { type: 'response.output_item.added', item: { type: 'message', id: 'msg_1' } },
  { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'ok' },
  { type: 'response.completed', response: { id: 'resp_c', usage: { input_tokens: 9885, output_tokens: 120, total_tokens: 10005, input_tokens_details: { cached_tokens: 7330 }, output_tokens_details: { reasoning_tokens: 80 } } } },
];

let server: Server;
let endpoint: string;
const paths: string[] = [];

beforeAll(async () => {
  server = createServer((req, res: ServerResponse) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw) as { model: string };
      paths.push(req.url!);
      if (req.url === '/v1/responses') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(answer.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
        return;
      }
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(REFUSAL(body.model)));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => { server.close(); });
afterEach(() => { vi.clearAllMocks(); paths.length = 0; });

const model = (name: string) => ({
  id: `openai/${name}`, name, provider: 'openai', endpoint, apiKey: 'sk-test',
  cost: { inputPerMillion: 1, cachePerMillion: 0.1, outputPerMillion: 8 },
}) as ModelConfig;
const tools = [{ type: 'function', function: { name: 'get_weather', description: 'w', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
const req = (stream: boolean) => ({ model: 'x', messages: [{ role: 'user', content: 'hi' }], tools, reasoning_effort: 'high', ...(stream ? { stream: true } : {}) }) as unknown as ChatCompletionRequest;
const ctx = () => ({ routerId: 'r1', router: { id: 'r1', name: 'R', tokens: [], members: [], models: [], policies: [] }, callType: 'completion' as const }) as never;

// 2555 plain input at $1/M + 7330 cached at $0.1/M + 120 output at $8/M.
const discounted = (m: ModelConfig) => calculateCost(9885, 120, m, new Date(), 7330);

describe('usage of a call served by the responses fallback (ROUT-998)', () => {
  it('non-streaming: records the cached input tokens and the cache-rate cost', async () => {
    const m = model('gpt-6-luna-usage-a');
    const emitted: Array<{ message: string; details?: Record<string, unknown> }> = [];
    await llmChat(req(false), m, { ...(ctx() as object), emit: (e: never) => emitted.push(e) } as never);
    expect(paths).toEqual(['/v1/chat/completions', '/v1/responses']);
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 9885, cachedInputTokens: 7330, outputTokens: 120, outcome: 'success' }));
    const success = emitted.find((e) => e.message === 'model:success');
    expect(success?.details?.cachedInputTokens).toBe(7330);
    expect(success?.details?.totalCostUsd).toBe(discounted(m));
    // The discount is real: the same tokens without the cache cost more than twice as much.
    expect(discounted(m)!).toBeLessThan(calculateCost(9885, 120, m, new Date())! / 2);
  });

  it('streaming: records the cached input tokens from the closing usage chunk', async () => {
    const m = model('gpt-6-luna-usage-b');
    const { chunks } = await llmStream(req(true), m, ctx());
    for await (const _ of chunks) { /* drain */ }
    expect(paths).toEqual(['/v1/chat/completions', '/v1/responses']);
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 9885, cachedInputTokens: 7330, outputTokens: 120, outcome: 'success' }));
  });
});
