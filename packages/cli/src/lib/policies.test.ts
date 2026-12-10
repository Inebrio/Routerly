import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatIntents, formatPolicyConfig, formatProfileRef, policyLines, updatePolicyList } from './policies.js';

describe('policies helpers (ROUT-685)', () => {
  it('formats settings as key=value and absence as a dash', () => {
    expect(formatPolicyConfig({ model: 'a/b', n: 2, empty: '', nested: { x: 1 } })).toBe('model=a/b, n=2, nested={"x":1}');
    expect(formatPolicyConfig(undefined)).toBe('-');
    expect(formatPolicyConfig({})).toBe('-');
  });
  it('lists model arrays as a comma list and shows the effective threshold of the decision policy (ROUT-894)', () => {
    expect(formatPolicyConfig({ mode: 'models', model: 't/jev', fallbackModelIds: ['t/a', 't/b'] }, 'decision'))
      .toBe('mode=models, model=t/jev, fallbackModelIds=t/a,t/b, minConfidence=0.6 (default)');
    expect(formatPolicyConfig({ model: 't/jev', minConfidence: 0.3 }, 'decision')).toBe('model=t/jev, minConfidence=0.3');
    expect(formatPolicyConfig(undefined, 'decision')).toBe('-');
    expect(policyLines([{ type: 'decision', enabled: true, config: { model: 'j' } }])).toEqual(['decision (enabled) model=j, minConfidence=0.6 (default)']);
  });
  it('says an inertia saved without mode scores only, instead of a bare dash (ROUT-1265)', () => {
    const none = 'mode=none (scores only; choose always or savings)';
    expect(policyLines([{ type: 'inertia', enabled: true }])).toEqual([`inertia (enabled) ${none}`]);
    expect(formatPolicyConfig({ expectedCalls: 3 }, 'inertia')).toBe(`expectedCalls=3, ${none}`);
    expect(formatPolicyConfig({ mode: 'always' }, 'inertia')).toBe('mode=always');
  });
  it('names an unknown inertia mode once, and never says a disabled entry scores (ROUT-1265 return 1)', () => {
    expect(policyLines([{ type: 'inertia', enabled: true, config: { mode: 'foo' } }]))
      .toEqual(['inertia (enabled) mode=foo (not valid; scores only; choose always or savings)']);
    expect(policyLines([{ type: 'inertia', enabled: false, config: { ttlMinutes: 5 } }])).toEqual(['inertia (disabled) ttlMinutes=5']);
    expect(policyLines([{ type: 'inertia', enabled: false }])).toEqual(['inertia (disabled) -']);
    expect(policyLines([{ type: 'inertia', enabled: false, config: { mode: 'foo', ttlMinutes: 5 } }]))
      .toEqual(['inertia (disabled) mode=foo (not valid; choose always or savings), ttlMinutes=5']);
    expect(formatPolicyConfig({ ttlMinutes: 5 }, 'inertia', false)).toBe('ttlMinutes=5');
  });
  it('shows the intents of a decision policy as readable text, not JSON (ROUT-895)', () => {
    expect(formatPolicyConfig({ mode: 'intents', model: 't/jev', intents: {
      'supporto clienti': { examples: ['a', 'b', 'c'], candidate_models: ['x', 'y', 'z'] },
      sviluppo: { examples: ['d', 'e'], candidate_models: ['w'] },
    } }, 'decision')).toBe('mode=intents, model=t/jev, intents=supporto clienti (3 examples) -> x, y, z; sviluppo (2 examples) -> w, minConfidence=0.6 (default)');
    expect(formatIntents({})).toBe('');
  });
  it('names a profile and lists policies', () => {
    expect(formatProfileRef({ id: 'p', label: 'Fast', version: 2, builtin: false })).toBe('Fast (p, v2)');
    expect(policyLines([{ type: 'health', enabled: true }, { type: 'llm', enabled: false, config: { m: 1 } }])).toEqual(['health (enabled) -', 'llm (disabled) m=1']);
  });
});

// The enable/disable body shared by `router routing policy` and `profiles policy` (ROUT-1216).
describe('updatePolicyList (ROUT-1216)', () => {
  const exitAndCapture = () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const errs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.map(String).join(' ')); });
    return { exitSpy, errs };
  };
  afterEach(() => { vi.restoreAllMocks(); });

  it('enable adds the policy when the list has none', () => {
    expect(updatePolicyList([{ type: 'health', enabled: true }], 'cheapest', true))
      .toEqual([{ type: 'health', enabled: true }, { type: 'cheapest', enabled: true }]);
  });

  it('enable updates an existing entry and replaces the config only when given', () => {
    const policies = [{ type: 'llm' as const, enabled: false, config: { model: 't/a' } }];
    expect(updatePolicyList(policies, 'llm', true, '{"model":"t/b"}'))
      .toEqual([{ type: 'llm', enabled: true, config: { model: 't/b' } }]);
    expect(updatePolicyList(policies, 'llm', true))
      .toEqual([{ type: 'llm', enabled: true, config: { model: 't/a' } }]);
  });

  it('does not mutate the list it was given', () => {
    const policies = [{ type: 'health' as const, enabled: true }];
    updatePolicyList(policies, 'health', false);
    expect(policies).toEqual([{ type: 'health', enabled: true }]);
  });

  it('disable turns the entry off and keeps its config', () => {
    expect(updatePolicyList([{ type: 'llm', enabled: true, config: { model: 't/a' } }], 'llm', false))
      .toEqual([{ type: 'llm', enabled: false, config: { model: 't/a' } }]);
  });

  it('disable of a policy not in the list returns undefined', () => {
    expect(updatePolicyList([{ type: 'health', enabled: true }], 'llm', false)).toBeUndefined();
  });

  it('invalid JSON in --config exits 1 with the twin message', () => {
    const { exitSpy, errs } = exitAndCapture();
    expect(() => updatePolicyList([], 'llm', true, 'not json')).toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errs.join('\n')).toContain('Invalid JSON in --config');
  });

  it('validates inertia config with the shared validator and exits 1 per field', () => {
    const { exitSpy, errs } = exitAndCapture();
    expect(() => updatePolicyList([], 'inertia', true, '{"mode":"bogus"}')).toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errs.join('\n')).toContain('config.mode: mode must be one of always, savings');
  });

  it('validates quota-throttle config with the shared validator and exits 1 per field (ROUT-1374)', () => {
    const { exitSpy, errs } = exitAndCapture();
    expect(() => updatePolicyList([], 'quota-throttle', true, '{"dayCap":101,"kinds":["x"]}')).toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errs.join('\n')).toContain('config.dayCap: dayCap must be between 0 and 100');
    expect(errs.join('\n')).toContain('config.kinds[0]: invalid window kind "x"');
    expect(updatePolicyList([], 'quota-throttle', true, '{"dayCap":80}')).toEqual([{ type: 'quota-throttle', enabled: true, config: { dayCap: 80 } }]);
  });

  it('refuses an enabled inertia without mode: --config without mode and re-enable of a stored entry', () => {
    let c = exitAndCapture();
    expect(() => updatePolicyList([], 'inertia', true, '{"ttlMinutes":5}')).toThrow('exit');
    expect(c.exitSpy).toHaveBeenCalledWith(1);
    expect(c.errs.join('\n')).toContain('config.mode: mode is required when the policy is enabled');
    c = exitAndCapture();
    expect(() => updatePolicyList([{ type: 'inertia', enabled: false, config: { ttlMinutes: 5 } }], 'inertia', true)).toThrow('exit');
    expect(c.exitSpy).toHaveBeenCalledWith(1);
  });

  it('refuses a change to another policy while an enabled inertia has no mode, allows disabling inertia', () => {
    const { exitSpy, errs } = exitAndCapture();
    const list = [{ type: 'inertia' as const, enabled: true }, { type: 'health' as const, enabled: false }];
    expect(() => updatePolicyList(list, 'health', true)).toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errs.join('\n')).toContain('inertia config.mode: mode is required');
    expect(updatePolicyList(list, 'inertia', false)).toEqual([{ type: 'inertia', enabled: false }, { type: 'health', enabled: false }]);
  });

  it('accepts inertia with a valid mode', () => {
    expect(updatePolicyList([], 'inertia', true, '{"mode":"savings","expectedCalls":3}'))
      .toEqual([{ type: 'inertia', enabled: true, config: { mode: 'savings', expectedCalls: 3 } }]);
  });

  it('validates window-pacing config with the shared validator', () => {
    const { exitSpy, errs } = exitAndCapture();
    expect(() => updatePolicyList([], 'window-pacing', true, '{"gain":-1,"gian":1}')).toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errs.join('\n')).toContain('config.gain: gain must be between 0.1 and 10');
    expect(errs.join('\n')).toContain('config.gian: unknown setting "gian"');
  });

  it('prints inertia with its mode (router show, profiles show)', () => {
    expect(policyLines([{ type: 'inertia', enabled: true, config: { mode: 'always' } }])).toEqual(['inertia (enabled) mode=always']);
  });

  it('passes the config of other types through untouched', () => {
    expect(updatePolicyList([], 'health', true, '{"whatever":true}'))
      .toEqual([{ type: 'health', enabled: true, config: { whatever: true } }]);
  });
});