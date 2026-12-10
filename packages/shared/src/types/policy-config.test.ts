import { describe, expect, it } from 'vitest';
import { policyConfigIssues } from './policy-config.js';
import { quotaThrottleConfigIssues } from './quota-throttle.js';
import { windowPacingConfigIssues } from './window-pacing.js';

describe('policyConfigIssues', () => {
  it('gives window-pacing the same problems as its validator', () => {
    const cfg = { gain: 99, bogus: 1 };
    expect(policyConfigIssues('window-pacing', cfg)).toEqual(windowPacingConfigIssues(cfg).map(({ path, message }) => ({ path, message })));
    expect(policyConfigIssues('window-pacing', cfg)!.length).toBe(2);
  });
  it('gives quota-throttle the same problems as its validator', () => {
    const cfg = { dayCap: 101, cap: 80, kinds: ['x'] };
    expect(policyConfigIssues('quota-throttle', cfg)).toEqual(quotaThrottleConfigIssues(cfg).map(({ path, message }) => ({ path, message })));
    expect(policyConfigIssues('quota-throttle', cfg)!.map(i => i.path).sort()).toEqual(['cap', 'dayCap', 'kinds[0]']);
  });
  it('accepts a valid or absent config', () => {
    expect(policyConfigIssues('quota-throttle', { dayCap: 80, weeklyCap: 90 })).toEqual([]);
    expect(policyConfigIssues('quota-throttle', undefined)).toEqual([]);
  });
  it('has no flat validator for other types', () => {
    expect(policyConfigIssues('health', { a: 1 })).toBeUndefined();
    expect(policyConfigIssues('inertia', {})).toBeUndefined();
  });
});
