import { describe, it, expect } from 'vitest';
import type { ProviderReadStatus, QuotaWindowStatus } from '@routerly/shared';
import { hasQuota } from './ConnectionQuotaSummary';

const win = (kind: QuotaWindowStatus['kind']): QuotaWindowStatus => ({
  window: kind, kind, unit: 'percent', limit: 100, used: 1, remaining: 99, readAt: '2026-03-10T11:00:00.000Z', origin: 'header', stale: false,
});
const read = (state: ProviderReadStatus['state']): ProviderReadStatus => ({ state, supported: true, lastReadAt: null, nextReadAt: null, errorCategory: null });

describe('hasQuota', () => {
  it('per-minute rate limits alone are not quota', () => {
    expect(hasQuota({ windows: [win('rolling')] })).toBe(false);
  });

  it.each(['weekly', 'balance'] as const)('a %s window is quota', kind => {
    expect(hasQuota({ windows: [win('rolling'), win(kind)] })).toBe(true);
  });

  it('a provider read that is on is quota even with no window; an off one is not', () => {
    for (const state of ['ok', 'stale', 'unavailable'] as const) expect(hasQuota({ providerRead: read(state) })).toBe(true);
    expect(hasQuota({ windows: [], providerRead: read('disabled') })).toBe(false);
    expect(hasQuota({})).toBe(false);
  });
});
