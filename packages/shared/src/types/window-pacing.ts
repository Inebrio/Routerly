import type { QuotaWindowKind } from './config.js';

/**
 * Config contract of the `window-pacing` routing policy (ROUT-572). One definition for the
 * service (API validation and policy), the CLI and the dashboard: same rule, same error.
 */
export const WINDOW_PACING_KINDS: readonly QuotaWindowKind[] = ['session', 'daily', 'weekly', 'monthly', 'rolling'];

/** Value of an absent field. `kinds` default leaves out `rolling` (no known length unless the key says it). */
export const WINDOW_PACING_DEFAULTS = {
  kinds: ['session', 'daily', 'weekly', 'monthly'] as readonly QuotaWindowKind[],
  gain: 1,
  nearReset: 0.2,
  nearResetBoost: 1.5,
  minElapsed: 0.05,
} as const;

/** Closed range of each numeric field. */
export const WINDOW_PACING_RANGES = {
  gain: { min: 0.1, max: 10 },
  nearReset: { min: 0, max: 1 },
  nearResetBoost: { min: 1, max: 5 },
  minElapsed: { min: 0, max: 0.5 },
} as const;

export type WindowPacingIssueCode = 'out_of_range' | 'not_a_number' | 'unknown_key' | 'invalid_kind' | 'duplicate_kind' | 'empty_kinds' | 'not_an_object';

export interface WindowPacingIssue {
  /** Path inside the config, e.g. `gain` or `kinds[1]`. */
  path: string;
  code: WindowPacingIssueCode;
  message: string;
}

/** Problems of a `window-pacing` config (empty = valid). All fields optional; unknown keys are refused. */
export function windowPacingConfigIssues(config: unknown): WindowPacingIssue[] {
  if (config === undefined || config === null) return [];
  if (typeof config !== 'object' || Array.isArray(config)) return [{ path: '', code: 'not_an_object', message: 'config must be an object' }];
  const c = config as Record<string, unknown>;
  const issues: WindowPacingIssue[] = [];
  for (const key of Object.keys(c)) {
    if (key !== 'kinds' && !Object.prototype.hasOwnProperty.call(WINDOW_PACING_RANGES, key)) issues.push({ path: key, code: 'unknown_key', message: `unknown setting "${key}"` });
  }
  if (c.kinds !== undefined) {
    if (!Array.isArray(c.kinds) || c.kinds.length === 0) issues.push({ path: 'kinds', code: 'empty_kinds', message: 'kinds must list at least one window kind' });
    else {
      const seen = new Set<unknown>();
      c.kinds.forEach((k, i) => {
        if (!WINDOW_PACING_KINDS.includes(k as QuotaWindowKind)) issues.push({ path: `kinds[${i}]`, code: 'invalid_kind', message: `invalid window kind "${String(k)}": expected one of ${WINDOW_PACING_KINDS.join(', ')}` });
        else if (seen.has(k)) issues.push({ path: `kinds[${i}]`, code: 'duplicate_kind', message: `window kind "${String(k)}" is listed twice` });
        seen.add(k);
      });
    }
  }
  for (const [key, { min, max }] of Object.entries(WINDOW_PACING_RANGES)) {
    const v = c[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) issues.push({ path: key, code: 'not_a_number', message: `${key} must be a number` });
    else if (v < min || v > max) issues.push({ path: key, code: 'out_of_range', message: `${key} must be between ${min} and ${max}` });
  }
  return issues;
}
