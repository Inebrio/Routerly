import { describe, expect, it } from 'vitest';
import { formatPolicyConfig, formatProfileRef, policyLines } from './policies.js';

describe('policies helpers (ROUT-685)', () => {
  it('formats settings as key=value and absence as a dash', () => {
    expect(formatPolicyConfig({ model: 'a/b', n: 2, empty: '', nested: { x: 1 } })).toBe('model=a/b, n=2, nested={"x":1}');
    expect(formatPolicyConfig(undefined)).toBe('-');
    expect(formatPolicyConfig({})).toBe('-');
  });
  it('names a profile and lists policies', () => {
    expect(formatProfileRef({ id: 'p', label: 'Fast', version: 2, builtin: false })).toBe('Fast (p, v2)');
    expect(policyLines([{ type: 'health', enabled: true }, { type: 'llm', enabled: false, config: { m: 1 } }])).toEqual(['health (enabled) -', 'llm (disabled) m=1']);
  });
});
