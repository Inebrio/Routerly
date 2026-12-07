/**
 * Config contract of the `inertia` routing policy (ROUT-1201). One definition for the service (API
 * validation and policy), the CLI and the dashboard: same rule, same error.
 */
export const INERTIA_DEFAULTS = { ttlMinutes: 5, fullStrengthTokens: 100_000, expectedCalls: 1 } as const;

/** Closed range of each field. */
export const INERTIA_RANGES = {
  ttlMinutes: { min: 1, max: 60 },
  fullStrengthTokens: { min: 1_000, max: 1_000_000 },
  expectedCalls: { min: 1, max: 100 },
} as const;

export type InertiaIssueCode = 'out_of_range' | 'not_a_number' | 'not_an_integer' | 'unknown_key' | 'not_an_object';

export interface InertiaIssue {
  /** Path inside the config, e.g. `ttlMinutes`. */
  path: string;
  code: InertiaIssueCode;
  message: string;
}

/** Problems of an `inertia` config (empty = valid). All fields optional; unknown keys are refused. */
export function inertiaConfigIssues(config: unknown): InertiaIssue[] {
  if (config === undefined || config === null) return [];
  if (typeof config !== 'object' || Array.isArray(config)) return [{ path: '', code: 'not_an_object', message: 'config must be an object' }];
  const c = config as Record<string, unknown>;
  const issues: InertiaIssue[] = [];
  for (const key of Object.keys(c)) {
    if (!Object.prototype.hasOwnProperty.call(INERTIA_RANGES, key)) issues.push({ path: key, code: 'unknown_key', message: `unknown setting "${key}"` });
  }
  for (const [key, { min, max }] of Object.entries(INERTIA_RANGES)) {
    const v = c[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) issues.push({ path: key, code: 'not_a_number', message: `${key} must be a number` });
    else if (!Number.isInteger(v)) issues.push({ path: key, code: 'not_an_integer', message: `${key} must be a whole number` });
    else if (v < min || v > max) issues.push({ path: key, code: 'out_of_range', message: `${key} must be between ${min} and ${max}` });
  }
  return issues;
}
