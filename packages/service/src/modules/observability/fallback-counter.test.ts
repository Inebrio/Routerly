import { describe, it, expect, beforeEach } from 'vitest';
import { recordFallback, getFallbackCounts, resetFallbackCounts } from './fallback-counter.js';

describe('fallback counter (ROUT-1063)', () => {
  beforeEach(() => resetFallbackCounts());

  it('starts empty', () => {
    expect(getFallbackCounts()).toEqual([]);
  });

  it('counts per router, fallback model and quota flag', () => {
    recordFallback({ routerId: 'r1', fallbackModelId: 'sonnet', quota: true });
    recordFallback({ routerId: 'r1', fallbackModelId: 'sonnet', quota: true });
    recordFallback({ routerId: 'r1', fallbackModelId: 'gpt-4o', quota: false });
    recordFallback({ routerId: 'r2', fallbackModelId: 'sonnet', quota: true });
    expect(getFallbackCounts()).toEqual([
      { routerId: 'r1', fallbackModelId: 'sonnet', quota: true, value: 2 },
      { routerId: 'r1', fallbackModelId: 'gpt-4o', quota: false, value: 1 },
      { routerId: 'r2', fallbackModelId: 'sonnet', quota: true, value: 1 },
    ]);
  });

  it('returns copies: changing a snapshot does not change the counts', () => {
    recordFallback({ routerId: 'r1', fallbackModelId: 'sonnet', quota: true });
    getFallbackCounts()[0]!.value = 99;
    expect(getFallbackCounts()[0]!.value).toBe(1);
  });

  it('resetFallbackCounts clears every counter', () => {
    recordFallback({ routerId: 'r1', fallbackModelId: 'sonnet', quota: true });
    resetFallbackCounts();
    expect(getFallbackCounts()).toEqual([]);
  });
});
