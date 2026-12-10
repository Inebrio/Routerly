import type { QuotaWindowKind } from './config.js';
import { WINDOW_PACING_KINDS } from './window-pacing.js';

/**
 * Config contract of the `quota-throttle` routing policy (ROUT-1373). One definition for the
 * service (policy and API validation), the CLI and the dashboard: same rule, same error.
 */

/** Value of an absent field. Caps are percentages of the window, `soft`/`hard` fractions of the cap, lookbacks hours, `holdUp` seconds. */
export const QUOTA_THROTTLE_DEFAULTS = {
  dayCap: 100,
  nightCap: 100,
  weekendCap: 100,
  weeklyCap: 100,
  nightStart: 22,
  nightEnd: 8,
  timezone: 'UTC',
  soft: 0.8,
  hard: 0.95,
  rmax: 2,
  rateControl: true,
  rateFloor: true,
  floorMargin: 3,
  lookbackSession: 0.75,
  lookbackLong: 3,
  minSpan: 0.33,
  holdUp: 600,
  kinds: ['session', 'daily', 'weekly', 'monthly'] as readonly QuotaWindowKind[],
} as const;

/** Closed range of each numeric field. */
export const QUOTA_THROTTLE_RANGES = {
  dayCap: { min: 0, max: 100 },
  nightCap: { min: 0, max: 100 },
  weekendCap: { min: 0, max: 100 },
  weeklyCap: { min: 0, max: 100 },
  nightStart: { min: 0, max: 23 },
  nightEnd: { min: 0, max: 23 },
  soft: { min: 0, max: 1 },
  hard: { min: 0, max: 1 },
  rmax: { min: 1.1, max: 10 },
  floorMargin: { min: 0, max: 50 },
  lookbackSession: { min: 0.1, max: 5 },
  lookbackLong: { min: 0.5, max: 72 },
  minSpan: { min: 0.05, max: 5 },
  holdUp: { min: 0, max: 7200 },
} as const;

const BOOLEANS: readonly string[] = ['rateControl', 'rateFloor'];
const INTEGERS: readonly string[] = ['nightStart', 'nightEnd'];

export type QuotaThrottleIssueCode =
  | 'out_of_range' | 'not_a_number' | 'not_an_integer' | 'not_a_boolean' | 'soft_not_below_hard' | 'invalid_timezone'
  | 'unknown_key' | 'invalid_kind' | 'duplicate_kind' | 'empty_kinds' | 'not_an_object';

export interface QuotaThrottleIssue {
  /** Path inside the config, e.g. `dayCap` or `kinds[1]`. */
  path: string;
  code: QuotaThrottleIssueCode;
  message: string;
}

function isTimezone(v: unknown): boolean {
  if (typeof v !== 'string' || !v) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

/** Problems of a `quota-throttle` config (empty = valid). All fields optional; unknown keys are refused. */
export function quotaThrottleConfigIssues(config: unknown): QuotaThrottleIssue[] {
  if (config === undefined || config === null) return [];
  if (typeof config !== 'object' || Array.isArray(config)) return [{ path: '', code: 'not_an_object', message: 'config must be an object' }];
  const c = config as Record<string, unknown>;
  const issues: QuotaThrottleIssue[] = [];
  const add = (path: string, code: QuotaThrottleIssueCode, message: string) => issues.push({ path, code, message });
  for (const key of Object.keys(c)) {
    if (!Object.prototype.hasOwnProperty.call(QUOTA_THROTTLE_DEFAULTS, key)) add(key, 'unknown_key', `unknown setting "${key}"`);
  }
  if (c.kinds !== undefined) {
    if (!Array.isArray(c.kinds) || c.kinds.length === 0) add('kinds', 'empty_kinds', 'kinds must list at least one window kind');
    else {
      const seen = new Set<unknown>();
      c.kinds.forEach((k, i) => {
        if (!WINDOW_PACING_KINDS.includes(k as QuotaWindowKind)) add(`kinds[${i}]`, 'invalid_kind', `invalid window kind "${String(k)}": expected one of ${WINDOW_PACING_KINDS.join(', ')}`);
        else if (seen.has(k)) add(`kinds[${i}]`, 'duplicate_kind', `window kind "${String(k)}" is listed twice`);
        seen.add(k);
      });
    }
  }
  for (const [key, { min, max }] of Object.entries(QUOTA_THROTTLE_RANGES)) {
    const v = c[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) add(key, 'not_a_number', `${key} must be a number`);
    else if (v < min || v > max) add(key, 'out_of_range', `${key} must be between ${min} and ${max}`);
    else if (INTEGERS.includes(key) && !Number.isInteger(v)) add(key, 'not_an_integer', `${key} must be a whole hour`);
  }
  for (const key of BOOLEANS) {
    if (c[key] !== undefined && typeof c[key] !== 'boolean') add(key, 'not_a_boolean', `${key} must be true or false`);
  }
  if (c.timezone !== undefined && !isTimezone(c.timezone)) add('timezone', 'invalid_timezone', `unknown timezone "${String(c.timezone)}": use an IANA name such as Europe/Rome`);
  // `soft` and `hard` bound the same ramp: each is checked against the other's effective value.
  const side = c.soft !== undefined ? 'soft' : 'hard';
  const soft = c.soft ?? QUOTA_THROTTLE_DEFAULTS.soft;
  const hard = c.hard ?? QUOTA_THROTTLE_DEFAULTS.hard;
  if (typeof soft === 'number' && typeof hard === 'number' && !issues.some(i => i.path === 'soft' || i.path === 'hard') && soft >= hard) {
    add(side, 'soft_not_below_hard', 'soft must be lower than hard');
  }
  return issues;
}
