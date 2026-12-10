import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@routerly/shared';
import { CONFIG_PATHS } from '../../lib/paths.js';
import { clearProviderQuota, getProviderQuota, getProviderRead, quotaSamples, recordProviderQuota, recordProviderRead } from '../budget/provider-quota.js';
import { defaultQuotaSources, resolveQuotaWindow } from '../budget/quota-source.js';
import { clearThrottle, getThrottle, putThrottle, type ThrottleState } from '../budget/quota-throttle-state.js';
import { filterAvailable } from './filter.js';
import { forgetConnectionLimits, saveProviderLimits, startLimitsFile, stopLimitsFile } from './limits-file.js';
import { InMemoryResilienceStore } from './store.js';

const FILE = CONFIG_PATHS.providerLimits;
const HOUR = 3_600_000;
const conn = { level: 'connection' as const, id: 'acct-1' };

/** A 429 of the 7-day window, as withQuotaPause turns it: pause until the provider's reset. */
const providerFault = (resetAt: number) => ({ category: 'rate-limit' as const, resetAt, reason: 'provider-limit' as const, window: 'unified-7d', origin: 'provider' as const });
const readingHeaders = (resetAt: number) => ({
  'anthropic-ratelimit-unified-7d-utilization': '1.0',
  'anthropic-ratelimit-unified-7d-reset': String(Math.floor(resetAt / 1000)),
  authorization: 'Bearer sk-ant-secret-value',
  'x-api-key': 'sk-ant-api-secret-value',
});

/** Stop, forget everything in memory, start again on a new store: what a service restart does. */
async function restart(): Promise<InMemoryResilienceStore> {
  await stopLimitsFile();
  clearProviderQuota();
  const store = new InMemoryResilienceStore();
  startLimitsFile(store);
  return store;
}

beforeEach(() => {
  mkdirSync(CONFIG_PATHS.data, { recursive: true });
  rmSync(FILE, { force: true });
  clearProviderQuota();
});

afterEach(async () => {
  await stopLimitsFile();
  vi.restoreAllMocks();
});

describe('provider limits file (ROUT-1092)', () => {
  it('AC1: a declared pause and the readings survive a restart, readAt unchanged', async () => {
    const store = new InMemoryResilienceStore();
    startLimitsFile(store);
    const resetAt = Date.now() + HOUR;
    recordProviderQuota('acct-1', readingHeaders(resetAt), undefined, 1_000_000);
    store.record(conn, providerFault(resetAt));

    const after = await restart();
    expect(after.isAvailable(conn)).toBe(false);
    const entry = after.snapshot().entries.find(e => e.key.id === 'acct-1')!;
    expect(entry).toMatchObject({ cooldownUntil: resetAt, origin: 'provider', window: 'unified-7d', reason: 'provider-limit', lastFault: 'rate-limit' });
    const reading = getProviderQuota('acct-1').get('unified-7d')!;
    expect(reading.readAt).toBe(1_000_000);
    expect(reading.used).toBe(100);
    expect(reading.resetsAt.getTime()).toBe(Math.floor(resetAt / 1000) * 1000);
  });

  it('keeps retry-after pauses and model pauses; doubling pauses and breakers stay in memory', async () => {
    const store = new InMemoryResilienceStore();
    startLimitsFile(store);
    const model = { level: 'model' as const, id: 'opus' };
    store.record({ level: 'connection', id: 'retry' }, { category: 'rate-limit', retryAfterMs: HOUR });
    store.record(model, { ...providerFault(Date.now() + HOUR), window: 'unified-7d_opus' });
    store.record({ level: 'connection', id: 'backoff' }, { category: 'rate-limit' });
    for (let i = 0; i < 5; i++) store.record({ level: 'connection', id: 'down' }, { category: 'server' });

    const after = await restart();
    const ids = after.snapshot().entries.map(e => `${e.key.level}:${e.key.id}:${e.origin}`).sort();
    expect(ids).toEqual(['connection:retry:retry-after', 'model:opus:provider']);
  });

  it('AC2: a pause whose end passed while the service was down is dropped', async () => {
    writeFileSync(FILE, JSON.stringify({
      version: 1, readings: {},
      pauses: [
        { level: 'connection', id: 'acct-1', until: Date.now() - 1000, origin: 'provider', window: 'unified-5h', fault: 'rate-limit' },
        { level: 'connection', id: 'acct-2', until: Date.now() + HOUR, origin: 'retry-after', fault: 'quota' },
        { level: 'model', id: 'far', until: Date.now() + 400 * 86_400_000, origin: 'provider', fault: 'rate-limit' },
      ],
    }));
    const store = new InMemoryResilienceStore();
    startLimitsFile(store);
    expect(store.isAvailable(conn)).toBe(true);
    expect(store.snapshot().entries.map(e => e.key.id)).toEqual(['acct-2', 'far']);
    // A far end (edited file) is bounded like a provider reset: at most 8 days.
    expect(store.snapshot().entries[1]!.cooldownUntil!).toBeLessThanOrEqual(Date.now() + 8 * 86_400_000);
    await saveProviderLimits();
    expect(readFileSync(FILE, 'utf-8')).not.toContain('acct-1');
  });

  it('AC3: after a reset the pause does not come back; the reading stays and the account is called', async () => {
    const store = new InMemoryResilienceStore();
    startLimitsFile(store);
    const resetAt = Date.now() + HOUR;
    recordProviderQuota('acct-1', readingHeaders(resetAt), undefined, 1_000_000);
    store.record(conn, providerFault(resetAt));
    store.reset(conn);
    await saveProviderLimits();

    const after = await restart();
    expect(after.snapshot().entries).toEqual([]);
    expect(getProviderQuota('acct-1').get('unified-7d')?.readAt).toBe(1_000_000);
    const candidate = { model: { id: 'm1', provider: 'anthropic', connectionId: 'acct-1' } as unknown as ModelConfig, weight: 1 };
    expect(filterAvailable([candidate], after).available).toHaveLength(1);
  });

  it('AC4: a damaged file is an empty start with a warning that does not quote the content', async () => {
    writeFileSync(FILE, '{"version":1, "pauses": [ secret-looking-content');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new InMemoryResilienceStore();
    expect(() => startLimitsFile(store)).not.toThrow();
    expect(store.snapshot().entries).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).not.toContain('secret-looking-content');
  });

  it('skips malformed entries and keeps the valid ones', () => {
    writeFileSync(FILE, JSON.stringify({
      version: 1,
      readings: { 'acct-1': { 'unified-5h': { unit: 'percent', limit: 100, used: 'x', resetsAt: 1, readAt: 1 }, 'unified-7d': { unit: 'percent', limit: 100, used: 40, resetsAt: Date.now() + HOUR, readAt: 5 } } },
      pauses: [{ level: 'nope', id: 'a', until: Date.now() + HOUR, origin: 'provider', fault: 'rate-limit' }, null],
    }));
    const store = new InMemoryResilienceStore();
    startLimitsFile(store);
    expect([...getProviderQuota('acct-1').keys()]).toEqual(['unified-7d']);
    expect(store.snapshot().entries).toEqual([]);
  });

  it('a missing file is a normal start, without a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    startLimitsFile(new InMemoryResilienceStore());
    expect(warn).not.toHaveBeenCalled();
  });

  it('AC4: the file holds only numbers, window keys and times (no header, no credential), mode 0600', async () => {
    const store = new InMemoryResilienceStore();
    startLimitsFile(store);
    recordProviderQuota('acct-1', readingHeaders(Date.now() + HOUR));
    store.record(conn, providerFault(Date.now() + HOUR));
    await saveProviderLimits();
    const text = readFileSync(FILE, 'utf-8');
    expect(text).not.toMatch(/secret|authorization|x-api-key|sk-ant/i);
    expect(Object.keys(JSON.parse(text))).toEqual(['version', 'readings', 'pauses']);
    expect(statSync(FILE).mode & 0o777).toBe(0o600);
  });

  it('a deleted connection loses its readings and pauses, also on disk', async () => {
    const store = new InMemoryResilienceStore();
    startLimitsFile(store);
    recordProviderQuota('acct-1', readingHeaders(Date.now() + HOUR));
    store.record(conn, providerFault(Date.now() + HOUR));
    store.record({ level: 'model', id: 'm1' }, { ...providerFault(Date.now() + HOUR), window: 'unified-7d_opus' });
    await forgetConnectionLimits(store, 'acct-1', ['m1']);
    expect(store.snapshot().entries).toEqual([]);
    expect(getProviderQuota('acct-1').size).toBe(0);
    expect(readFileSync(FILE, 'utf-8')).not.toContain('acct-1');
  });
});

describe('provider reads in the limits file (ROUT-1362)', () => {
  const quota = { provider: { enabled: true, maxAgeSec: 600 } };
  const week = (used: number, resetsAt: number) => ({ window: 'unified-7d', unit: 'percent' as const, limit: 100, used, resetsAt: new Date(resetsAt).toISOString() });
  const resolve = () => resolveQuotaWindow(defaultQuotaSources(), { connectionId: 'acct-1', quota }, 'unified-7d', new Date());

  it('a read and its series survive a restart with the original times; an expired one does not answer', async () => {
    startLimitsFile(new InMemoryResilienceStore());
    const now = Date.now();
    const resetAt = now + HOUR;
    recordProviderRead('acct-1', [week(40, resetAt)], 168, now - 400_000);
    recordProviderRead('acct-1', [week(41, resetAt), { window: 'requests', unit: 'requests', limit: 10, used: 1 }], 168, now - 60_000);

    await restart();
    expect(getProviderRead('acct-1')!.readAt).toBe(now - 60_000);
    expect(quotaSamples('acct-1', 'unified-7d')).toEqual([{ at: now - 400_000, used: 40, resetsAt: resetAt }, { at: now - 60_000, used: 41, resetsAt: resetAt }]);
    expect(quotaSamples('acct-1', 'requests')).toEqual([{ at: now - 60_000, used: 1 }]);
    expect(resolve()).toMatchObject({ origin: 'provider', used: 41, readAt: new Date(now - 60_000).toISOString() });

    clearProviderQuota();
    recordProviderRead('acct-1', [week(42, resetAt)], 168, now - 700_000);
    await restart();
    expect(getProviderRead('acct-1')).toBeDefined();
    expect(resolve()).toBeNull();
  });

  it('a derived balance ceiling survives a restart, at 0 too (ROUT-1366)', async () => {
    startLimitsFile(new InMemoryResilienceStore());
    recordProviderRead('acct-1', [{ window: 'balance', unit: 'usd', remaining: 20 }]);
    recordProviderRead('acct-1', [{ window: 'balance', unit: 'usd', remaining: 4 }]);
    recordProviderRead('acct-2', [{ window: 'balance', unit: 'usd', remaining: 0 }]);
    await restart();
    expect(getProviderRead('acct-1')!.windows.get('balance')).toEqual({ unit: 'usd', limit: 20, used: 16, derived: true });
    expect(getProviderRead('acct-2')!.windows.get('balance')).toEqual({ unit: 'usd', limit: 0, used: 0, derived: true });
  });

  it('the file holds only numbers, window keys and times', async () => {
    startLimitsFile(new InMemoryResilienceStore());
    recordProviderRead('acct-1', [{ ...week(40, Date.now() + HOUR), token: 'sk-ant-oat-SECRET' } as never]);
    await saveProviderLimits();
    const text = readFileSync(FILE, 'utf-8');
    expect(text).not.toMatch(/secret|sk-ant|token/i);
    expect(Object.keys(JSON.parse(text))).toEqual(['version', 'readings', 'pauses', 'provider']);
  });

  it('a damaged provider section, or damaged rows of it, are left out and the rest is loaded', () => {
    const now = Date.now();
    const row = { unit: 'percent', limit: 100, used: 40 };
    writeFileSync(FILE, JSON.stringify({
      version: 1, pauses: [], readings: { 'acct-1': { 'unified-5h': { ...row, resetsAt: now + HOUR, readAt: 5 } } },
      provider: {
        'acct-1': { readAt: now, windows: { 'unified-7d': row, bad: { ...row, used: 'x' }, worse: null }, history: { 'unified-7d': [[now, 40, null], ['x', 1, null], null], gone: 'no' } },
        'acct-2': { readAt: 'yesterday', windows: { 'unified-7d': row } },
        'acct-3': null,
      },
    }));
    startLimitsFile(new InMemoryResilienceStore());
    expect([...getProviderRead('acct-1')!.windows.keys()]).toEqual(['unified-7d']);
    expect(quotaSamples('acct-1', 'unified-7d')).toEqual([{ at: now, used: 40 }]);
    expect(getProviderRead('acct-2')).toBeUndefined();
    expect(getProviderRead('acct-3')).toBeUndefined();
    expect(getProviderQuota('acct-1').size).toBe(1);
  });

  it('a deleted connection loses its read, also on disk', async () => {
    const store = new InMemoryResilienceStore();
    startLimitsFile(store);
    recordProviderRead('acct-1', [week(40, Date.now() + HOUR)]);
    await forgetConnectionLimits(store, 'acct-1', []);
    expect(getProviderRead('acct-1')).toBeUndefined();
    expect(readFileSync(FILE, 'utf-8')).not.toContain('acct-1');
  });
});

describe('quota-throttle state in the limits file (ROUT-1373)', () => {
  const DAY = 86_400_000;
  const state = (over: Partial<ThrottleState> = {}): ThrottleState => ({ grant: 0.4, changedAt: Date.now() - 1000, resetsAt: Date.now() + HOUR, seenAt: Date.now() - 1000, ...over });

  beforeEach(clearThrottle);

  it('a reduction survives a restart', async () => {
    startLimitsFile(new InMemoryResilienceStore());
    const kept = state();
    putThrottle('acct-1', 'unified-7d|abc', kept);
    await restart();
    expect(getThrottle('acct-1', 'unified-7d|abc')).toEqual(kept);
    expect(Object.keys(JSON.parse(readFileSync(FILE, 'utf-8')))).toEqual(['version', 'readings', 'pauses', 'throttle']);
  });

  it('damaged rows, passed periods and unused entries are left out; a future change time is brought back to now', () => {
    const now = Date.now();
    writeFileSync(FILE, JSON.stringify({
      version: 1, readings: {}, pauses: [],
      throttle: {
        'acct-1': {
          ok: state(), bad: { grant: 'x' }, over: state({ grant: 2 }), past: state({ resetsAt: now - 1 }), idle: state({ seenAt: now - 3 * DAY }), worse: null,
          future: state({ changedAt: now + 400 * DAY }),
        },
        'acct-2': null,
      },
    }));
    startLimitsFile(new InMemoryResilienceStore());
    expect(getThrottle('acct-1', 'ok')).toBeDefined();
    for (const key of ['bad', 'over', 'past', 'idle', 'worse']) expect(getThrottle('acct-1', key)).toBeUndefined();
    expect(getThrottle('acct-1', 'future')!.changedAt).toBeLessThanOrEqual(Date.now());
  });

  it('a deleted connection loses its state, also on disk', async () => {
    const store = new InMemoryResilienceStore();
    startLimitsFile(store);
    putThrottle('acct-1', 'unified-7d|abc', state());
    await saveProviderLimits();
    await forgetConnectionLimits(store, 'acct-1', []);
    expect(getThrottle('acct-1', 'unified-7d|abc')).toBeUndefined();
    expect(readFileSync(FILE, 'utf-8')).not.toContain('acct-1');
  });
});
