import type { QuotaWindowKind, QuotaWindowStatus } from '@routerly/shared';
import { QUOTA_THROTTLE_DEFAULTS, quotaThrottleConfigIssues } from '@routerly/shared';
import { SAME_PERIOD_MS } from '../../budget/connection-quota-alerts.js';
import type { QuotaSample } from '../../budget/provider-quota.js';
import type { ThrottleState } from '../../budget/quota-throttle-state.js';
import { windowSeconds, type SkipReason as PacingSkip } from './window-pacing.js';

/**
 * Arithmetic of the `quota-throttle` policy (ROUT-1373). Pure: instants, samples and the previous
 * state are inputs. A window grants a share of the requests, from 1 down to 0, as its consumption or
 * its current pace gets close to the cap.
 */

export type { ThrottleState };

export type ThrottleSettings = { -readonly [K in keyof typeof QUOTA_THROTTLE_DEFAULTS]: K extends 'kinds' ? readonly QuotaWindowKind[]
  : K extends 'timezone' ? string : K extends 'rateControl' | 'rateFloor' ? boolean : number } & { invalid: boolean };

/** Effective settings: each absent or invalid field takes its default; `invalid` tells the saved config was not valid. */
export function throttleSettings(config: unknown): ThrottleSettings {
  const issues = quotaThrottleConfigIssues(config);
  const bad = new Set(issues.map(i => i.path.replace(/\[\d+\]$/, '')));
  // `soft` and `hard` are checked as a pair: one refused takes both back to the defaults.
  if (bad.has('soft') || bad.has('hard')) bad.add('soft').add('hard');
  const given = (config && typeof config === 'object' && !Array.isArray(config) ? config : {}) as Record<string, unknown>;
  const entries = Object.entries(QUOTA_THROTTLE_DEFAULTS).map(([k, d]) => [k, given[k] !== undefined && !bad.has(k) ? given[k] : d]);
  return { ...(Object.fromEntries(entries) as Omit<ThrottleSettings, 'invalid'>), invalid: issues.length > 0 };
}

/** Share of ten virtual slots left at `ratio` of the cap: all up to `soft`, then step by step down to one, none from `hard`. */
export function paceGrant(ratio: number, soft: number, hard: number): number {
  if (ratio >= hard) return 0;
  if (ratio <= soft) return 1;
  return Math.min(10, Math.max(1, Math.ceil(10 * (hard - ratio) / (hard - soft) - 1e-9))) / 10;
}

function localTime(at: Date, timeZone: string): { hour: number; weekend: boolean } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23', weekday: 'short' }).formatToParts(at);
  const of = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return { hour: Number(of('hour')), weekend: of('weekday') === 'Sat' || of('weekday') === 'Sun' };
}

/** Cap (percent of the window) in force: session windows by time of day (night wins over the weekend), the others `weeklyCap`. */
export function capFor(kind: QuotaWindowKind, at: Date, s: ThrottleSettings): number {
  if (kind !== 'session') return s.weeklyCap;
  const { hour, weekend } = localTime(at, s.timezone);
  const night = s.nightStart > s.nightEnd ? hour >= s.nightStart || hour < s.nightEnd : hour >= s.nightStart && hour < s.nightEnd;
  return night ? s.nightCap : weekend ? s.weekendCap : s.dayCap;
}

const percent = (used: number, limit: number) => (used / limit) * 100;

/**
 * Growth of the used share, in percent per hour, over the samples of the last `lookbackH` hours that
 * belong to the period of `w`. null when they span less than `minSpanH`.
 */
export function usageRate(samples: readonly QuotaSample[], w: QuotaWindowStatus, at: Date, lookbackH: number, minSpanH: number): number | null {
  const readAt = Date.parse(w.readAt);
  const reset = Date.parse(w.resetsAt!);
  let first: { at: number; used: number } = { at: readAt, used: percent(w.used, w.limit) };
  // Backwards from the newest: the walk stops at the first sample of an earlier period.
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = samples[i]!;
    if (s.at > readAt) continue;
    const used = percent(s.used, w.limit);
    if (s.at < at.getTime() - lookbackH * 3_600_000 || used > first.used + 0.5) break;
    if (s.resetsAt !== undefined && Math.abs(s.resetsAt - reset) > SAME_PERIOD_MS) break;
    first = { at: s.at, used };
  }
  const span = (readAt - first.at) / 3_600_000;
  if (!(span >= minSpanH) || span <= 0) return null;
  return Math.max(0, percent(w.used, w.limit) - first.used) / span;
}

export interface Assessment {
  grant: number; used: number; cap: number; base: number; rateRatio?: number; ratio: number; hoursLeft: number
  /** Percent per hour that reaches the cap at the reset; only when the pace enters the judgement. */
  allowedPerHour?: number
}
export type SkipReason = PacingSkip | 'stale';

/** Same floor as window-pacing: a window just opened says nothing yet. */
const MIN_ELAPSED = 0.05;

const clamp = (x: number) => Math.max(0, Math.min(1, x));

/** What one window grants right now (before hysteresis), or the reason it gives no judgement. */
export function assessWindow(w: QuotaWindowStatus, samples: readonly QuotaSample[], at: Date, s: ThrottleSettings): Assessment | SkipReason {
  if (w.stale) return 'stale';
  const len = windowSeconds(w);
  if (!len) return 'unknown_length';
  if (!w.resetsAt) return 'no_reset';
  if (!(w.limit > 0)) return 'no_limit';
  const left = (Date.parse(w.resetsAt) - at.getTime()) / 1000;
  if (!Number.isFinite(left) || left <= 0 || left > len) return 'inconsistent';
  if (1 - left / len < MIN_ELAPSED) return 'too_early';

  const used = percent(w.used, w.limit);
  const cap = capFor(w.kind, at, s);
  const base = cap > 0 ? clamp(used / cap) : 1;
  const hoursLeft = Math.max(0.25, left / 3600);

  let paced = 0;
  let rateRatio: number | undefined;
  let allowedPerHour: number | undefined;
  // Only the provider's own endpoint keeps a series of samples to measure a pace on.
  const rate = s.rateControl && w.origin === 'provider'
    ? usageRate(samples, w, at, w.kind === 'session' ? s.lookbackSession : s.lookbackLong, s.minSpan)
    : null;
  if (rate !== null) {
    const allowed = Math.max(cap - used, 0) / hoursLeft;
    allowedPerHour = allowed;
    if (allowed <= 0) paced = s.hard;
    else {
      rateRatio = rate / allowed;
      // The pace alone leaves one slot while there are more than `floorMargin` points left below the cap.
      const top = s.rateFloor && cap - used > s.floorMargin ? s.hard - 0.001 : s.hard;
      paced = rateRatio <= 1 ? s.soft * rateRatio : Math.min(top, s.soft + (s.hard - s.soft) * (rateRatio - 1) / (s.rmax - 1));
    }
  }
  const ratio = Math.max(base, paced);
  return {
    grant: paceGrant(ratio, s.soft, s.hard), used, cap, base, ratio, hoursLeft,
    ...(rateRatio !== undefined ? { rateRatio } : {}), ...(allowedPerHour !== undefined ? { allowedPerHour } : {}),
  };
}

/**
 * Hysteresis of a window's grant: a reduction applies at once, a rise only `holdUpSec` after the last
 * change. A new period (the reset moved) starts clean. `next` is the state to keep; absent when
 * nothing changed or `atMs` is older than the last change (a look at the past never rewrites it).
 */
export function holdStep(prev: ThrottleState | undefined, grant: number, atMs: number, resetsAt: number, holdUpSec: number): { grant: number; held: boolean; next?: ThrottleState } {
  const next = { grant, changedAt: atMs, resetsAt, seenAt: atMs };
  if (!prev || Math.abs(prev.resetsAt - resetsAt) > SAME_PERIOD_MS) return { grant, held: false, next };
  if (atMs < prev.changedAt) return { grant, held: false };
  if (grant < prev.grant || (grant > prev.grant && atMs - prev.changedAt >= holdUpSec * 1000)) return { grant, held: false, next };
  return { grant: prev.grant, held: grant > prev.grant };
}
