import { describe, it, expect, vi, afterEach } from 'vitest';
import type { RouterRoutingWarning } from '@routerly/shared';
import { formatRoutingWarnings, printRoutingWarnings } from './routing-warnings.js';

afterEach(() => vi.restoreAllMocks());

const shares: RouterRoutingWarning = { code: 'routing_model_shares_subscription', source: 'llm-policy', modelId: 'a', providerId: 'p', connectionId: 'c', targetModelIds: ['t1', 't2'], suggestedModelIds: ['r1'] };
const noReserve: RouterRoutingWarning = { code: 'routing_model_no_reserve', modelId: 'a', providerId: 'p', connectionId: 'c', reserves: 'none', suggestedModelIds: [] };
const single: RouterRoutingWarning = { code: 'targets_single_subscription', providerId: 'p', connectionId: 'c', targetModelIds: ['t1'], suggestedModelIds: ['r1', 'r2'] };

describe('formatRoutingWarnings', () => {
  it('describes the three cases with model, provider and suggested reserve', () => {
    const [a, b, c] = formatRoutingWarnings([shares, noReserve, single]);
    expect(a).toContain('a (p/c)');
    expect(a).toContain('Suggested reserve: r1.');
    expect(b).toContain('has no reserve');
    expect(b).not.toContain('Suggested');
    expect(c).toContain('Suggested reserve: r1, r2.');
  });
  it('names the router switch that makes quota-throttle useless (ROUT-1374)', () => {
    const [line] = formatRoutingWarnings([{ code: 'quota_throttle_no_effect', providerId: 'p', connectionId: 'c', targetModelIds: ['t1', 't2'], suggestedModelIds: [] }]);
    expect(line).toBe('Quota throttle has no effect on the order of t1, t2 (p/c): this router puts quota models last. Turn that off (router edit --no-quota-last-resort) to slow down gradually.');
  });
  it('gives nothing for a missing field or an empty list', () => {
    expect(formatRoutingWarnings(undefined)).toEqual([]);
    expect(formatRoutingWarnings([])).toEqual([]);
  });
  it('keeps an unknown code visible', () => {
    expect(formatRoutingWarnings([{ code: 'future' } as unknown as RouterRoutingWarning])[0]).toContain('future');
  });
});

describe('printRoutingWarnings', () => {
  it('writes to the chosen stream only', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    printRoutingWarnings([single], 'stderr');
    expect(err).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    printRoutingWarnings([single], 'stdout', '    ');
    expect(log).toHaveBeenCalledTimes(1);
    printRoutingWarnings(undefined, 'stdout');
    expect(log).toHaveBeenCalledTimes(1);
  });
});
