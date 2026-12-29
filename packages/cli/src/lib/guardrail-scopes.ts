import type { GuardrailConfig, GuardrailScope } from '@routerly/shared';

/** Which text of a request a guardrail checks (RLY-643): the flags shared by `router guardrails` and `profiles update`. */
export const GUARDRAIL_SCOPES: readonly GuardrailScope[] = ['user', 'new', 'conversation'];

export interface ScopeOpts {
  rule?: string;
  requestScope?: string;
  injectionScope?: string;
}

export function judgesRequests(target: string | undefined): boolean {
  return target === 'request' || target === 'both';
}

/**
 * The configuration with `--injection-scope` and `--rule N --request-scope` applied; `new`, the default, removes the
 * field. Throws on a bad value or rule, so the caller writes nothing.
 */
export function applyGuardrailScopes(config: GuardrailConfig, opts: ScopeOpts): GuardrailConfig {
  for (const [flag, value] of [['--request-scope', opts.requestScope], ['--injection-scope', opts.injectionScope]] as const) {
    if (value !== undefined && !GUARDRAIL_SCOPES.includes(value as GuardrailScope)) {
      throw new Error(`${flag} must be one of: ${GUARDRAIL_SCOPES.join(', ')}.`);
    }
  }
  let next = config;
  if (opts.injectionScope !== undefined) {
    const { injectionScope: _drop, ...rest } = next;
    next = opts.injectionScope === 'new' ? rest : { ...rest, injectionScope: opts.injectionScope as GuardrailScope };
  }
  if (opts.requestScope !== undefined) {
    const rules = [...next.rules];
    const index = ruleIndex(opts.rule, rules.length);
    const rule = rules[index]!;
    if (!judgesRequests(rule.target)) throw new Error('--request-scope applies to rules that judge requests (target request or both).');
    const { requestScope: _drop, ...rest } = rule;
    rules[index] = opts.requestScope === 'new' ? rest : { ...rest, requestScope: opts.requestScope as GuardrailScope };
    next = { ...next, rules };
  }
  return next;
}

/** The 0-based index given with --rule, checked against the number of rules. */
export function ruleIndex(value: string | undefined, length: number): number {
  if (value === undefined) throw new Error('--rule is required.');
  const index = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!(index < length)) {
    throw new Error(length ? `rule index ${value} out of bounds (0-${length - 1})` : `rule index ${value} out of bounds (there are no rules)`);
  }
  return index;
}

/** Printed when an injection scope is saved while nothing reads it. */
export const INJECTION_OFF_WARNING = 'Warning: injection detection is off, so the injection scope is saved but not used.';
