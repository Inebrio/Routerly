import type { CacheSwitchSummary, UsageRecord } from '@routerly/shared';
import { knownCost } from './timeline.js';
import { bucketKey } from './savings.js';

// Prompt-cache cost of model changes (ROUT-1108). One definition of the figures the Usage summary,
// its series, the CLI report and the MCP summary show, so they cannot disagree.

/** The figures of a set of usage records. Only answered calls carry cache switches. */
export function cacheSwitchSummary(records: readonly UsageRecord[]): CacheSwitchSummary {
  const answered = records.filter(r => r.outcome === 'success');
  const switches = answered.filter(r => r.cacheSwitch !== undefined);
  const known = switches.filter(r => r.cacheSwitch!.rewrittenTokens !== null);
  return {
    uncachedInputTokens: answered
      .filter(r => !r.tokensUnknown)
      .reduce((sum, r) => sum + Math.max(0, r.inputTokens - (r.cachedInputTokens ?? 0)), 0),
    switches: switches.length,
    rewrittenTokens: known.reduce((sum, r) => sum + (r.cacheSwitch!.rewrittenTokens ?? 0), 0),
    unknownTokenSwitches: switches.length - known.length,
    cost: knownCost(switches.map(r => ({ cost: r.cacheSwitch!.cost }))),
    unpricedSwitches: known.filter(r => r.cacheSwitch!.cost === null).length,
  };
}

/** The same figures per hour or per day, oldest first, capped at the most recent 60 buckets (like the savings series). */
export function cacheSwitchSeries(
  records: readonly UsageRecord[],
  bucket: 'hour' | 'day',
): { bucket: string; cacheSwitch: CacheSwitchSummary }[] {
  const byBucket = new Map<string, UsageRecord[]>();
  for (const r of records) {
    const key = bucketKey(r.timestamp, bucket);
    const list = byBucket.get(key);
    if (list) list.push(r);
    else byBucket.set(key, [r]);
  }
  return [...byBucket.keys()]
    .sort((a, b) => a.localeCompare(b))
    .slice(-60)
    .map(key => ({ bucket: key, cacheSwitch: cacheSwitchSummary(byBucket.get(key)!) }));
}
