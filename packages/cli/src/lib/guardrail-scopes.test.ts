import { describe, it, expect } from 'vitest';
import type { GuardrailConfig } from '@routerly/shared';
import { applyGuardrailScopes, ruleIndex } from './guardrail-scopes.js';

const config: GuardrailConfig = {
  detectInjection: true,
  rules: [
    { type: 'regex', target: 'request', config: { patterns: ['x'] } },
    { type: 'regex', target: 'response', config: { patterns: ['y'] } },
  ],
};

describe('applyGuardrailScopes', () => {
  it('sets both scopes and leaves the input untouched', () => {
    const out = applyGuardrailScopes(config, { rule: '0', requestScope: 'conversation', injectionScope: 'user' });
    expect(out.injectionScope).toBe('user');
    expect(out.rules[0]!.requestScope).toBe('conversation');
    expect(config.injectionScope).toBeUndefined();
    expect(config.rules[0]!.requestScope).toBeUndefined();
  });

  it('new removes the fields', () => {
    const saved = applyGuardrailScopes(config, { rule: '0', requestScope: 'user', injectionScope: 'user' });
    const out = applyGuardrailScopes(saved, { rule: '0', requestScope: 'new', injectionScope: 'new' });
    expect(out).not.toHaveProperty('injectionScope');
    expect(out.rules[0]).not.toHaveProperty('requestScope');
  });

  it.each([
    [{ injectionScope: 'all' }, /--injection-scope must be one of/],
    [{ rule: '0', requestScope: 'all' }, /--request-scope must be one of/],
    [{ requestScope: 'user' }, /--rule is required/],
    [{ rule: '2', requestScope: 'user' }, /out of bounds/],
    [{ rule: '1x', requestScope: 'user' }, /out of bounds/],
    [{ rule: '1', requestScope: 'user' }, /judge requests/],
  ])('refuses %o', (opts, message) => {
    expect(() => applyGuardrailScopes(config, opts)).toThrow(message);
  });

  it('says when there is no rule at all', () => {
    expect(() => ruleIndex('0', 0)).toThrow('there are no rules');
  });
});
