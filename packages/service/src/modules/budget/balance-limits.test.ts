import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig, ProviderConnection, RouterConfig } from '@routerly/shared';

let connections: unknown[] = [];
let instances: unknown[] = [];
let routers: unknown[] = [];
vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(async (name: string) => (name === 'connections' ? connections : name === 'instances' ? instances : name === 'routers' ? routers : [])),
}));
vi.mock('../usage/usageStore.js', () => ({ readUsageRecords: vi.fn(async () => []) }));
vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }));

import { budgetRemainingPolicy } from '../routing/policies/budget-remaining.js';
import { getConnectionQuotaWindows, getLimitUsageSnapshot, isAllowed } from './budget.js';
import './index.js';
import { pollProviderQuota, providerReadStatus, stopProviderPoller } from './provider-read.js';
import { clearProviderQuota, getProviderRead, recordProviderRead } from './provider-quota.js';
import { validateLimits } from './limit-schema.js';

const NOW = Date.parse('2026-12-10T10:00:00Z');
const MIN = 60_000;
const fetchMock = vi.fn();
const balanceAnswer = (usd: number) => fetchMock.mockImplementation(async () => new Response(JSON.stringify({ balance_infos: [{ currency: 'USD', total_balance: String(usd) }] })));
const connection = (quota: ProviderConnection['quota'] = { provider: { enabled: true } }) =>
  ({ id: 'c1', providerId: 'deepseek', label: 'DeepSeek', credentials: { apiKey: 'sk-secret' }, enabled: true, quota }) as unknown as ProviderConnection;
const model = { id: 'ds', connectionId: 'c1', limits: [{ metric: 'cost', windowType: 'period', period: 'monthly', value: 5, providerWindow: 'balance' }] } as unknown as ModelConfig;
const router = { id: 'r1', models: [{ modelId: 'ds' }] } as unknown as RouterConfig;
const snapshot = async () => (await getLimitUsageSnapshot(model, router))[0]!;
const declared = (unit: 'units' | 'percent', used: number) => ({ declared: [{ window: 'balance', unit, used, ...(unit === 'units' ? { limit: 20 } : {}), declaredAt: new Date(NOW).toISOString() }] });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', fetchMock);
  connections = [connection()];
  instances = [model];
  routers = [router];
});
afterEach(() => {
  stopProviderPoller();
  clearProviderQuota();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a balance limit stops the model under the floor (ROUT-1366)', () => {
  it('read, spend, stop at the floor, top up, resume', async () => {
    balanceAnswer(20);
    await pollProviderQuota();
    expect(await isAllowed(model, router)).toBe(true);
    expect(await snapshot()).toMatchObject({ value: 15, current: 0, remaining: 15, source: 'provider', quotaSource: 'provider', window: 'monthly (balance, minimum $5)' });
    expect(await snapshot()).not.toHaveProperty('resetsAt');

    vi.advanceTimersByTime(MIN);
    balanceAnswer(4);
    await pollProviderQuota();
    expect(await isAllowed(model, router)).toBe(false);
    expect(await snapshot()).toMatchObject({ value: 15, current: 16, remaining: -1 });
    expect((await getConnectionQuotaWindows('c1'))).toEqual([expect.objectContaining({
      window: 'balance', kind: 'balance', unit: 'usd', limit: 20, used: 16, remaining: 4, limitDerived: true, origin: 'provider',
    })]);

    vi.advanceTimersByTime(MIN);
    balanceAnswer(30);
    await pollProviderQuota();
    expect(await isAllowed(model, router)).toBe(true);
    expect((await getConnectionQuotaWindows('c1'))[0]).toMatchObject({ limit: 30, used: 0, remaining: 30 });
  });

  it('a first read already under the floor stops, at 0 too; the trace headroom is 0, never NaN', async () => {
    for (const usd of [3, 0, 5]) {
      clearProviderQuota();
      recordProviderRead('c1', [{ window: 'balance', unit: 'usd', remaining: usd }]);
      expect(await isAllowed(model, router)).toBe(false);
      const out = await budgetRemainingPolicy({ candidates: [{ model }], config: {}, routerId: 'r1' } as never);
      expect(out.routing[0]).toMatchObject({ point: 0, detail: { quota_source: 'provider' } });
    }
  });

  it('no reading, an endpoint down past the max age, or reading off: the limit does not apply', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockImplementation(async () => new Response('down', { status: 500 }));
    await pollProviderQuota();
    expect(await isAllowed(model, router)).toBe(true);
    expect(await snapshot()).toMatchObject({ value: 5, current: 0, source: 'estimated', window: 'monthly (balance unknown)' });
    expect(await getConnectionQuotaWindows('c1')).toEqual([]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('sk-secret');

    recordProviderRead('c1', [{ window: 'balance', unit: 'usd', remaining: 1 }]);
    expect(await isAllowed(model, router)).toBe(false);
    vi.advanceTimersByTime(181_000);
    expect(await isAllowed(model, router)).toBe(true);
    expect(await snapshot()).toMatchObject({ stale: true, window: 'monthly (balance unknown)' });
  });

  it('a declared balance in USD counts, also when the endpoint is down; percent does not', async () => {
    connections = [connection(declared('units', 17))];
    expect(await isAllowed(model, router)).toBe(false);
    expect(await snapshot()).toMatchObject({ quotaSource: 'declared', value: 15, remaining: -2 });
    connections = [connection(declared('percent', 99))];
    expect(await isAllowed(model, router)).toBe(true);
  });

  it('a read with no window is still a successful read', async () => {
    connections = [{ ...connection(), providerId: 'custom', endpoint: 'https://openrouter.ai/api/v1' }];
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: { limit: null } })));
    await pollProviderQuota();
    expect(providerReadStatus(connections[0] as ProviderConnection)).toMatchObject({ state: 'ok', errorCategory: null });
    expect(getProviderRead('c1')!.windows.size).toBe(0);
    expect(await getConnectionQuotaWindows('c1')).toEqual([]);
  });

  it('OpenAI with an API key has no reader: unsupported, and declared or measured answer', async () => {
    const openai = { ...connection({ provider: { enabled: true }, ...declared('units', 1) }), providerId: 'openai' } as ProviderConnection;
    connections = [openai];
    await pollProviderQuota();
    expect(providerReadStatus(openai).state).toBe('unsupported');
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await getConnectionQuotaWindows('c1'))[0]).toMatchObject({ origin: 'declared', remaining: 19 });
    connections = [{ ...openai, quota: { provider: { enabled: true } } }];
    instances = [{ ...model, limits: [{ metric: 'calls', windowType: 'period', period: 'monthly', value: 9, providerWindow: 'monthly' }] }];
    expect((await getConnectionQuotaWindows('c1'))[0]).toMatchObject({ origin: 'measured' });
  });

  it('a balance limit needs the cost metric', () => {
    const limit = { windowType: 'period', period: 'monthly', value: 5, providerWindow: 'balance' };
    expect(validateLimits([{ ...limit, metric: 'cost' }])).toBeNull();
    expect(validateLimits([{ ...limit, metric: 'calls' }])).toMatch(/balance.*cost/);
  });
});
