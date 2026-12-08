/**
 * Config contract of the `inertia` routing policy (ROUT-1201). One definition for the service (API
 * validation and policy), the CLI and the dashboard: same rule, same error.
 */
export const INERTIA_DEFAULTS = { ttlMinutes: 5, fullStrengthTokens: 100_000, expectedCalls: 1 } as const;

/**
 * `always`: keep the model that served the conversation, as a constraint (ROUT-1214). `savings`: switch only when the saving pays the
 * rewrite. An absent mode is never read as either: it keeps the score-only behaviour of ROUT-1201.
 */
export const INERTIA_MODES = ['always', 'savings'] as const;
export type InertiaMode = (typeof INERTIA_MODES)[number];

/** Why a held model was released (recorded in the trace and, with `upstream_failed`, in `cacheSwitch.pinReleased`). */
export const PIN_RELEASE_REASONS = ['limit', 'privacy', 'resilience', 'excluded_by_policy', 'model_unavailable', 'client_model', 'demoted'] as const;
export type PinReleaseReason = (typeof PIN_RELEASE_REASONS)[number];

/** The mode of an inertia config, or undefined when absent or invalid. */
export function inertiaModeOf(config: unknown): InertiaMode | undefined {
  const m = config && typeof config === 'object' ? (config as Record<string, unknown>).mode : undefined;
  return (INERTIA_MODES as readonly unknown[]).includes(m) ? (m as InertiaMode) : undefined;
}

/** Closed range of each field. */
export const INERTIA_RANGES = {
  ttlMinutes: { min: 1, max: 60 },
  fullStrengthTokens: { min: 1_000, max: 1_000_000 },
  expectedCalls: { min: 1, max: 100 },
} as const;

export type InertiaIssueCode = 'out_of_range' | 'not_a_number' | 'not_an_integer' | 'unknown_key' | 'invalid_value' | 'not_an_object' | 'required';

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
    if (key !== 'mode' && !Object.prototype.hasOwnProperty.call(INERTIA_RANGES, key)) issues.push({ path: key, code: 'unknown_key', message: `unknown setting "${key}"` });
  }
  if (c.mode !== undefined && inertiaModeOf(c) === undefined) issues.push({ path: 'mode', code: 'invalid_value', message: `mode must be one of ${INERTIA_MODES.join(', ')}` });
  for (const [key, { min, max }] of Object.entries(INERTIA_RANGES)) {
    const v = c[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) issues.push({ path: key, code: 'not_a_number', message: `${key} must be a number` });
    else if (!Number.isInteger(v)) issues.push({ path: key, code: 'not_an_integer', message: `${key} must be a whole number` });
    else if (v < min || v > max) issues.push({ path: key, code: 'out_of_range', message: `${key} must be between ${min} and ${max}` });
  }
  return issues;
}

/**
 * Problems of a whole `inertia` policy entry (ROUT-1270): the config issues plus `mode` required when the policy is
 * enabled. A disabled policy may keep `mode: null`; an enabled one with an absent or null mode gets only `required`.
 */
export function inertiaPolicyIssues(p: { enabled?: boolean; config?: unknown }): InertiaIssue[] {
  const mode = p.config && typeof p.config === 'object' ? (p.config as Record<string, unknown>).mode : undefined;
  const issues = inertiaConfigIssues(p.config).filter(i => !(i.path === 'mode' && mode === null));
  if (issues.some(i => i.code === 'not_an_object')) return issues;
  if (p.enabled === true && (mode === undefined || mode === null)) issues.push({ path: 'mode', code: 'required', message: 'mode is required when the policy is enabled: always or savings' });
  return issues;
}

/** Strength of the cache advantage for a context: linear up to `fullStrengthTokens`, then full. Used by the engine and the dashboard curve. */
export function inertiaStrength(contextTokens: number, fullStrengthTokens: number): number {
  return Math.min(1, contextTokens / fullStrengthTokens);
}
