import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ModelConfig, ProviderConnection, RouterConfig } from '@routerly/shared';

// Integration (ROUT-1061): the real cheapest policy through routeRequest.
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }));
vi.mock('../budget/budget.js', () => ({ isAllowed: vi.fn(), getViolatedLimits: vi.fn(), getLimitUsageSnapshot: vi.fn() }));
vi.mock('../catalog/fetcher.js', () => ({
  catalogFetcher: { peek: vi.fn(() => ({ anthropic: { endpoint: '', models: [{ id: 'claude-sonnet-x', input: 3, output: 15 }] } })) },
}));

import { routeRequest } from './router.js';
import { readConfig } from '../config/loader.js';
import { isAllowed, getViolatedLimits } from '../budget/budget.js';
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js';

afterEach(() => { vi.clearAllMocks(); });

const model = (id: string, provider: string, input: number, output: number): ModelConfig => ({
  id, name: id, provider: provider as ModelConfig['provider'], endpoint: 'https://api.example.com/v1',
  cost: { inputPerMillion: input, outputPerMillion: output }, contextWindow: 128_000,
});
const claude = model('claude-sonnet-x', 'anthropic-oauth', 0, 0);
const deepseek = model('deepseek', 'deepseek', 1, 3);

async function run(models: ModelConfig[], patch: (c: ProviderConnection) => void = () => {}) {
  const { instances, connections } = splitModelsIntoInstancesConnections(models);
  connections.forEach(patch);
  vi.mocked(readConfig).mockImplementation(async (key: string) =>
    (key === 'connections' ? connections : key === 'instances' ? instances : []) as never);
  vi.mocked(isAllowed).mockResolvedValue(true);
  vi.mocked(getViolatedLimits).mockResolvedValue([]);
  const router: RouterConfig = {
    id: 'r1061', name: 'r1061', tokens: [], members: [],
    models: models.map(m => ({ modelId: m.id })),
    policies: [{ type: 'cheapest', enabled: true, config: {} }],
  };
  const result = await routeRequest({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] } as never, router);
  const entry = result.trace.find(t => t.message === 'policy:result:cheapest')!;
  const routing = (entry.details as { routing: { model: string; point: number; priceUnknown?: boolean; detail?: Record<string, unknown> }[] }).routing;
  return { first: result.models[0]!.model, row: (id: string) => routing.find(r => r.model === id)! };
}

describe('cheapest: quota models are compared at an equivalent price (ROUT-1061)', () => {
  it('a high quotaCost keeps the subscription model from winning cheapest', async () => {
    const { first, row } = await run([claude, deepseek], c => {
      if (c.providerId === 'anthropic-oauth') c.quotaCost = { inputPerMillion: 100, outputPerMillion: 100 };
    });
    expect(first).toBe('deepseek');
    expect(row('claude-sonnet-x').point).toBeCloseTo(0.02, 5);
    expect(row('claude-sonnet-x').detail).toEqual({ costFrom: 'quotaCost', pricePerMillion: 100 });
    expect(row('deepseek')).toMatchObject({ point: 1 });
    expect(row('deepseek').detail).toEqual({ pricePerMillion: 2 });
  });

  it('without quotaCost the public list price applies, never the 0 of the subscription entry', async () => {
    const { first, row } = await run([claude, deepseek]);
    expect(first).toBe('deepseek');
    expect(row('claude-sonnet-x').point).toBeCloseTo(2 / 9, 5);
    expect(row('claude-sonnet-x').detail).toEqual({ costFrom: 'model', pricePerMillion: 9, priceProvider: 'anthropic' });
  });

  it('a low quotaCost makes it the cheapest again, as the operator asked', async () => {
    const { first } = await run([claude, deepseek], c => {
      if (c.providerId === 'anthropic-oauth') c.quotaCost = { inputPerMillion: 0.1, outputPerMillion: 0.1 };
    });
    expect(first).toBe('claude-sonnet-x');
  });

  it('quotaBased false keeps the model price, 0 included', async () => {
    const { first, row } = await run([claude, deepseek], c => {
      if (c.providerId === 'anthropic-oauth') c.quotaBased = false;
    });
    expect(first).toBe('claude-sonnet-x');
    expect(row('claude-sonnet-x')).toMatchObject({ point: 1 });
    expect(row('claude-sonnet-x').detail).toEqual({ pricePerMillion: 0 });
  });

  it('an unpriceable quota model is neutral and flagged, not free', async () => {
    const { first, row } = await run([model('mystery', 'github-copilot', 0, 0), deepseek]);
    expect(first).toBe('deepseek');
    expect(row('mystery')).toMatchObject({ point: 0.5, priceUnknown: true });
  });

  it('a really free pay-per-use model still beats every priced one, quota models included', async () => {
    const { first, row } = await run([claude, model('local', 'ollama', 0, 0), deepseek]);
    expect(first).toBe('local');
    expect(row('deepseek').point).toBeCloseTo(0.5, 5);
    expect(row('claude-sonnet-x').point).toBeCloseTo(0.5 * 2 / 9, 5);
  });
});
