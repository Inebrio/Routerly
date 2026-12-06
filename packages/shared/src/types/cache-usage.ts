/**
 * Prompt-cache accounting of usage records (ROUT-1135).
 *
 * `cachedInputTokens` are the input tokens READ from the provider cache and
 * `cacheCreationInputTokens` those WRITTEN to it; both are part of `inputTokens`.
 * A field that is present, 0 included, was reported by the provider. An absent
 * field was not measured and is never turned into 0.
 */

export interface CacheTokenFields {
  inputTokens: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
}

/** Cache reads and writes over a set of calls. A value is null when no call of the set reported it. */
export interface CacheTotals {
  cachedInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  /** Input tokens outside the cache, over the calls that reported cache data. */
  uncachedInputTokens: number | null;
  /** Answered calls with no cache data at all: the sums above leave them out. */
  unknownCacheCalls: number;
}

/** True when the provider reported reads, writes or both for this call. */
export function hasCacheData(r: CacheTokenFields): boolean {
  return r.cachedInputTokens !== undefined || r.cacheCreationInputTokens !== undefined;
}

/** Input tokens neither read from nor written to the cache. Undefined when the call carries no cache data. */
export function uncachedInputTokens(r: CacheTokenFields): number | undefined {
  if (!hasCacheData(r)) return undefined;
  return Math.max(0, r.inputTokens - (r.cachedInputTokens ?? 0) - (r.cacheCreationInputTokens ?? 0));
}

const add = (a: number | null, b: number | null | undefined): number | null =>
  b === null || b === undefined ? a : (a ?? 0) + b;

export function emptyCacheTotals(): CacheTotals {
  return { cachedInputTokens: null, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0 };
}

/** Totals over records. A failed or blocked call that sent no tokens has nothing to measure and is not counted as unknown. */
export function cacheTotals(records: readonly (CacheTokenFields & { outcome: string })[]): CacheTotals {
  const t = emptyCacheTotals();
  for (const r of records) {
    if (!hasCacheData(r)) {
      if (r.outcome === 'success' || r.inputTokens > 0) t.unknownCacheCalls++;
      continue;
    }
    t.cachedInputTokens = add(t.cachedInputTokens, r.cachedInputTokens);
    t.cacheCreationInputTokens = add(t.cacheCreationInputTokens, r.cacheCreationInputTokens);
    t.uncachedInputTokens = add(t.uncachedInputTokens, uncachedInputTokens(r));
  }
  return t;
}

/** Sums totals that were already aggregated (for example the per-model rows of the usage API). */
export function mergeCacheTotals(list: readonly Partial<CacheTotals>[]): CacheTotals {
  const t = emptyCacheTotals();
  for (const x of list) {
    t.cachedInputTokens = add(t.cachedInputTokens, x.cachedInputTokens);
    t.cacheCreationInputTokens = add(t.cacheCreationInputTokens, x.cacheCreationInputTokens);
    t.uncachedInputTokens = add(t.uncachedInputTokens, x.uncachedInputTokens);
    t.unknownCacheCalls += x.unknownCacheCalls ?? 0;
  }
  return t;
}
