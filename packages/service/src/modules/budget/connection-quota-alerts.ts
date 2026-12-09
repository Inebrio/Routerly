import type { ConnectionQuota, ModelConfig, NotificationSeverity, ResilienceFault } from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { emitEvent } from '../notifications/emitter.js';
import type { ProviderQuota } from './provider-quota.js';

/**
 * Quota alerts of a connection (ROUT-1294): the single owner of `budget.quota_threshold_reached`,
 * `budget.quota_exhausted` and `budget.quota_reset` raised by a connection's subscription windows,
 * at the thresholds the operator set in `quota.alertAt`. Absent or empty = no event from the connection.
 * Model limits keep their own alerts (`checkModelQuotaAlerts`, reverse-proxy/execute.ts).
 *
 * Fed by the places that see the provider's quota: `recordProviderQuota` (limit headers, every lane; off with
 * `quota.header: false`), `recordProviderRead` (the provider's endpoint, on with `quota.provider.enabled`,
 * ROUT-1362) and `recordFault` (a pause the provider declared). Both readings feed the same window: the previous
 * one is the latest of the sources that are on, and a reading of an older period than that is ignored. Only the subscription windows in percent
 * (`unified-5h`, `unified-7d`, `unified-7d_<family>`): per-minute API limits refill all the time.
 *
 * - Threshold: a reading crosses s when start < s <= now, start being the previous reading of the same
 *   period (reset within 60 s) or 0. One alert per threshold and period; several crossed at once = one
 *   alert with the highest. The previous reading survives a restart (`data/provider-limits.json`).
 * - Exhausted: a provider-declared pause of a known window, once per window and period.
 * - Reset: after an alert of a period, at its reset time (timer) or at the first reading of the next
 *   period, whichever comes first, once.
 *
 * Details are numbers, ids and the connection label: no content, no credential.
 */

/** Two resets closer than this are the same period: the provider's reset moves by a few seconds between answers. */
export const SAME_PERIOD_MS = 60_000;
/** Longest delay a timer takes; a farther reset is announced by the first reading of the next period. */
const MAX_TIMER_MS = 2 ** 31 - 1;

interface Period {
  resetsAt: number;
  fired: Set<number>;
  exhausted: boolean;
  /** The reset of this period was announced. */
  done: boolean;
  timer?: NodeJS.Timeout;
  modelId?: string;
}

/** Per `connectionId\nwindow`: the period last seen and what was announced in it. */
const periods = new Map<string, Period>();
/** Evaluations run one at a time, in arrival order: concurrent answers cannot announce the same thing twice. */
let queue: Promise<void> = Promise.resolve();

const keyOf = (connectionId: string, window: string) => `${connectionId}\n${window}`;
const near = (a: number, b: number) => Math.abs(a - b) <= SAME_PERIOD_MS;
/** Percentage of a reading, rid of float noise (0.85 * 100 = 85.00000000000001). */
const pctOf = (q: ProviderQuota) => Math.round((q.used / q.limit) * 100 * 1e6) / 1e6;
const isSubscriptionWindow = (window: string, q: ProviderQuota) => q.unit === 'percent' && window.startsWith('unified-');

function enqueue(task: () => Promise<void>): void {
  queue = queue.then(task).catch(err => console.warn('[budget] connection quota alert failed:', (err as Error).message));
}

interface Target { connectionId: string; connectionLabel: string; providerId: string; alertAt: number[] }

export type QuotaFeed = 'header' | 'provider';

/** The sources of the connection's windows the operator has on. */
const feedsOf = (quota: ConnectionQuota | undefined): Record<QuotaFeed, boolean> =>
  ({ header: quota?.header !== false, provider: quota?.provider?.enabled === true });

/**
 * The connection with its thresholds, sorted; undefined when it has none (nothing to announce) or when no
 * source is on: the windows are not read, so nothing alerts.
 */
async function target(connectionId: string): Promise<Target | undefined> {
  const c = (await readConfig('connections')).find(x => x.id === connectionId);
  const alertAt = [...(c?.quota?.alertAt ?? [])].sort((a, b) => a - b);
  const on = feedsOf(c?.quota);
  return c && alertAt.length && (on.header || on.provider) ? { connectionId, connectionLabel: c.label, providerId: c.providerId, alertAt } : undefined;
}

/** The reading of the later period; within one period, the one read last. */
function latest(a: ProviderQuota | undefined, b: ProviderQuota | undefined): ProviderQuota | undefined {
  if (!a || !b) return a ?? b;
  if (near(a.resetsAt.getTime(), b.resetsAt.getTime())) return a.readAt >= b.readAt ? a : b;
  return a.resetsAt > b.resetsAt ? a : b;
}

/** Sends without waiting: state is marked before, so a slow channel never holds back the next evaluation. `modelId` only for a family window. */
function emit(t: Target, event: string, severity: NotificationSeverity, window: string, extra: Record<string, unknown>, modelId?: string): void {
  emitEvent(event, severity, {
    connectionId: t.connectionId, connectionLabel: t.connectionLabel, providerId: t.providerId, window,
    ...extra, source: 'provider', ...(modelId ? { modelId } : {}),
  }).catch(err => console.warn('[budget] connection quota alert not sent:', (err as Error).message));
}

function stop(p: Period | undefined): void {
  if (p?.timer) clearTimeout(p.timer);
}

/** Arms the reset announcement of a period that had an alert, at its reset time. */
function arm(connectionId: string, window: string, p: Period): void {
  if (p.timer) return;
  const delay = p.resetsAt - Date.now();
  if (delay <= 0 || delay > MAX_TIMER_MS) return;
  p.timer = setTimeout(() => enqueue(async () => {
    delete p.timer;
    if (periods.get(keyOf(connectionId, window)) !== p || p.done) return;
    p.done = true;
    const t = await target(connectionId);
    if (t) emit(t, 'budget.quota_reset', 'info', window, { resetsAt: new Date(p.resetsAt).toISOString() }, p.modelId);
  }), delay);
  p.timer.unref?.();
}

function openPeriod(key: string, resetsAt: number, modelId?: string): Period {
  stop(periods.get(key));
  const p: Period = { resetsAt, fired: new Set(), exhausted: false, done: false, ...(modelId !== undefined ? { modelId } : {}) };
  periods.set(key, p);
  return p;
}

/** `prev` is the reading of the same source that `next` replaces, `other` the one the other source holds. */
export interface QuotaChange { window: string; prev: ProviderQuota | undefined; next: ProviderQuota; other?: ProviderQuota | undefined }

/** New readings of a connection (`recordProviderQuota` for the headers, `recordProviderRead` for the endpoint). */
export function onQuotaReadings(connectionId: string, changes: QuotaChange[], feed: QuotaFeed = 'header'): void {
  const relevant = changes.filter(c => isSubscriptionWindow(c.window, c.next));
  if (!relevant.length) return;
  enqueue(async () => {
    const on = feedsOf((await readConfig('connections')).find(x => x.id === connectionId)?.quota);
    const otherOn = on[feed === 'header' ? 'provider' : 'header'];
    // A source that is off says nothing while the other one is on; with both off the periods are still remembered.
    if (!on[feed] && otherOn) return;
    const t = on[feed] ? await target(connectionId) : undefined;
    for (const { window, next, ...change } of relevant) {
      const key = keyOf(connectionId, window);
      const nextReset = next.resetsAt.getTime();
      const prev = latest(change.prev, otherOn ? change.other : undefined);
      // A source lagging behind the other one: announcing from its old period would announce the reset twice.
      if (prev && prev.resetsAt.getTime() - nextReset > SAME_PERIOD_MS) continue;
      const prevReset = prev?.resetsAt.getTime();
      const seen = periods.get(key);
      const unseen = !seen || !near(seen.resetsAt, nextReset);
      if (!t) {
        // Remember the period seen without thresholds: thresholds added later in it give no alert and no reset for it.
        if (unseen) openPeriod(key, nextReset, next.modelId);
        continue;
      }
      if (prev && prevReset !== undefined && nextReset - prevReset > SAME_PERIOD_MS) {
        // A new period: announce the reset of the previous one when it had an alert and the timer did not already.
        // shortcut: which resets were announced is kept in memory; a restart between a timer reset and the next reading announces it again. Persist it with the limits file if that shows up.
        const old = seen && near(seen.resetsAt, prevReset) ? seen : undefined;
        // A period this process saw counts only the alerts it sent; one known only from the limits file (restart) falls back to its last reading.
        const alerted = old ? !old.done && (old.fired.size > 0 || old.exhausted) : pctOf(prev) >= t.alertAt[0]!;
        if (old) old.done = true;
        if (alerted) emit(t, 'budget.quota_reset', 'info', window, { resetsAt: new Date(prevReset).toISOString() }, next.modelId);
      }
      const start = prev && prevReset !== undefined && near(prevReset, nextReset) ? pctOf(prev) : 0;
      const p = unseen || seen.done ? openPeriod(key, nextReset, next.modelId) : seen;
      if (unseen && start > 0) {
        // A period in progress known only from the limits file (restart): the thresholds its saved reading passed were announced before, so its reset still is.
        for (const s of t.alertAt) if (s <= start) p.fired.add(s);
        if (p.fired.size) arm(connectionId, window, p);
      }
      const now = pctOf(next);
      const crossed = t.alertAt.filter(s => start < s && s <= now && !p.fired.has(s));
      if (!crossed.length) continue;
      for (const s of crossed) p.fired.add(s);
      arm(connectionId, window, p);
      emit(t, 'budget.quota_threshold_reached', 'warning', window, {
        pct: Math.round(now), threshold: crossed.at(-1), resetsAt: next.resetsAt.toISOString(),
      }, next.modelId);
    }
  });
}

/** A pause the provider declared for a known window (called by `recordFault`): the window is exhausted. A doubling 429 is not. */
export function onProviderLimitPause(model: ModelConfig, fault: ResilienceFault): void {
  const connectionId = (model as { connectionId?: string }).connectionId;
  if (!connectionId) return;
  for (const f of [fault, fault.modelPause]) {
    if (f?.origin !== 'provider' || !f.window || f.resetAt === undefined) continue;
    const { window, resetAt } = f;
    // A family window pauses the model (scope model, or the model pause next to a connection one); `five_hour` names a connection window.
    const familyModel = f === fault.modelPause || fault.scope === 'model' ? model.id : undefined;
    enqueue(async () => {
      const t = await target(connectionId);
      if (!t) return;
      const key = keyOf(connectionId, window);
      let p = periods.get(key);
      if (!p || !near(p.resetsAt, resetAt)) p = openPeriod(key, resetAt, familyModel);
      if (p.exhausted || p.done) return;
      p.exhausted = true;
      if (familyModel) p.modelId ??= familyModel;
      arm(connectionId, window, p);
      emit(t, 'budget.quota_exhausted', 'critical', window, { pct: 100, resetsAt: new Date(p.resetsAt).toISOString() }, familyModel);
    });
  }
}

/** A deleted connection takes its pending announcements with it. */
export function forgetConnectionQuotaAlerts(connectionId: string): void {
  for (const [key, p] of periods) if (key.startsWith(`${connectionId}\n`)) { stop(p); periods.delete(key); }
}

/** Resolves when every queued evaluation ran (tests, shutdown). */
export function flushConnectionQuotaAlerts(): Promise<void> {
  return queue;
}

/** Test helper. */
export function resetConnectionQuotaAlerts(): void {
  for (const p of periods.values()) stop(p);
  periods.clear();
}
