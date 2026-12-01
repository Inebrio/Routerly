import { describe, expect, it } from 'vitest';
import { formatIntents, formatPolicyConfig, formatProfileRef, policyLines } from './policies.js';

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
