import { describe, expect, it } from 'vitest';
import { INERTIA_MODES, PIN_RELEASE_REASONS, inertiaConfigIssues, inertiaModeOf, inertiaStrength } from './inertia.js';

describe('inertia mode (ROUT-1214)', () => {
  it('accepts always and savings, and an absent mode', () => {
    expect(inertiaConfigIssues({ mode: 'always' })).toEqual([]);
    expect(inertiaConfigIssues({ mode: 'savings', ttlMinutes: 10 })).toEqual([]);
    expect(inertiaConfigIssues({})).toEqual([]);
    expect(inertiaConfigIssues(undefined)).toEqual([]);
  });

  it('refuses an unknown or non-string mode with a mode path', () => {
    for (const mode of ['bogus', '', 3, null, true]) {
      const issues = inertiaConfigIssues({ mode });
      expect(issues.map((i) => i.path)).toEqual(['mode']);
    }
  });

  it('still refuses unknown keys', () => {
    expect(inertiaConfigIssues({ modes: 'always' }).map((i) => i.code)).toEqual(['unknown_key']);
  });

  it('inertiaModeOf never turns an absent or invalid mode into a mode', () => {
    expect(inertiaModeOf({ mode: 'always' })).toBe('always');
    expect(inertiaModeOf({ mode: 'savings' })).toBe('savings');
    for (const c of [undefined, null, {}, { mode: 'bogus' }, { mode: 1 }, 'always', []]) expect(inertiaModeOf(c)).toBeUndefined();
  });

  it('lists the modes and the release reasons', () => {
    expect([...INERTIA_MODES]).toEqual(['always', 'savings']);
    expect([...PIN_RELEASE_REASONS]).toEqual(['limit', 'privacy', 'resilience', 'excluded_by_policy', 'model_unavailable', 'client_model', 'demoted']);
  });
});

describe('inertiaStrength (ROUT-1263: one formula for the engine and the dashboard curve)', () => {
  it('grows linearly with the context and stops at full strength', () => {
    expect(inertiaStrength(0, 100_000)).toBe(0);
    expect(inertiaStrength(50_000, 100_000)).toBe(0.5);
    expect(inertiaStrength(100_000, 100_000)).toBe(1);
    expect(inertiaStrength(250_000, 100_000)).toBe(1);
  });
});
