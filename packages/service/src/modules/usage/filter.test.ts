import { describe, it, expect } from 'vitest';
import type { UsageRecord } from '@routerly/shared';
import { experimentFilter, filterUsage } from './filter.js';

const experiments = [
  { id: 'e1', tokens: [{ id: 'xt1' }] },
  { id: 'e2', tokens: [{ id: 'xt2' }] },
];
const rec = (over: Partial<UsageRecord>) => ({
  id: 'r', timestamp: new Date().toISOString(), routerId: 'p1', modelId: 'm1', inputTokens: 1, outputTokens: 1,
  cost: 0, outcome: 'success', latencyMs: 1, ...over,
}) as UsageRecord;

describe('experimentFilter (ROUT-1021)', () => {
  it('is absent without experiment ids', () => {
    expect(experimentFilter(null, experiments)).toBeNull();
  });

  it('matches the attributed calls and the experiment-token calls left without experimentId', () => {
    const match = experimentFilter(new Set(['e1']), experiments)!;
    expect(match(rec({ experimentId: 'e1', tokenId: 'xt1' }))).toBe(true);
    // Historical record the attribution migration left as it was (variant not unique).
    expect(match(rec({ tokenId: 'xt1' }))).toBe(true);
    expect(match(rec({ experimentId: 'e2', tokenId: 'xt2' }))).toBe(false);
    expect(match(rec({ tokenId: 'xt2' }))).toBe(false);
    // A router token never belongs to an experiment.
    expect(match(rec({ tokenId: 'router-token' }))).toBe(false);
    expect(match(rec({}))).toBe(false);
  });

  it('a deleted experiment still matches its attributed calls', () => {
    expect(experimentFilter(new Set(['gone']), experiments)!(rec({ experimentId: 'gone', tokenId: 'old' }))).toBe(true);
  });

  it('filterUsage applies it with the experiments of the filter', () => {
    const records = [rec({ id: 'a', experimentId: 'e1', tokenId: 'xt1' }), rec({ id: 'b', tokenId: 'xt1' }), rec({ id: 'c', tokenId: 'rt' })];
    const out = filterUsage(records, { window: { since: new Date(0), until: new Date(Date.now() + 1000) }, experimentIds: 'e1', experiments, tags: {} });
    expect(out.map(r => r.id)).toEqual(['a', 'b']);
  });
});
