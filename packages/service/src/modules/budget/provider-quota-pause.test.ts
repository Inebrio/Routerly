import { describe, it, expect, beforeEach } from 'vitest';
import type { ResilienceFault } from '@routerly/shared';
import { clearProviderQuota, parseProviderQuotaHeaders, recordProviderQuota, withQuotaPause } from './provider-quota.js';

const NOW = Date.parse('2026-03-01T12:00:00Z');
const sec = (ms: number) => String(Math.floor(ms / 1000));
const A = 'anthropic-ratelimit-';
const base: ResilienceFault = { category: 'rate-limit' };
const ctx = { connectionId: 'c1', modelId: 'opus' };
const pause = (headers: Record<string, string>, f: ResilienceFault = base, c: Parameters<typeof withQuotaPause>[2] = ctx) => withQuotaPause(f, headers, c, NOW);

describe('parser: family windows with "_"', () => {
  it('reads unified-7d_opus as a window key', () => {
    const q = parseProviderQuotaHeaders({ [`${A}unified-7d_opus-utilization`]: '0.5', [`${A}unified-7d_opus-reset`]: sec(NOW + 1e6) }, NOW);
    expect(q.get('unified-7d_opus')).toMatchObject({ used: 50 });
  });
  it('stores the producing model only for family windows', () => {
    clearProviderQuota();
    recordProviderQuota('c1', { [`${A}unified-7d_opus-utilization`]: '1', [`${A}unified-7d_opus-reset`]: sec(NOW + 1e6), [`${A}unified-5h-utilization`]: '0.2', [`${A}unified-5h-reset`]: sec(NOW + 1e6) }, 'opus', NOW);
    // read back through a 429 on another model: family reading does not apply, no modelId stored on connection windows
    expect(pause({}, base, { connectionId: 'c1', modelId: 'opus' }).scope).toBe('model');
  });
});

describe('withQuotaPause', () => {
  beforeEach(() => clearProviderQuota());

  it('leaves non rate-limit faults and header-less 429s alone', () => {
    expect(pause({ [`${A}unified-status`]: 'rejected' }, { category: 'server' })).toEqual({ category: 'server' });
    expect(pause({})).toEqual(base);
  });

  it('A2: rejected overall status with reset -> connection pause until reset (origin provider)', () => {
    const reset = NOW + 600_000;
    const f = pause({ [`${A}unified-status`]: 'rejected', [`${A}unified-reset`]: sec(reset) });
    expect(f).toMatchObject({ category: 'rate-limit', resetAt: reset, reason: 'provider-limit', window: 'unified', origin: 'provider' });
    expect(f.scope).toBeUndefined();
  });

  it('overall rejection names the window from representative-claim when present', () => {
    const f = pause({ [`${A}unified-status`]: 'rejected', [`${A}unified-reset`]: sec(NOW + 1000_000), [`${A}unified-representative-claim`]: 'five_hour' });
    expect(f.window).toBe('five_hour');
  });

  it('a rejected window with its own reset; the farthest reset wins at the same level', () => {
    const f = pause({
      [`${A}unified-5h-status`]: 'rejected', [`${A}unified-5h-reset`]: sec(NOW + 100_000),
      [`${A}unified-7d-status`]: 'rejected', [`${A}unified-7d-reset`]: sec(NOW + 900_000),
      [`${A}unified-7d_opus-status`]: 'allowed',
    });
    expect(f).toMatchObject({ resetAt: NOW + 900_000, window: 'unified-7d', origin: 'provider' });
  });

  it('non rejected windows (allowed / warning) never pause', () => {
    expect(pause({ [`${A}unified-5h-status`]: 'allowed_warning', [`${A}unified-5h-reset`]: sec(NOW + 1e5), [`${A}unified-status`]: 'allowed' })).toEqual(base);
  });

  it('A4: a family window rejected pauses only the called model', () => {
    const f = pause({ [`${A}unified-7d_opus-status`]: 'rejected', [`${A}unified-7d_opus-reset`]: sec(NOW + 500_000) });
    expect(f).toMatchObject({ scope: 'model', resetAt: NOW + 500_000, window: 'unified-7d_opus', origin: 'provider' });
    expect(f.modelPause).toBeUndefined();
  });

  it('connection and family rejected together: two pauses, each its own reset', () => {
    const f = pause({
      [`${A}unified-5h-status`]: 'rejected', [`${A}unified-5h-reset`]: sec(NOW + 100_000),
      [`${A}unified-7d_opus-status`]: 'rejected', [`${A}unified-7d_opus-reset`]: sec(NOW + 700_000),
    });
    expect(f).toMatchObject({ resetAt: NOW + 100_000, window: 'unified-5h' });
    expect(f.scope).toBeUndefined();
    expect(f.modelPause).toMatchObject({ category: 'rate-limit', resetAt: NOW + 700_000, window: 'unified-7d_opus', origin: 'provider' });
  });

  it('keeps retry-after next to the provider reset (the store takes the longer)', () => {
    const f = pause({ [`${A}unified-status`]: 'rejected', [`${A}unified-reset`]: sec(NOW + 60_000) }, { category: 'rate-limit', retryAfterMs: 120_000 });
    expect(f.retryAfterMs).toBe(120_000);
    expect(f.resetAt).toBe(NOW + 60_000);
  });

  it('ignores a past reset, unreadable values and negatives; no exception', () => {
    for (const v of ['abc', '-5', '', sec(NOW - 5000), 'NaN', 'Invalid Date']) {
      expect(pause({ [`${A}unified-status`]: 'rejected', [`${A}unified-reset`]: v })).toEqual(base);
    }
    expect(pause({ [`${A}unified-status`]: 'rejected' })).toEqual(base); // no reset at all
  });

  it('caps a far reset at 8 days', () => {
    const f = pause({ [`${A}unified-status`]: 'rejected', [`${A}unified-reset`]: '100000000000000000000' });
    expect(f.resetAt).toBe(NOW + 8 * 86_400_000);
  });

  it('accepts decimal epoch seconds', () => {
    const f = pause({ [`${A}unified-status`]: 'rejected', [`${A}unified-reset`]: `${(NOW + 30_000) / 1000}` });
    expect(f.resetAt).toBe(NOW + 30_000);
  });

  it('(c) last reading at 100% with future reset pauses the connection', () => {
    recordProviderQuota('c1', { [`${A}unified-5h-utilization`]: '1', [`${A}unified-5h-reset`]: sec(NOW + 200_000) }, 'opus', NOW);
    expect(pause({})).toMatchObject({ resetAt: NOW + 200_000, window: 'unified-5h', origin: 'provider', reason: 'provider-limit' });
  });

  it('(c) ignores a reading under 100% or with a past reset', () => {
    recordProviderQuota('c1', { [`${A}unified-5h-utilization`]: '0.99', [`${A}unified-5h-reset`]: sec(NOW + 200_000), [`${A}unified-7d-utilization`]: '1', [`${A}unified-7d-reset`]: sec(NOW - 1000) }, 'opus', NOW);
    expect(pause({})).toEqual(base);
  });

  it('(c) family reading at 100% from opus: 429 on opus pauses opus, on sonnet falls back to backoff', () => {
    recordProviderQuota('c1', { [`${A}unified-7d_opus-utilization`]: '1', [`${A}unified-7d_opus-reset`]: sec(NOW + 300_000) }, 'opus', NOW);
    expect(pause({}, base, { connectionId: 'c1', modelId: 'opus' })).toMatchObject({ scope: 'model', resetAt: NOW + 300_000, window: 'unified-7d_opus' });
    expect(pause({}, base, { connectionId: 'c1', modelId: 'sonnet' })).toEqual(base);
  });

  it('A6: quota.header=false ignores unified headers and the saved reading', () => {
    recordProviderQuota('c1', { [`${A}unified-5h-utilization`]: '1', [`${A}unified-5h-reset`]: sec(NOW + 200_000) }, 'opus', NOW);
    const off = { ...ctx, quotaHeader: false as const };
    expect(pause({ [`${A}unified-status`]: 'rejected', [`${A}unified-reset`]: sec(NOW + 600_000) }, base, off)).toEqual(base);
    expect(pause({}, base, off)).toEqual(base);
    const ra = pause({ [`${A}unified-status`]: 'rejected', [`${A}unified-reset`]: sec(NOW + 600_000) }, { category: 'rate-limit', retryAfterMs: 5000 }, off);
    expect(ra).toEqual({ category: 'rate-limit', retryAfterMs: 5000 });
  });

  it('header names are case-insensitive', () => {
    const f = pause({ 'Anthropic-RateLimit-Unified-Status': 'rejected', 'Anthropic-RateLimit-Unified-Reset': sec(NOW + 9000) });
    expect(f.resetAt).toBe(NOW + 9000);
  });
});

describe('family readings do not reach quota-reserve and window-pacing; a limit can name them (ROUT-1199, ROUT-1349)', () => {
  it('unified-7d_opus is a rolling window for quotaWindowKind: quota-reserve skips it', async () => {
    const { quotaWindowKind } = await import('@routerly/shared');
    expect(quotaWindowKind('unified-7d_opus')).toBe('rolling');
    expect(quotaWindowKind('unified-5h')).toBe('session');
  });
  it('limit-schema accepts a family window as providerWindow, not free text', async () => {
    const { limitSchema } = await import('./limit-schema.js');
    const r = (w: string) => limitSchema.safeParse({ metric: 'provider_units', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'hour', value: 1, providerWindow: w });
    expect(r('unified-5h').success).toBe(true);
    expect(r('unified-7d_opus').success).toBe(true);
    expect(r('Unified 7d').success).toBe(false);
  });
});
