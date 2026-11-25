import type { PolicyFn, PolicyRoutingEntry } from './types.js';
import type { QuotaWindowKind, QuotaWindowStatus } from '@routerly/shared';
import { WINDOW_PACING_DEFAULTS, windowPacingConfigIssues } from '@routerly/shared';
import { getConnectionQuotaWindows } from '../../budget/budget.js';

/**
 * Policy: window-pacing (ROUT-572)
 *
 * Compares, for every window of the model's connection, the consumed share with the expected pace
 * (elapsed time / window length). Under pace the score rises above 0.5 (quota that would be lost at
 * reset, more so when the reset is near); over pace it falls below 0.5 (do not exhaust the window
 * before reset). The candidate's score is the minimum over its windows. Never excludes.
 *
 * A candidate without any usable window is NOT scored (`unscored` with the reason): the policy says
 * nothing about it, so missing data is neither a penalty nor a bonus. Quota values come from
 * getConnectionQuotaWindows (ROUT-570); quota_source/stale of the tightest window go in `detail`.
 * Config contract: windowPacingConfigIssues in shared (defaults for absent or invalid fields).
 */
const KIND_SEC: Partial<Record<QuotaWindowKind, number>> = { session: 5 * 3600, daily: 86400, weekly: 7 * 86400, monthly: 30 * 86400 };
const UNIT_SEC: Record<string, number> = { h: 3600, d: 86400 };

/** Length of a window in seconds: a key ending in `5h`/`7d` wins, else the kind's default; unknown (rolling without suffix) = undefined. */
export function windowSeconds(w: Pick<QuotaWindowStatus, 'window' | 'kind'>): number | undefined {
  const m = /(\d+)([hd])$/.exec(w.window);
  return m ? Number(m[1]) * UNIT_SEC[m[2]!]! : KIND_SEC[w.kind];
}

export interface PacingConfig { kinds?: unknown; gain?: unknown; nearReset?: unknown; nearResetBoost?: unknown; minElapsed?: unknown }
export interface PacingSettings { kinds: readonly QuotaWindowKind[]; gain: number; nearReset: number; nearResetBoost: number; minElapsed: number; invalid: boolean }

/** Effective settings: each absent or invalid field takes its default; `invalid` tells the saved config was not valid. */
export function pacingSettings(config: PacingConfig | undefined): PacingSettings {
  const issues = windowPacingConfigIssues(config);
  const bad = new Set(issues.map(i => i.path.replace(/\[\d+\]$/, '')));
  const c = (config && typeof config === 'object' && !Array.isArray(config) ? config : {}) as Record<string, unknown>;
  const pick = <K extends 'gain' | 'nearReset' | 'nearResetBoost' | 'minElapsed'>(k: K): number => (c[k] !== undefined && !bad.has(k) ? (c[k] as number) : WINDOW_PACING_DEFAULTS[k]);
  return {
    kinds: Array.isArray(c.kinds) && !bad.has('kinds') ? (c.kinds as QuotaWindowKind[]) : WINDOW_PACING_DEFAULTS.kinds,
    gain: pick('gain'), nearReset: pick('nearReset'), nearResetBoost: pick('nearResetBoost'), minElapsed: pick('minElapsed'),
    invalid: issues.length > 0,
  };
}

const clamp = (x: number) => Math.max(0, Math.min(1, x));

export type SkipReason = 'no_reset' | 'no_limit' | 'inconsistent' | 'too_early' | 'unknown_length';
export interface WindowPace { score: number; expected: number; used: number }

/** Pace of one window, or the reason it cannot be paced. */
export function pacingScore(w: QuotaWindowStatus, now: Date, cfg: PacingSettings = pacingSettings(undefined)): WindowPace | SkipReason {
  const len = windowSeconds(w);
  if (!len) return 'unknown_length';
  if (!w.resetsAt) return 'no_reset';
  if (!(w.limit > 0)) return 'no_limit';
  const left = (Date.parse(w.resetsAt) - now.getTime()) / 1000;
  if (!Number.isFinite(left) || left <= 0 || left > len) return 'inconsistent'; // reset passed or a reading that does not fit the window
  const expected = 1 - left / len;
  if (expected < cfg.minElapsed) return 'too_early';
  const used = clamp(w.used / w.limit);
  let gap = expected - used;
  if (gap > 0 && left / len <= cfg.nearReset) gap *= cfg.nearResetBoost;
  return { score: clamp(0.5 + cfg.gain * gap), expected, used };
}

export interface PacingResult extends WindowPace { window: string; kind: QuotaWindowKind; quota_source: QuotaWindowStatus['origin']; stale: boolean }

/** Minimum over the considered windows (the first wins a tie); null when none can be paced. */
export function pace(windows: QuotaWindowStatus[], now: Date, cfg: PacingSettings = pacingSettings(undefined)): PacingResult | null {
  let best: PacingResult | null = null;
  for (const w of windows) {
    if (!cfg.kinds.includes(w.kind)) continue;
    const r = pacingScore(w, now, cfg);
    if (typeof r === 'string' || (best && r.score >= best.score)) continue;
    best = { ...r, window: w.window, kind: w.kind, quota_source: w.origin, stale: w.stale };
  }
  return best;
}

const round = (n: number) => +n.toFixed(4);

export const windowPacingPolicy: PolicyFn = async ({ candidates, config, log }) => {
  const now = new Date();
  const cfg = pacingSettings(config);
  if (cfg.invalid) log?.warn({ config }, 'window-pacing: saved config is not valid, defaults used for the invalid fields');
  const byConnection = new Map<string, Promise<QuotaWindowStatus[] | null>>();
  const windowsOf = (id: string) => {
    if (!byConnection.has(id)) byConnection.set(id, getConnectionQuotaWindows(id, now).catch(err => {
      log?.warn({ connectionId: id, err: err instanceof Error ? err.message : String(err) }, 'window-pacing: quota read failed');
      return null;
    }));
    return byConnection.get(id)!;
  };
  const routing: PolicyRoutingEntry[] = [];
  const unscored: { model: string; reason: string }[] = [];
  await Promise.all(candidates.map(async c => {
    const model = c.model.id;
    const connectionId = (c.model as { connectionId?: string }).connectionId;
    if (!connectionId) return void unscored.push({ model, reason: 'no_connection' });
    const windows = await windowsOf(connectionId);
    if (windows === null) return void unscored.push({ model, reason: 'read_error' });
    if (windows.length === 0) return void unscored.push({ model, reason: 'no_data' });
    const r = pace(windows, now, cfg);
    if (!r) return void unscored.push({ model, reason: 'no_usable_window' });
    routing.push({
      model, point: r.score,
      detail: { window: r.window, kind: r.kind, expected: round(r.expected), used: round(r.used), quota_source: r.quota_source, stale: r.stale, ...(cfg.invalid ? { config_invalid: true } : {}) },
    });
  }));
  // Promise.all resolves in any order: keep the candidates' order in the output.
  const order = new Map(candidates.map((c, i) => [c.model.id, i]));
  routing.sort((a, b) => order.get(a.model)! - order.get(b.model)!);
  unscored.sort((a, b) => order.get(a.model)! - order.get(b.model)!);
  return { routing, ...(unscored.length > 0 ? { unscored } : {}) };
};
