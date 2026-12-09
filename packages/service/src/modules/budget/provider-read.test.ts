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
import { getConnectionQuotaWindows, getLimitUsageSnapshot } from './budget.js';
import { clearProviderQuota, forgetProviderRead, getProviderRead, quotaSamples, recordProviderQuota, recordProviderRead } from './provider-quota.js';
import { defaultQuotaSources, resolveQuotaWindow } from './quota-source.js';

const NOW = Date.parse('2026-12-09T10:00:00Z');
const HOUR = 3_600_000;
const MIN = 60_000;
const RESET = NOW + 3 * HOUR;
const week = (used: number, resetsAt?: number) => ({ window: 'unified-7d', unit: 'percent' as const, limit: 100, used, ...(resetsAt !== undefined ? { resetsAt: new Date(resetsAt).toISOString() } : {}) });
const headers = (pct: number) => ({
  'anthropic-ratelimit-unified-7d-utilization': String(pct / 100),
  'anthropic-ratelimit-unified-7d-reset': String(RESET / 1000),
});
const connection = (quota?: ProviderConnection['quota']) => ({ id: 'c1', providerId: 'anthropic-oauth', label: 'Claude', credentials: {}, enabled: true, ...(quota ? { quota } : {}) });
const on = { provider: { enabled: true } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  connections = [connection(on)];
  instances = [];
  routers = [];
});
afterEach(() => {
  clearProviderQuota();
  vi.useRealTimers();
});

describe('provider read store (ROUT-1362)', () => {
  it('a read replaces every window of the previous one', () => {
    recordProviderRead('c1', [week(10, RESET), { window: 'unified-5h', unit: 'percent', limit: 100, used: 5 }]);
    recordProviderRead('c1', [week(11, RESET)]);
    expect([...getProviderRead('c1')!.windows.keys()]).toEqual(['unified-7d']);
    expect(getProviderRead('c1')!.readAt).toBe(NOW);
  });

  it('reads in the same 5 minutes update one sample, the next slot adds one', () => {
    for (const [offset, used] of [[0, 10], [1, 11], [4, 12], [5, 13], [6, 14]] as const) {
      vi.setSystemTime(NOW + offset * MIN);
      recordProviderRead('c1', [week(used, RESET)]);
    }
    expect(quotaSamples('c1', 'unified-7d')).toEqual([
      { at: NOW + 4 * MIN, used: 12, resetsAt: RESET },
      { at: NOW + 6 * MIN, used: 14, resetsAt: RESET },
    ]);
  });

  it('a new period within the same 5 minutes does not overwrite the last sample of the old one', () => {
    recordProviderRead('c1', [week(98, RESET)]);
    vi.setSystemTime(NOW + MIN);
    recordProviderRead('c1', [week(1, RESET + 7 * 24 * HOUR)]);
    expect(quotaSamples('c1', 'unified-7d').map(s => s.used)).toEqual([98, 1]);
  });

  it('samples older than historyHours are dropped, and at most 2100 are kept per window', () => {
    recordProviderRead('c1', [week(1)], 1);
    vi.setSystemTime(NOW + 2 * HOUR);
    recordProviderRead('c1', [week(2)], 1);
    expect(quotaSamples('c1', 'unified-7d').map(s => s.used)).toEqual([2]);
    for (let i = 1; i <= 2200; i++) {
      vi.setSystemTime(NOW + 2 * HOUR + i * 5 * MIN);
      recordProviderRead('c1', [week(i)], 744);
    }
    const samples = quotaSamples('c1', 'unified-7d');
    expect(samples).toHaveLength(2100);
    expect(samples.at(-1)!.used).toBe(2200);
  });

  it('forgetting drops the read and its samples', () => {
    recordProviderRead('c1', [week(10)]);
    forgetProviderRead('c1');
    expect(getProviderRead('c1')).toBeUndefined();
    expect(quotaSamples('c1', 'unified-7d')).toEqual([]);
  });
});

describe('provider source in front of the chain (ROUT-1362)', () => {
  const resolve = (quota?: ProviderConnection['quota']) =>
    resolveQuotaWindow(defaultQuotaSources(), { connectionId: 'c1', ...(quota ? { quota } : {}) }, 'unified-7d', new Date());

  it('answers before the headers, valid for the max age and never past the reset', () => {
    recordProviderQuota('c1', headers(80));
    recordProviderRead('c1', [week(90, RESET)]);
    expect(resolve(on)).toMatchObject({ origin: 'provider', used: 90, remaining: 10, stale: false, kind: 'weekly', validUntil: new Date(NOW + 180_000).toISOString() });
    expect(resolve({ provider: { enabled: true, intervalSec: 100 } })!.validUntil).toBe(new Date(NOW + 300_000).toISOString());
    expect(resolve({ provider: { enabled: true, maxAgeSec: 86_400 } })!.validUntil).toBe(new Date(RESET).toISOString());
  });

  it('an expired read falls back to the headers, marked stale', () => {
    recordProviderQuota('c1', headers(80));
    recordProviderRead('c1', [week(90, RESET)]);
    vi.setSystemTime(NOW + 181_000);
    expect(resolve(on)).toMatchObject({ origin: 'header', used: 80, stale: true });
  });

  it('off (absent or not enabled), stored data included: identical to a connection without it', () => {
    const declared = [{ window: 'unified-5h', unit: 'percent' as const, used: 20, declaredAt: new Date(NOW).toISOString() }];
    recordProviderQuota('c1', headers(80));
    const sources = () => defaultQuotaSources([{ window: 'requests', kind: 'rolling', unit: 'requests', limit: 10, used: 1, remaining: 9, readAt: new Date(NOW).toISOString(), origin: 'measured' }]);
    const all = (quota: ProviderConnection['quota']) => ['unified-5h', 'unified-7d', 'requests'].map(w => resolveQuotaWindow(sources(), { connectionId: 'c1', quota: quota! }, w, new Date()));
    const before = all({ declared });
    recordProviderRead('c1', [week(90, RESET), { window: 'unified-5h', unit: 'percent', limit: 100, used: 55 }]);
    expect(all({ declared })).toEqual(before);
    expect(all({ declared, provider: { enabled: false } })).toEqual(before);
    expect(all({ declared, provider: {} })).toEqual(before);
    expect(before.map(w => w!.origin)).toEqual(['declared', 'header', 'measured']);
  });

  it('reaches the connection windows, the limit snapshots and the budget-remaining trace', async () => {
    const model = { id: 'opus', connectionId: 'c1', limits: [{ metric: 'calls', windowType: 'period', period: 'weekly', value: 100, providerWindow: 'unified-7d' }] };
    const router = { id: 'r1', models: [{ modelId: 'opus' }] };
    instances = [model];
    routers = [router];
    recordProviderRead('c1', [week(90, RESET)]);

    expect((await getConnectionQuotaWindows('c1')).find(w => w.window === 'unified-7d')).toMatchObject({ origin: 'provider', used: 90 });
    const [snap] = await getLimitUsageSnapshot(model as unknown as ModelConfig, router as unknown as RouterConfig);
    expect(snap).toMatchObject({ current: 90, remaining: 10, source: 'provider', quotaSource: 'provider', resetsAt: new Date(RESET).toISOString() });
    const out = await budgetRemainingPolicy({ candidates: [{ model }], config: {}, routerId: 'r1' } as never);
    expect(out.routing[0]!.detail).toEqual({ quota_source: 'provider' });
  });
});
