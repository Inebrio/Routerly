import { createHash } from 'node:crypto';
import type { QuotaWindowStatus } from '@routerly/shared';
import type { PolicyFn } from './types.js';
import { getConnectionQuotaWindows } from '../../budget/budget.js';
import { quotaSamples } from '../../budget/provider-quota.js';
import { getThrottle, putThrottle } from '../../budget/quota-throttle-state.js';
import { assessWindow, capFor, holdStep, throttleSettings, type ThrottleSettings } from './quota-throttle-math.js';

/**
 * Policy: quota-throttle (ROUT-1373)
 *
 * Grants each window of the model's connection a share of the requests: all of them while consumption
 * and pace are safe, fewer and fewer as they get close to the cap, none at the cap. The tightest
 * window wins. A request that is not admitted sees the model demoted (last choice, never excluded:
 * the hard stop stays the limit with `providerWindow`). Reductions apply at once, rises only after
 * `holdUp` (`quota-throttle-state.ts`).
 *
 * It never votes: every candidate is `unscored`, with the reason and the numbers in `detail`. Missing,
 * stale or incoherent data give no judgement. Config contract: quotaThrottleConfigIssues in shared.
 */

type Detail = Record<string, string | number | boolean>;
interface Verdict { reason: string; grant: number; detail?: Detail }

/** How long an unchanged entry waits before its last use is written again (it only drives pruning). */
const SEEN_REFRESH_MS = 3_600_000;

const round = (n: number) => +n.toFixed(4);
const hash = (s: string) => createHash('sha256').update(s).digest();

/** Routers with the same effective settings share the memory of a connection. */
const settingsKeyOf = (s: ThrottleSettings) => hash(JSON.stringify({ ...s, invalid: false })).toString('hex').slice(0, 12);
const stateKey = (window: string, settingsKey: string) => `${window}|${settingsKey}`;
const assess = (connectionId: string, w: QuotaWindowStatus, at: Date, s: ThrottleSettings) =>
  assessWindow(w, w.origin === 'provider' ? quotaSamples(connectionId, w.window) : [], at, s);

/** Judges every considered window of a connection and keeps the most severe, updating the hysteresis of each. */
function judge(connectionId: string, windows: QuotaWindowStatus[], at: Date, s: ThrottleSettings, settingsKey: string): Verdict {
  let worst: Verdict | undefined;
  let skipped: Verdict | undefined;
  for (const w of windows) {
    if (!s.kinds.includes(w.kind)) continue;
    const a = assess(connectionId, w, at, s);
    const about = { window: w.window, kind: w.kind, quota_source: w.origin, stale: w.stale };
    if (typeof a === 'string') {
      skipped ??= { reason: a, grant: 1, detail: about };
      continue;
    }
    const key = stateKey(w.window, settingsKey);
    const prev = getThrottle(connectionId, key);
    const step = holdStep(prev, a.grant, at.getTime(), Date.parse(w.resetsAt!), s.holdUp);
    if (step.next) putThrottle(connectionId, key, step.next);
    else if (prev && at.getTime() - prev.seenAt > SEEN_REFRESH_MS) putThrottle(connectionId, key, { ...prev, seenAt: at.getTime() });
    // Equal grants (a held window among them): name the one closest to its cap.
    if (worst && (step.grant > worst.grant || (step.grant === worst.grant && a.ratio <= (worst.detail!.ratio as number)))) continue;
    worst = {
      reason: step.grant < 1 ? 'throttled' : 'within_pace',
      grant: step.grant,
      detail: {
        ...about, used: round(a.used), cap: a.cap, base: round(a.base), ratio: round(a.ratio),
        ...(a.rateRatio !== undefined ? { rate_ratio: round(a.rateRatio) } : {}),
        grant: step.grant, throttled: step.grant < 1, held: step.held, hours_left: round(a.hoursLeft),
      },
    };
  }
  return worst ?? skipped ?? { reason: 'no_usable_window', grant: 1 };
}

/**
 * The windows of a connection with what the policy would apply to each (ROUT-1397). Read only: it never
 * writes the hysteresis, so looking at it changes no later grant. A window of a kind the settings do not
 * consider carries nothing; one with no judgement (stale, no reset, just opened) carries the cap alone.
 */
export function withThrottle(connectionId: string, windows: QuotaWindowStatus[], config: unknown, at: Date): QuotaWindowStatus[] {
  const s = throttleSettings(config);
  const settingsKey = settingsKeyOf(s);
  return windows.map(w => {
    if (!s.kinds.includes(w.kind)) return w;
    const a = assess(connectionId, w, at, s);
    if (typeof a === 'string') return { ...w, throttle: { cap: capFor(w.kind, at, s) } };
    const { grant } = holdStep(getThrottle(connectionId, stateKey(w.window, settingsKey)), a.grant, at.getTime(), Date.parse(w.resetsAt!), s.holdUp);
    const pace = a.allowedPerHour === undefined ? {} : {
      pacePerHour: round(a.allowedPerHour),
      // Where that pace leads within the next hour (or by the reset, when it comes sooner).
      paceMark: round(Math.min(a.cap, a.used + a.allowedPerHour * Math.min(1, a.hoursLeft))),
    };
    return { ...w, throttle: { cap: a.cap, grant, ...pace } };
  });
}

export const quotaThrottlePolicy: PolicyFn = async ({ candidates, config, traceId, log, at = new Date() }) => {
  const s = throttleSettings(config);
  if (s.invalid) log?.warn({ config }, 'quota-throttle: saved config is not valid, defaults used for the invalid fields');
  const settingsKey = settingsKeyOf(s);

  const verdicts = new Map<string, Promise<Verdict>>();
  const verdictOf = (connectionId: string): Promise<Verdict> => {
    if (!verdicts.has(connectionId)) {
      verdicts.set(connectionId, getConnectionQuotaWindows(connectionId, at)
        .then(windows => (windows.length === 0 ? { reason: 'no_data', grant: 1 } : judge(connectionId, windows, at, s, settingsKey)))
        .catch(err => {
          log?.warn({ connectionId, err: err instanceof Error ? err.message : String(err) }, 'quota-throttle: quota read failed');
          return { reason: 'read_error', grant: 1 };
        }));
    }
    return verdicts.get(connectionId)!;
  };

  const rows = await Promise.all(candidates.map(async c => {
    const model = c.model.id;
    const connectionId = (c.model as { connectionId?: string }).connectionId;
    const v = connectionId ? await verdictOf(connectionId) : { reason: 'no_connection', grant: 1 };
    // Deterministic share, no randomness and no counter: the request's own id picks its place in 0..1.
    // Without one (route preview) only a closed window demotes.
    const admitted = traceId ? hash(`${traceId}|${model}`).readUInt32BE(0) / 2 ** 32 < v.grant : v.grant > 0;
    const detail: Detail | undefined = v.detail && {
      ...v.detail,
      ...(v.detail.grant !== undefined ? { admitted } : {}),
      ...(s.invalid ? { config_invalid: true } : {}),
    };
    return { admitted, entry: { model, reason: v.reason, ...(detail ? { detail } : {}) } };
  }));

  const demotes = rows.filter(r => !r.admitted).map(r => r.entry.model);
  return { routing: [], unscored: rows.map(r => r.entry), ...(demotes.length ? { demotes } : {}) };
};
