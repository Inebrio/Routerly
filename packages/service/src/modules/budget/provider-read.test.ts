import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig, ProviderConnection, ProviderReadError, RouterConfig } from '@routerly/shared';

let connections: unknown[] = [];
let instances: unknown[] = [];
let routers: unknown[] = [];
vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(async (name: string) => (name === 'connections' ? connections : name === 'instances' ? instances : name === 'routers' ? routers : [])),
}));
vi.mock('../usage/usageStore.js', () => ({ readUsageRecords: vi.fn(async () => []) }));
vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }));

import { budgetRemainingPolicy } from '../routing/policies/budget-remaining.js';
import { readConfig } from '../config/loader.js';
import { getConnectionQuotaWindows, getLimitUsageSnapshot, isAllowed } from './budget.js';
import { budgetModule } from './index.js';
import {
  pollProviderQuota, providerReadStatus, QuotaReadError, readProviderQuota, registerQuotaReader,
  refreshProviderQuota, startProviderPoller, stopProviderPoller, type QuotaReader,
} from './provider-read.js';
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

  it('provider and headers both valid: the most recent reading wins, a tie goes to the provider (ROUT-1377)', () => {
    recordProviderRead('c1', [week(89, RESET)]);
    vi.setSystemTime(NOW + MIN);
    recordProviderQuota('c1', headers(95));
    expect(resolve(on)).toMatchObject({ origin: 'header', used: 95, stale: false });
    vi.setSystemTime(NOW + 2 * MIN);
    recordProviderRead('c1', [week(10, RESET)]);
    expect(resolve(on)).toMatchObject({ origin: 'provider', used: 10, stale: false });
    recordProviderQuota('c1', headers(95));
    expect(resolve(on)).toMatchObject({ origin: 'provider', used: 10, stale: false });
  });

  it('an expired header reading behind a valid provider read does not make it stale (ROUT-1377)', () => {
    recordProviderQuota('c1', headers(80));
    vi.setSystemTime(NOW + 2 * MIN);
    recordProviderRead('c1', [week(90, RESET)]);
    expect(resolve({ ...on, headerMaxAgeSec: 60 })).toMatchObject({ origin: 'provider', used: 90, stale: false });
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

  it('a limit on a family window stops at the provider max percent (ROUT-1349)', async () => {
    const model = { id: 'opus', connectionId: 'c1', limits: [{ metric: 'calls', windowType: 'period', period: 'weekly', value: 100, providerWindow: 'unified-7d_opus', providerMaxPercent: 90 }] };
    const router = { id: 'r1', models: [{ modelId: 'opus' }] } as unknown as RouterConfig;
    instances = [model];
    const opus = (used: number) => recordProviderRead('c1', [{ ...week(used, RESET), window: 'unified-7d_opus' }]);
    opus(89);
    expect(await isAllowed(model as unknown as ModelConfig, router)).toBe(true);
    opus(91);
    expect(await isAllowed(model as unknown as ModelConfig, router)).toBe(false);
  });
});

const TOKEN = 'sk-ant-oat-SECRET-TOKEN';
const conn = (quota: ProviderConnection['quota'] = on, over: Partial<ProviderConnection> = {}) =>
  ({ ...connection(quota), credentials: { apiKey: TOKEN }, ...over }) as ProviderConnection;

describe('provider readers and poller (ROUT-1362)', () => {
  let unregister: (() => void) | undefined;
  const read = vi.fn<QuotaReader['read']>();
  const use = (reader: Partial<QuotaReader> = {}) => { unregister = registerQuotaReader({ supports: c => c.providerId === 'anthropic-oauth', read, ...reader }); };
  const status = (c: ProviderConnection) => providerReadStatus(c, new Date());
  /** Seconds from now to the next allowed read. */
  const wait = (c: ProviderConnection) => (Date.parse(status(c).nextReadAt!) - Date.now()) / 1000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
    read.mockReset().mockImplementation(async () => [week(90, RESET)]);
    connections = [conn()];
  });
  afterEach(() => {
    stopProviderPoller();
    unregister?.();
    unregister = undefined;
    vi.restoreAllMocks();
  });

  it('the budget module starts the poller and stops it', async () => {
    use();
    budgetModule.start!({} as never);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(1);
    await budgetModule.stop!();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('two routers on one connection = one read per interval, whatever the calls', async () => {
    use();
    const model = { id: 'opus', connectionId: 'c1', limits: [{ metric: 'calls', windowType: 'period', period: 'weekly', value: 100, providerWindow: 'unified-7d' }] };
    instances = [model];
    startProviderPoller();
    for (let i = 0; i < 60; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      for (const id of ['r1', 'r2']) await isAllowed(model as unknown as ModelConfig, { id, models: [{ modelId: 'opus' }] } as unknown as RouterConfig);
    }
    // 600 s at one read every 60 s, the first after 5 s
    expect(read).toHaveBeenCalledTimes(10);
  });

  it('concurrent reads of one connection are one read', async () => {
    use();
    await Promise.all([readProviderQuota(conn()), readProviderQuota(conn()), pollProviderQuota()]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a failure backs off from 1x the interval up to 15 minutes, a success goes back to the interval', async () => {
    use();
    read.mockRejectedValue(new QuotaReadError('rate_limited'));
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      await readProviderQuota(conn());
      waits.push(wait(conn()));
      vi.advanceTimersByTime(wait(conn()) * 1000 - 1);
      await readProviderQuota(conn());
      expect(read).toHaveBeenCalledTimes(i + 1);
      vi.advanceTimersByTime(1);
    }
    expect(waits).toEqual([60, 120, 240, 480, 900, 900]);
    read.mockResolvedValue([week(50, RESET)]);
    await readProviderQuota(conn());
    expect(wait(conn())).toBe(60);
    expect(status(conn())).toMatchObject({ state: 'ok', errorCategory: null, lastReadAt: new Date().toISOString() });
  });

  it.each<[string, () => Promise<unknown>, ProviderReadError]>([
    ['throws a category', async () => { throw new QuotaReadError('auth'); }, 'auth'],
    ['fails to fetch', async () => { throw new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }); }, 'network'],
    ['throws anything else', async () => { throw new Error('boom'); }, 'invalid_response'],
    ['answers a negative balance', async () => [{ window: 'balance', unit: 'usd', remaining: -1 }], 'invalid_response'],
    ['answers a non list', async () => ({ windows: [] }), 'invalid_response'],
    ['answers a null window', async () => [null], 'invalid_response'],
    ['answers a bad key', async () => [{ ...week(1), window: 'Bad Key' }], 'invalid_response'],
    ['answers a repeated window', async () => [week(1), week(2)], 'invalid_response'],
    ['answers an unknown unit', async () => [{ ...week(1), unit: 'euros' }], 'invalid_response'],
    ['answers a limit of zero', async () => [{ ...week(1), limit: 0 }], 'invalid_response'],
    ['answers a negative use', async () => [week(-1)], 'invalid_response'],
    ['answers an unreadable reset', async () => [{ ...week(1), resetsAt: 'soon' }], 'invalid_response'],
    ['answers 21 windows', async () => Array.from({ length: 21 }, (_, i) => ({ ...week(1), window: `w${i}` })), 'invalid_response'],
  ])('a reader that %s: unavailable, the chain answers with the headers, no call fails', async (_name, impl, category) => {
    use();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    read.mockImplementation(impl as QuotaReader['read']);
    recordProviderQuota('c1', headers(80));
    await pollProviderQuota();
    expect(status(conn())).toMatchObject({ state: 'unavailable', errorCategory: category, lastReadAt: null });
    expect(getProviderRead('c1')).toBeUndefined();
    expect(await getConnectionQuotaWindows('c1')).toEqual([expect.objectContaining({ origin: 'header', used: 80 })]);
  });

  it('a failure keeps the last value while it is valid, then it is stale', async () => {
    use();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await readProviderQuota(conn());
    read.mockRejectedValue(new QuotaReadError('network'));
    vi.advanceTimersByTime(60_000);
    await readProviderQuota(conn());
    expect(status(conn())).toMatchObject({ state: 'ok', errorCategory: 'network', lastReadAt: new Date(NOW).toISOString() });
    vi.advanceTimersByTime(121_000);
    expect(status(conn())).toMatchObject({ state: 'stale', errorCategory: 'network' });
  });

  it('a reader that never answers is a timeout after 10 s, even if it ignores the signal', async () => {
    use();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    read.mockImplementation(() => new Promise(() => {}));
    const done = readProviderQuota(conn());
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(status(conn())).toMatchObject({ state: 'unavailable', errorCategory: 'timeout' });
    expect(read.mock.calls[0]![1].aborted).toBe(true);
  });

  it('disabled and unsupported connections are not read', async () => {
    use();
    connections = [conn({}), conn(on, { id: 'c2', providerId: 'openai' }), conn(on, { id: 'c3', enabled: false })];
    await pollProviderQuota();
    expect(read).not.toHaveBeenCalled();
    expect(status(conn({}))).toEqual({ state: 'disabled', lastReadAt: null, nextReadAt: null, errorCategory: null, supported: true });
    expect(status(conn(on, { enabled: false })).state).toBe('disabled');
    expect(status(conn(on, { providerId: 'openai' })).state).toBe('unsupported');
  });

  it.each([
    ['deleted', [] as unknown[]],
    ['turned off', [connection({ provider: { enabled: false } })]],
    ['disabled', [conn(on, { enabled: false })]],
  ])('a connection %s is forgotten: read and series', async (_name, now) => {
    use();
    await pollProviderQuota();
    expect(getProviderRead('c1')).toBeDefined();
    connections = now;
    await pollProviderQuota();
    expect(getProviderRead('c1')).toBeUndefined();
    expect(quotaSamples('c1', 'unified-7d')).toEqual([]);
  });

  it('an unreadable configuration skips the round and forgets nothing', async () => {
    use();
    await pollProviderQuota();
    vi.mocked(readConfig).mockRejectedValueOnce(new Error('damaged'));
    await pollProviderQuota();
    expect(getProviderRead('c1')).toBeDefined();
  });

  it('a read that ends after the connection was forgotten is discarded, and the next one starts afresh', async () => {
    use();
    let answer!: (v: ReturnType<typeof week>[]) => void;
    read.mockImplementationOnce(() => new Promise(r => { answer = r; }));
    const old = readProviderQuota(conn());
    forgetProviderRead('c1');
    await readProviderQuota(conn());
    answer([week(99, RESET)]);
    await old;
    expect(getProviderRead('c1')!.windows.get('unified-7d')!.used).toBe(90);
  });

  it('stop aborts the read in flight and records nothing', async () => {
    use();
    read.mockImplementation(() => new Promise(() => {}));
    const done = readProviderQuota(conn());
    stopProviderPoller();
    await done;
    expect(read.mock.calls[0]![1].aborted).toBe(true);
    expect(getProviderRead('c1')).toBeUndefined();
  });

  it('a read in memory from before a restart holds the minimum interval', async () => {
    use();
    recordProviderRead('c1', [week(10, RESET)]);
    vi.advanceTimersByTime(59_000);
    await readProviderQuota(conn());
    expect(read).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    await readProviderQuota(conn());
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a refresh reads before the interval, but not within 30 seconds of the last attempt (ROUT-1369)', async () => {
    use();
    const c = conn({ provider: { enabled: true, intervalSec: 3600 } });
    expect(await refreshProviderQuota(c)).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(await refreshProviderQuota(c)).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(20_000);
    expect(await refreshProviderQuota(c)).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('concurrent refreshes and a poll share one read', async () => {
    use();
    const out = await Promise.all([readProviderQuota(conn()), refreshProviderQuota(conn()), refreshProviderQuota(conn())]);
    expect(out.slice(1)).toEqual([true, true]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a refresh skips the backoff of an error, not the one of rate_limited', async () => {
    use();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    read.mockImplementation(async () => { throw new QuotaReadError('auth'); });
    const c = conn({ provider: { enabled: true, intervalSec: 600 } });
    await refreshProviderQuota(c);
    vi.advanceTimersByTime(30_000);
    expect(await refreshProviderQuota(c)).toBe(true);
    read.mockImplementation(async () => { throw new QuotaReadError('rate_limited'); });
    vi.advanceTimersByTime(30_000);
    await refreshProviderQuota(c);
    vi.advanceTimersByTime(30_000);
    expect(await refreshProviderQuota(c)).toBe(false);
    expect(read).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(wait(c) * 1000);
    expect(await refreshProviderQuota(c)).toBe(true);
  });

  it('after a restart the stored read counts as the last attempt; a new account does not wait', async () => {
    use();
    recordProviderRead('c1', [week(1, RESET)]);
    expect(await refreshProviderQuota(conn())).toBe(false);
    forgetProviderRead('c1');
    expect(await refreshProviderQuota(conn())).toBe(true);
  });

  it('a refresh of an off or unsupported connection reads nothing; supported says whether a reader exists', async () => {
    use();
    expect(await refreshProviderQuota(conn({ header: true }))).toBe(false);
    expect(status(conn({ header: true }))).toMatchObject({ state: 'disabled', supported: true });
    const other = { ...conn(), providerId: 'openai' };
    expect(await refreshProviderQuota(other)).toBe(false);
    expect(status(other)).toMatchObject({ state: 'unsupported', supported: false });
    expect(read).not.toHaveBeenCalled();
  });

  it('no secret in the log, the state or the store', async () => {
    use();
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    read.mockImplementation(async c => [{ ...week(10, RESET), token: c.credentials['apiKey'], origin: 'measured' } as never]);
    await readProviderQuota(conn());
    expect(JSON.stringify([...getProviderRead('c1')!.windows])).not.toContain(TOKEN);
    expect((await getConnectionQuotaWindows('c1'))[0]!.origin).toBe('provider');
    vi.advanceTimersByTime(60_000);
    read.mockImplementation(async () => { throw new Error(`401 for ${TOKEN}`); });
    await readProviderQuota(conn());
    expect(log.mock.calls).toEqual([['[quota] connection c1: invalid_response']]);
    expect(JSON.stringify(status(conn()))).not.toContain(TOKEN);
  });
});
