import { describe, it, expect } from 'vitest';
import { cacheTotals, mergeCacheTotals, uncachedInputTokens } from './cache-usage.js';

describe('cache accounting (ROUT-1135)', () => {
  it('input outside the cache is input minus reads and writes, unknown without cache data', () => {
    expect(uncachedInputTokens({ inputTokens: 1000, cachedInputTokens: 600, cacheCreationInputTokens: 300 })).toBe(100);
    expect(uncachedInputTokens({ inputTokens: 1000, cachedInputTokens: 600 })).toBe(400);
    expect(uncachedInputTokens({ inputTokens: 1000, cachedInputTokens: 0, cacheCreationInputTokens: 0 })).toBe(1000);
    expect(uncachedInputTokens({ inputTokens: 1000 })).toBeUndefined();
  });

  it('keeps a reported 0 apart from a value nobody reported', () => {
    expect(cacheTotals([{ inputTokens: 10, cachedInputTokens: 0, outcome: 'success' }])).toEqual({
      cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: 10, unknownCacheCalls: 0,
    });
    expect(cacheTotals([{ inputTokens: 10, outcome: 'success' }])).toEqual({
      cachedInputTokens: null, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 1,
    });
  });

  it('leaves calls without data out of the sums and counts them, but not failures that sent nothing', () => {
    const totals = cacheTotals([
      { inputTokens: 1000, cachedInputTokens: 600, cacheCreationInputTokens: 300, outcome: 'success' },
      { inputTokens: 500, outcome: 'success' },
      { inputTokens: 0, outcome: 'error' },
      { inputTokens: 0, outcome: 'blocked' },
    ]);
    expect(totals).toEqual({ cachedInputTokens: 600, cacheCreationInputTokens: 300, uncachedInputTokens: 100, unknownCacheCalls: 1 });
    expect(mergeCacheTotals([totals, cacheTotals([]), totals])).toEqual({
      cachedInputTokens: 1200, cacheCreationInputTokens: 600, uncachedInputTokens: 200, unknownCacheCalls: 2,
    });
  });
});
