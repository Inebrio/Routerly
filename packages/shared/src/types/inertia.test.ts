import { describe, expect, it } from 'vitest';
import { INERTIA_MODES, PIN_RELEASE_REASONS, inertiaConfigIssues, inertiaModeOf, inertiaPolicyIssues, inertiaStrength } from './inertia.js';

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

describe('inertiaPolicyIssues (ROUT-1270: mode required when the policy is enabled)', () => {
  const required = { path: 'mode', code: 'required', message: 'mode is required when the policy is enabled: always or savings' };
  it('refuses an enabled policy without mode, with or without config', () => {
    expect(inertiaPolicyIssues({ enabled: true, config: { ttlMinutes: 5 } })).toEqual([required]);
    expect(inertiaPolicyIssues({ enabled: true })).toEqual([required]);
    expect(inertiaPolicyIssues({ enabled: true, config: null })).toEqual([required]);
  });
  it('an enabled policy with mode null gets only required', () => {
    expect(inertiaPolicyIssues({ enabled: true, config: { mode: null } })).toEqual([required]);
  });
  it('accepts a disabled policy without mode or with mode null', () => {
    expect(inertiaPolicyIssues({ enabled: false })).toEqual([]);
    expect(inertiaPolicyIssues({ enabled: false, config: { ttlMinutes: 5 } })).toEqual([]);
    expect(inertiaPolicyIssues({ enabled: false, config: { mode: null } })).toEqual([]);
  });
  it('refuses an unknown mode as invalid_value, enabled or not', () => {
    expect(inertiaPolicyIssues({ enabled: true, config: { mode: 'foo' } }).map(i => i.code)).toEqual(['invalid_value']);
    expect(inertiaPolicyIssues({ enabled: false, config: { mode: 'foo' } }).map(i => i.code)).toEqual(['invalid_value']);
  });
  it('enabled absent is not enabled; a non-object config gets only not_an_object; other issues add to required', () => {
    expect(inertiaPolicyIssues({ config: { ttlMinutes: 5 } })).toEqual([]);
    expect(inertiaPolicyIssues({ enabled: true, config: 'x' }).map(i => i.code)).toEqual(['not_an_object']);
    expect(inertiaPolicyIssues({ enabled: true, config: { ttlMinutes: 0 } }).map(i => i.code)).toEqual(['out_of_range', 'required']);
  });
  it('accepts a valid mode', () => {
    expect(inertiaPolicyIssues({ enabled: true, config: { mode: 'always' } })).toEqual([]);
    expect(inertiaPolicyIssues({ enabled: true, config: { mode: 'savings', ttlMinutes: 10 } })).toEqual([]);
  });
});
