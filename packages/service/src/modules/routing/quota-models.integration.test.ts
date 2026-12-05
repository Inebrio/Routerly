import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ModelConfig, ProviderConnection, RouterConfig, TraceEntry, UsageRecord } from '@routerly/shared';

// Integration (ROUT-1049): the quota setting, the equivalent price and the consumption metric together,
// with the real health, cheapest and decision policies. Only storage, catalog and the decision model are fake.
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }));
vi.mock('../budget/budget.js', () => ({ isAllowed: vi.fn(), getViolatedLimits: vi.fn(), getLimitUsageSnapshot: vi.fn(), isAllowedForRoutingModel: vi.fn(async () => true) }));
vi.mock('../catalog/fetcher.js', () => ({
  catalogFetcher: { peek: vi.fn(() => ({ anthropic: { endpoint: '', models: [{ id: 'claude-sonnet-x', input: 3, output: 15 }] } })) },
}));
vi.mock('../usage/usageStore.js', async (orig) => ({ ...(await orig<object>()), readUsageRecords: vi.fn(async () => []) }));
vi.mock('../usage/tracker.js', () => ({ trackUsage: vi.fn(async () => {}) }));
vi.mock('../decision/dispatch.js', async (orig) => ({ ...(await orig<object>()), decideSafe: vi.fn() }));

import { routeRequest } from './router.js';
import { readConfig } from '../config/loader.js';
import { isAllowed, getViolatedLimits } from '../budget/budget.js';
import { decideSafe } from '../decision/dispatch.js';
import { classifyQuotaRecords } from '../usage/quota-consumption.js';
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js';

const model = (id: string, provider: string, input: number, output: number): ModelConfig => ({
  id, name: id, provider: provider as ModelConfig['provider'], endpoint: 'https://api.example.com/v1',
  cost: { inputPerMillion: input, outputPerMillion: output }, contextWindow: 128_000,
});
const claude = model('claude-sonnet-x', 'anthropic-oauth', 0, 0);
const deepseek = model('deepseek', 'deepseek', 1, 3);
const ollama = model('ollama', 'ollama', 0, 0);
const jev: ModelConfig = { ...model('jev', 'typesafe', 1, 1), capabilities: { decision: true } };

let connections: ProviderConnection[];
let instances: unknown[];

beforeEach(() => {
  vi.clearAllMocks();
  const split = splitModelsIntoInstancesConnections([claude, deepseek, ollama, jev]);
  ({ connections, instances } = split);
  vi.mocked(readConfig).mockImplementation(async (key: string) =>
    (key === 'connections' ? connections : key === 'instances' ? instances : []) as never);
  vi.mocked(isAllowed).mockResolvedValue(true);
  vi.mocked(getViolatedLimits).mockResolvedValue([]);
  // The decision model always prefers Claude, as measured on the Development router.
  vi.mocked(decideSafe).mockImplementation(async (_model, _state, questions) => ({
    ok: true,
    result: {
      model: 'jev', inputTokens: 10, outputTokens: 1, latencyMs: 1,
      answers: Object.fromEntries(Object.keys(questions).map((key, i) => [key, { type: 'score' as const, score: i === 0 ? 4 : 1, confidence: 0.99, probabilities: {} }])),
    },
  }));
});

const router = (extra: Partial<RouterConfig>): RouterConfig => ({
  id: 'r1049', name: 'r1049', tokens: [], members: [],
  models: [claude, deepseek, ollama].map(m => ({ modelId: m.id })),
  policies: [
    { type: 'decision', enabled: true, config: { mode: 'models', model: 'jev' } },
    { type: 'health', enabled: true },
    { type: 'cheapest', enabled: true },
  ],
  ...extra,
});

/** The events a caller receives while the request is routed: what ends up in the call trace. */
const route = async (extra: Partial<RouterConfig>, requested = 'auto') => {
  const events: TraceEntry[] = [];
  const result = await routeRequest({ model: requested, messages: [{ role: 'user', content: 'hi' }] } as never, router(extra), undefined, e => events.push(e));
  return { ...result, events };
};

describe('quota models across routing, price and consumption (ROUT-1049)', () => {
  it('with quotaLastResort a healthy pay-per-use or local model goes first, whatever the decision model prefers', async () => {
    const result = await route({ quotaLastResort: true });
    expect(result.models.map(m => m.model).at(-1)).toBe('claude-sonnet-x');
    expect(result.models).toHaveLength(3);
    const quota = result.events.find(t => t.message === 'router:quota-model');
    expect(quota?.details).toMatchObject({ model: 'claude-sonnet-x', reason: expect.any(String) });
  });

  it('the decision model is never told that a subscription model is free', async () => {
    await route({});
    const state = vi.mocked(decideSafe).mock.calls[0]![1] as string;
    expect(state).toContain('c0 = claude-sonnet-x: no operator guidance; provider anthropic-oauth; price included in a subscription quota that every call consumes, equivalent price 9 USD per 1M tokens');
    expect(state).toContain('provider ollama; price free');
  });

  it('a router without the setting keeps ranking by policy: nothing is switched on by default', async () => {
    const result = await route({});
    expect(result.models[0]!.model).toBe('claude-sonnet-x');
    expect(result.events.some(t => t.message === 'router:quota-model')).toBe(false);
  });

  it('a client that names the Claude model gets it first', async () => {
    const result = await route({ quotaLastResort: true }, 'claude-sonnet-x');
    expect(result.models[0]!.model).toBe('claude-sonnet-x');
    expect(result.events.some(t => t.message === 'router:quota-model')).toBe(false);
  });

  const chosen = (result: { events: TraceEntry[]; trace: TraceEntry[] }) => {
    const events = result.events.filter(t => t.message === 'router:quota-selected');
    // Streamed to the caller and kept in the returned trace (route preview), once each.
    expect(result.trace.filter(t => t.message === 'router:quota-selected')).toEqual(events);
    return events.map(t => t.details);
  };

  it.each([
    ['ranked first with the setting off', {}, 'auto', 'ranked'],
    ['named by the client with the setting on', { quotaLastResort: true }, 'claude-sonnet-x', 'requested'],
  ])('traces that a quota model was chosen when it is %s', async (_n, extra, requested, cause) => {
    expect(chosen(await route(extra, requested))).toEqual([{ model: 'claude-sonnet-x', connection: 'conn-claude-sonnet-x', reason: 'subscription', cause }]);
  });

  it('traces a quota model chosen as the only candidate left', async () => {
    vi.mocked(isAllowed).mockImplementation(async m => (m as ModelConfig).id === 'claude-sonnet-x');
    expect(chosen(await route({ quotaLastResort: true }))).toEqual([expect.objectContaining({ cause: 'only-candidate' })]);
  });

  it('traces a quota model chosen because no other quota-free model is on the router', async () => {
    const copilot = model('copilot', 'github-copilot', 0, 0);
    ({ connections, instances } = splitModelsIntoInstancesConnections([claude, copilot, jev]));
    const result = await route({ quotaLastResort: true, models: [claude, copilot].map(m => ({ modelId: m.id })) });
    expect(chosen(result)).toEqual([expect.objectContaining({ model: result.models[0]!.model, cause: 'no-alternative' })]);
  });

  it('traces nothing when the chosen model is pay-per-use or local', async () => {
    expect(chosen(await route({ quotaLastResort: true }))).toEqual([]);
  });

  it('serves the quota model when the others are out of budget', async () => {
    vi.mocked(isAllowed).mockImplementation(async m => (m as ModelConfig).id === 'claude-sonnet-x');
    const result = await route({ quotaLastResort: true });
    expect(result.models.map(m => m.model)).toEqual(['claude-sonnet-x']);
  });

  it('counts routing calls made on a quota connection in the consumption, not only completions', () => {
    const record = (modelId: string, callType: 'routing' | 'completion') => ({
      id: `${modelId}-${callType}`, timestamp: new Date().toISOString(), routerId: 'r1049', modelId, callType,
      inputTokens: 100, outputTokens: 10, cost: 0, latencyMs: 1, outcome: 'success',
    }) as unknown as UsageRecord;
    const { quota } = classifyQuotaRecords(
      [record('claude-sonnet-x', 'routing'), record('claude-sonnet-x', 'completion'), record('deepseek', 'completion')],
      { instances: instances as never, connections, routers: [router({})] },
    );
    expect(quota.map(r => r.callType)).toEqual(['routing', 'completion']);
  });
});
