import type { PolicyFn } from './types.js';
import type { QuotaWindowKind, QuotaWindowStatus } from '@routerly/shared';
import { getConnectionQuotaWindows } from '../../budget/budget.js';

/**
 * Policy: window-pacing (ROUT-572)
 *
 * Compares, for every active quota window of the model's connection (session, day, week, month),
 * the consumed share with the expected pace (elapsed time / window length). Under pace the score
 * rises above 0.5 (quota that would be lost at reset, more so when the reset is near); over pace it
 * falls below 0.5 (do not exhaust the window before reset). The final score is the minimum over windows.
 * Never excludes. No usable window = 0.5 (neutral, nothing learned). Quota values come from
 * getConnectionQuotaWindows (ROUT-570); `quota_source` and `stale` of the tightest window go in the trace.
 *
 * Optional config (all unset = defaults):
 *  - kinds:          window kinds considered (default session, daily, weekly, monthly)
 *  - gain:           steepness of the curve, score = 0.5 + gain * (expected - used), default 1
 *  - nearReset:      time share left (0–1) under which an under-pace window counts as "reset near", default 0.2
 *  - nearResetBoost: multiplier of the under-pace gap when the reset is near, default 1.5
 *  - minElapsed:     elapsed share (0–1) under which the pace is not meaningful and the window is neutral, default 0.05
 */
export const WINDOW_PACING_KINDS: QuotaWindowKind[] = ['session', 'daily', 'weekly', 'monthly'];
const KIND_SEC: Partial<Record<QuotaWindowKind, number>> = { session: 5 * 3600, daily: 86400, weekly: 7 * 86400, monthly: 30 * 86400 };
const UNIT_SEC: Record<string, number> = { h: 3600, d: 86400 };

/** Length of a window in seconds: a key ending in `5h`/`7d` wins, else the kind's default; unknown (rolling) = undefined. */
export function windowSeconds(w: Pick<QuotaWindowStatus, 'window' | 'kind'>): number | undefined {
  const m = /(\d+)([hd])$/.exec(w.window);
  return m ? Number(m[1]) * UNIT_SEC[m[2]!]! : KIND_SEC[w.kind];
}

export interface PacingConfig { kinds?: unknown; gain?: unknown; nearReset?: unknown; nearResetBoost?: unknown; minElapsed?: unknown }
const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);
const clamp = (x: number) => Math.max(0, Math.min(1, x));

export interface PacingResult { score: number; window?: string; expected?: number; used?: number; quota_source?: QuotaWindowStatus['origin']; stale?: boolean }

/** Score of one window, or null when it cannot be paced (no reset time, no limit, unknown length, too early). */
export function pacingScore(w: QuotaWindowStatus, now: Date, cfg: PacingConfig = {}): number | null {
  const len = windowSeconds(w);
  if (!len || !w.resetsAt || !(w.limit > 0)) return null;
  const left = (Date.parse(w.resetsAt) - now.getTime()) / 1000;
  if (!Number.isFinite(left) || left <= 0 || left > len) return null; // reset passed or a reading that does not fit the window
  const expected = 1 - left / len;
  if (expected < num(cfg.minElapsed, 0.05)) return null;
  let gap = expected - clamp(w.used / w.limit);
  if (gap > 0 && left / len <= num(cfg.nearReset, 0.2)) gap *= num(cfg.nearResetBoost, 1.5);
  return clamp(0.5 + num(cfg.gain, 1) * gap);
}

/** Minimum over the active windows; 0.5 when none can be paced. */
export function pace(windows: QuotaWindowStatus[], now: Date, cfg: PacingConfig = {}): PacingResult {
  const kinds = Array.isArray(cfg.kinds) ? cfg.kinds : WINDOW_PACING_KINDS;
  let best: PacingResult | undefined;
  for (const w of windows) {
    if (!kinds.includes(w.kind)) continue;
    const s = pacingScore(w, now, cfg);
    if (s === null || (best && s >= best.score)) continue;
    const len = windowSeconds(w)!;
    best = {
      score: s, window: w.window, expected: +(1 - (Date.parse(w.resetsAt!) - now.getTime()) / 1000 / len).toFixed(4), used: +clamp(w.used / w.limit).toFixed(4),
      quota_source: w.origin, ...(w.stale ? { stale: true } : {}),
    };
  }
  return best ?? { score: 0.5 };
}

export const windowPacingPolicy: PolicyFn = async ({ candidates, config }) => {
  const now = new Date();
  const byConnection = new Map<string, Promise<QuotaWindowStatus[]>>();
  const windowsOf = (id: string) => {
    if (!byConnection.has(id)) byConnection.set(id, getConnectionQuotaWindows(id, now).catch(() => []));
    return byConnection.get(id)!;
  };
  const routing = await Promise.all(candidates.map(async c => {
    const connectionId = (c.model as { connectionId?: string }).connectionId;
    const r = connectionId ? pace(await windowsOf(connectionId), now, config) : { score: 0.5 };
    const { score, ...rest } = r;
    return { model: c.model.id, point: score, ...rest };
  }));
  return { routing };
};
