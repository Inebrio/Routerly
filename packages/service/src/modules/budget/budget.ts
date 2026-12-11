import type { ConnectionQuota, QuotaOrigin, QuotaReading, QuotaUnit, QuotaWindowStatus, Limit, LimitPeriod, SpendGroupConfig, LimitsMode, RollingUnit, ModelConfig, OrchestratorCandidateRef, RouterConfig, RouterToken, SpendGroupPace, SpendGroupSeries, SpendLimitConfig, UsageRecord } from '@routerly/shared';
import { readUsageRecords } from '../usage/usageStore.js';
import { readConfig } from '../config/loader.js';
import { defaultQuotaSources, listQuotaWindows, resolveQuotaWindow } from './quota-source.js';
import { quotaWindowKind } from '@routerly/shared';
import { groupChain, groupOfRouter, subtreeRouterIds } from './spend-groups.js';
import { applicableSpendLimits } from './spend-limits.js';
import { seriesBucket, SERIES_MAX_POINTS } from '../usage/savings.js';

// ─── Window helpers ────────────────────────────────────────────────────────────

/**
 * Start of a calendar-fixed period (resets at natural boundary: midnight UTC, Monday, 1st of month…).
 * UTC arithmetic: the same window on every host, whatever its time zone or DST (docs/concepts/budgets-and-limits.md).
 * Shared with the API's period windows (`periodWindow`), so a monthly budget and a monthly report are one window.
 */
export function startOfPeriod(period: LimitPeriod, now: Date): Date {
  const d = new Date(now);
  switch (period) {
    case 'hourly':
      d.setUTCMinutes(0, 0, 0);
      break;
    case 'daily':
      d.setUTCHours(0, 0, 0, 0);
      break;
    case 'weekly': {
      // ISO week: Monday
      const day = d.getUTCDay();
      const diff = day === 0 ? -6 : 1 - day;
      d.setUTCDate(d.getUTCDate() + diff);
      d.setUTCHours(0, 0, 0, 0);
      break;
    }
    case 'monthly':
      d.setUTCDate(1);
      d.setUTCHours(0, 0, 0, 0);
      break;
    case 'yearly':
      d.setUTCMonth(0, 1);
      d.setUTCHours(0, 0, 0, 0);
      break;
  }
  return d;
}

/** Milliseconds per rolling unit */
const ROLLING_UNIT_MS: Record<RollingUnit, number> = {
  second: 1_000,
  minute: 60_000,
  hour:   3_600_000,
  day:    86_400_000,
  week:   7 * 86_400_000,
  month:  30 * 86_400_000, // approximate
};

/**
 * Map a legacy `window` string (old Limit format) to the new LimitPeriod.
 * Allows loading configs written before the period/rolling split.
 */
function legacyWindowToPeriod(window: string | undefined): LimitPeriod {
  switch (window) {
    case 'minute': case 'hour': return 'hourly';
    case 'day':   return 'daily';
    case 'week':  return 'weekly';
    case 'month': return 'monthly';
    case 'year':  return 'yearly';
    default:      return 'daily';
  }
}

/**
 * Convert legacy BudgetThresholds to Limit[] for backward compatibility.
 */
function legacyToLimits(thresholds: { daily?: number; weekly?: number; monthly?: number } | undefined): Limit[] {
  if (!thresholds) return [];
  const limits: Limit[] = [];
  if (thresholds.daily   != null) limits.push({ metric: 'cost', windowType: 'period', period: 'daily',   value: thresholds.daily   });
  if (thresholds.weekly  != null) limits.push({ metric: 'cost', windowType: 'period', period: 'weekly',  value: thresholds.weekly  });
  if (thresholds.monthly != null) limits.push({ metric: 'cost', windowType: 'period', period: 'monthly', value: thresholds.monthly });
  return limits;
}

/**
 * A model's own limits: its `limits`, else legacy `globalThresholds`, else the limits
 * the provider catalog declares for it (each carries its `reference`).
 */
export function modelLimits(model: ModelConfig): Limit[] {
  if (model.limits?.length) return model.limits;
  const legacy = legacyToLimits(model.globalThresholds);
  return legacy.length ? legacy : (model.catalogDefaults?.limits ?? []);
}

/**
 * Resolve effective limits: prefer new `limits`, fall back to legacy `thresholds`.
 */
function resolveLimits(obj: { limits?: Limit[]; thresholds?: { daily?: number; weekly?: number; monthly?: number } } | undefined): Limit[] {
  if (!obj) return [];
  if (obj.limits && obj.limits.length > 0) return obj.limits;
  return legacyToLimits(obj.thresholds);
}

// ─── Override mode helpers ─────────────────────────────────────────────────────────────

type LevelResolution = { mode: LimitsMode; limits: Limit[] };

/**
 * Inspect a config ref (RouterModelRef or TokenModelRef) and determine
 * what limits it contributes at this level.
 * Returns null if the level has no configuration (transparent / pass-through).
 */
function resolveLevel(
  obj: { limits?: Limit[]; thresholds?: { daily?: number; weekly?: number; monthly?: number }; limitsMode?: LimitsMode } | undefined,
): LevelResolution | null {
  if (!obj) return null;
  const mode: LimitsMode = obj.limitsMode ?? 'replace';
  // 'disable' is always active even with no limits configured
  if (mode === 'disable') return { mode, limits: [] };
  const limits = resolveLimits(obj);
  // 'replace' / 'extend' only active if limits are actually configured
  if (limits.length === 0) return null;
  return { mode, limits };
}

/**
 * Merge a level's resolution with the inherited limits from the parent level.
 * - null (not configured): transparent, pass through inherited unchanged
 * - disable:  no limits apply at all (return [])
 * - replace:  only this level's limits apply (ignore inherited)
 * - extend:   union — this level's limits + inherited must ALL pass
 */
function applyResolution(level: LevelResolution | null, inherited: Limit[]): Limit[] {
  if (!level)                  return inherited;               // transparent
  if (level.mode === 'disable') return [];                     // disable all
  if (level.mode === 'extend')  return [...level.limits, ...inherited]; // stack
  return level.limits;                                         // replace
}

/** End of the calendar period that starts at `start` (next natural boundary), UTC like `startOfPeriod`. */
function endOfPeriod(period: LimitPeriod, start: Date): Date {
  const d = new Date(start);
  switch (period) {
    case 'hourly':  d.setUTCHours(d.getUTCHours() + 1); break;
    case 'daily':   d.setUTCDate(d.getUTCDate() + 1); break;
    case 'weekly':  d.setUTCDate(d.getUTCDate() + 7); break;
    case 'monthly': d.setUTCMonth(d.getUTCMonth() + 1); break;
    case 'yearly':  d.setUTCFullYear(d.getUTCFullYear() + 1); break;
  }
  return d;
}

interface LimitWindow {
  /** Records with timestamp >= start count. null = nothing counts (idle session). */
  start: Date | null;
  /** When the counter goes back to zero. null = unknown / nothing to reset. */
  resetsAt: Date | null;
  label: string;
}

/**
 * Resolve the active window of a limit. Pure. Windows: calendar `period`, `rolling`,
 * `session` (fixed duration from the first use after the previous session ended) and
 * `days` (fixed N-day periods counted from `anchorDate`, UTC arithmetic so DST-safe).
 * `records` must be the model's successful records (only used to find the session start
 * and the oldest rolling record).
 */
function windowFor(lim: Limit, records: UsageRecord[], now: Date): LimitWindow {
  if (lim.windowType === 'session') {
    const dur = (lim.sessionHours ?? 5) * 3_600_000;
    let begin: number | null = null;
    const times = records.map(r => new Date(r.timestamp).getTime()).sort((x, y) => x - y);
    for (const t of times) if (begin === null || t >= begin + dur) begin = t;
    const label = `session ${lim.sessionHours ?? 5}h`;
    if (begin === null || now.getTime() >= begin + dur) return { start: null, resetsAt: null, label };
    return { start: new Date(begin), resetsAt: new Date(begin + dur), label };
  }
  if (lim.windowType === 'days') {
    const dur = (lim.periodDays ?? 30) * 86_400_000;
    const anchor = lim.anchorDate ? new Date(lim.anchorDate).getTime() : 0;
    const k = Math.floor((now.getTime() - anchor) / dur);
    return { start: new Date(anchor + k * dur), resetsAt: new Date(anchor + (k + 1) * dur), label: `${lim.periodDays ?? 30} days` };
  }
  if (lim.windowType === 'rolling') {
    const amount = lim.rollingAmount ?? 1;
    const unit   = lim.rollingUnit   ?? 'day';
    const dur = amount * (ROLLING_UNIT_MS[unit] ?? 86_400_000);
    const start = new Date(now.getTime() - dur);
    const oldest = records.map(r => new Date(r.timestamp).getTime()).filter(t => t >= start.getTime()).sort((x, y) => x - y)[0];
    return { start, resetsAt: oldest === undefined ? null : new Date(oldest + dur), label: `rolling ${amount} ${unit}${amount !== 1 ? 's' : ''}` };
  }
  // 'period' or legacy object with `window` field
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const period = lim.period ?? legacyWindowToPeriod((lim as any).window as string | undefined);
  const start = startOfPeriod(period, now);
  return { start, resetsAt: endOfPeriod(period, start), label: period };
}

/** What one call adds to a limit: the single definition the block and the trend sum. */
export function amountOf(lim: Limit, r: UsageRecord): number {
  return lim.metric === 'cost'          ? (r.cost ?? 0) :
         lim.metric === 'calls'         ? 1 :
         lim.metric === 'input_tokens'  ? r.inputTokens :
         lim.metric === 'output_tokens' ? r.outputTokens :
         lim.metric === 'provider_units' ? (lim.unitsPerCall ?? 1) :
         /* total_tokens */               r.inputTokens + r.outputTokens;
}

function measure(lim: Limit, records: UsageRecord[], start: Date | null): number {
  if (!start) return 0;
  return records.filter(r => new Date(r.timestamp) >= start).reduce((s, r) => s + amountOf(lim, r), 0);
}

/** Scoping of a snapshot: records are pre-filtered by model; `routerId` narrows per-router limits. */
export interface SnapshotScope {
  /** Router the call belongs to: limits without `scope: 'global'` only count this router's records. */
  routerId?: string;
  /** Connection the limits belong to: enables provider-reported and declared data for limits with `providerWindow`. */
  connectionId?: string;
  /** Quota sources configured on that connection. */
  quota?: ConnectionQuota;
}

/**
 * Check whether a set of Limit rules is satisfied by usage records.
 * Returns true if all limits pass (or no limits configured).
 */
function checkLimits(limits: Limit[], records: UsageRecord[], now: Date, scope: SnapshotScope = {}): boolean {
  return snapshotLimits(limits, records, now, scope).every(s => s.remaining > 0);
}

// ─── Public API ────────────────────────────────────────────────────────────────

/** Snapshot del consumo corrente per un singolo limite */
export interface LimitSnapshot {
  metric: Limit['metric'];
  /** Descrizione leggibile della finestra (es. "daily", "rolling 7 days") */
  window: string;
  /** Valore soglia configurato */
  value: number;
  /** Consumo attuale nella finestra */
  current: number;
  /** Quota rimanente (value - current) */
  remaining: number;
  /** Quando il contatore si azzera (ISO); assente se non c'è nulla da azzerare (es. sessione inattiva) */
  resetsAt?: string;
  /** Origine del dato: 'estimated' = calcolato da Routerly sui propri registri; 'provider' = letto dal provider */
  source: 'estimated' | 'provider';
  /** Where the value really came from (header | declared | measured); present only on limits with a provider window */
  quotaSource?: QuotaOrigin;
  /** A preferred source had an expired value and a lower one answered */
  stale?: boolean;
  /** 'global' = contato su tutti i router */
  scope?: 'global';
  /** Fonte del valore del limite (catalogo provider) */
  reference?: string;
  /** Name of the spend group this limit belongs to; absent for model/router/token limits. */
  group?: string;
  /** Set on spend limits only: `user` when the limit names a user, else `model`. A group ceiling has `group` and no level. */
  level?: 'user' | 'model';
  /** Email of the user of a spend limit. */
  user?: string;
  /** Name of the model of a spend limit. */
  model?: string;
  /** The configured limit the row comes from; set by `GET /api/models/:id/limits` only (ROUT-1397). */
  limit?: Limit;
}

const METRIC_UNIT: Record<Limit['metric'], QuotaUnit> = { cost: 'usd', calls: 'requests', input_tokens: 'tokens', output_tokens: 'tokens', total_tokens: 'tokens', provider_units: 'units' };

/** Routerly's own consumption of a limit's window, as a quota reading (the last source of the chain). */
function measuredReading(lim: Limit, used: number, resetsAt: Date | null, now: Date): QuotaReading {
  return {
    window: lim.providerWindow ?? lim.metric, kind: quotaWindowKind(lim.providerWindow ?? ''), unit: METRIC_UNIT[lim.metric] ?? 'units',
    limit: lim.value, used, remaining: Math.max(0, lim.value - used), ...(resetsAt ? { resetsAt: resetsAt.toISOString() } : {}), readAt: now.toISOString(), origin: 'measured',
  };
}

/**
 * Real-quota windows of a connection, one per window key, each resolved along the source chain
 * (header, declared, measured). Measured readings come from the limits with a `providerWindow` of the
 * connection's models. This is the read API the quota-based routing policies consume.
 */
export async function getConnectionQuotaWindows(connectionId: string, now = new Date()): Promise<QuotaWindowStatus[]> {
  const conn = (await readConfig('connections')).find(c => c.id === connectionId);
  if (!conn) return [];
  const models = (await readConfig('instances')).filter(m => m.connectionId === connectionId);
  // an instance carries the same limit fields modelLimits reads (limits, catalogDefaults)
  // A `balance` limit is a floor, not an allowance: it measures nothing (ROUT-1366).
  const limited = models.flatMap(m => modelLimits(m as unknown as ModelConfig)
    .filter(l => l.providerWindow && quotaWindowKind(l.providerWindow) !== 'balance').map(l => ({ m, l })));
  const records = limited.length ? ((await readUsageRecords()) as UsageRecord[]) : [];
  const measured = new Map<string, QuotaReading>();
  for (const { m, l } of limited) {
    if (measured.has(l.providerWindow!)) continue; // ponytail: first limit per window; a window shared by models with different limits reads the first
    const recs = records.filter(r => r.modelId === m.id && r.outcome === 'success');
    const w = windowFor(l, recs, now);
    measured.set(l.providerWindow!, measuredReading(l, measure(l, recs, w.start), w.resetsAt, now));
  }
  return listQuotaWindows(defaultQuotaSources([...measured.values()]), { connectionId, ...(conn.quota ? { quota: conn.quota } : {}) }, now);
}

/**
 * A limit on `providerWindow: balance` (ROUT-1366): `value` is the money in USD to keep on the account. The snapshot
 * keeps `remaining = value - current`, with `value` = what can be spent above that floor. Only a balance in USD counts
 * (`usd` from the provider, `units` declared by the operator); an unknown balance never stops the model.
 */
function balanceSnapshot(lim: Limit, label: string, now: Date, scope: SnapshotScope): LimitSnapshot {
  const sources = defaultQuotaSources();
  const reading = resolveQuotaWindow(sources, scope, lim.providerWindow!, now);
  const known = reading && (reading.unit === 'usd' || (reading.unit === 'units' && reading.origin === 'declared')) ? reading : null;
  const base = {
    metric: lim.metric,
    ...(lim.scope === 'global' ? { scope: 'global' as const } : {}),
    ...(lim.reference ? { reference: lim.reference } : {}),
  };
  if (!known) {
    const expired = !reading && sources.some(s => s.readings(scope, now).some(r => r.window === lim.providerWindow));
    return { ...base, window: `${label} (balance unknown)`, value: lim.value, current: 0, remaining: lim.value, source: 'estimated', ...(expired ? { stale: true } : {}) };
  }
  const value = Math.max(0, +(known.limit - lim.value).toFixed(6));
  const remaining = +(known.remaining - lim.value).toFixed(6);
  return {
    ...base, window: `${label} (balance, minimum $${lim.value})`, value, current: +(value - remaining).toFixed(6), remaining,
    source: 'provider', quotaSource: known.origin, ...(known.stale ? { stale: true } : {}),
  };
}

/**
 * Per-limit window/period arithmetic, shared by `getLimitUsageSnapshot` (model,
 * token/router/global hierarchy) and `getOrchestratorCandidateLimitSnapshot`
 * (Orchestrator candidate, no hierarchy). Pure: no I/O, records are pre-filtered
 * by the caller to whatever scope applies.
 */
export function snapshotLimits(limits: Limit[], records: UsageRecord[], now: Date, scope: SnapshotScope = {}): LimitSnapshot[] {
  return limits.map(lim => {
    const recs = scope.routerId && lim.scope !== 'global' ? records.filter(r => r.routerId === scope.routerId) : records;
    const w = windowFor(lim, recs, now);
    if (lim.providerWindow && quotaWindowKind(lim.providerWindow) === 'balance') return balanceSnapshot(lim, w.label, now, scope);
    const measured = measure(lim, recs, w.start);
    const qr = lim.providerWindow
      ? resolveQuotaWindow(defaultQuotaSources([measuredReading(lim, measured, w.resetsAt, now)]), scope, lim.providerWindow, now)
      : null;
    const pq = qr && qr.origin !== 'measured' ? qr : null;
    // a provider value is a share of ITS limit, applied to the limit configured here
    const current = pq && pq.limit > 0 ? (pq.used / pq.limit) * lim.value : measured;
    const resetsAt = pq?.resetsAt ? new Date(pq.resetsAt) : w.resetsAt;
    // The ceiling the model stops at: it is what `value` reports, so every consumer of the snapshot follows it.
    const cap = lim.providerWindow && lim.providerMaxPercent ? +(lim.value * lim.providerMaxPercent / 100).toFixed(6) : lim.value;
    return {
      metric: lim.metric,
      window: lim.providerWindow && pq ? `${w.label} (${lim.providerWindow})` : w.label,
      value: cap,
      current: +current.toFixed(6),
      remaining: +(cap - current).toFixed(6),
      ...(resetsAt ? { resetsAt: resetsAt.toISOString() } : {}),
      source: pq ? 'provider' as const : 'estimated' as const,
      ...(qr ? { quotaSource: qr.origin, ...(qr.stale ? { stale: true } : {}) } : {}),
      ...(lim.scope === 'global' ? { scope: 'global' as const } : {}),
      ...(lim.reference ? { reference: lim.reference } : {}),
    };
  });
}

// ─── Trend of a window (ROUT-1394) ─────────────────────────────────────────────

/** A linear projection needs this much of the window behind it, and this many calls. */
export const PACE_MIN_ELAPSED = 0.1;
export const PACE_MIN_CALLS = 5;

export type WindowKind = 'fixed' | 'rolling' | 'session';

/** Where the current consumption lands at the end of the window. `reached` is a fact; the rest is an estimate. */
export function paceOf(i: {
  kind: WindowKind; current: number; value: number; windowStart: Date | null; windowEnd: Date | null; calls: number; now: Date;
}): SpendGroupPace {
  const { kind, current, value, windowStart: start, windowEnd: end, now } = i;
  const elapsed = kind !== 'rolling' && start && end ? now.getTime() - start.getTime() : null;
  const elapsedFraction = elapsed === null ? null : elapsed / (end!.getTime() - start!.getTime());
  const none = { elapsedFraction, projected: null, projectedFraction: null, exhaustsAt: null };
  if (value - current <= 0) return { status: 'reached', ...none };
  if (kind === 'rolling') return { status: 'unknown', reason: 'rolling_window', ...none };
  if (elapsedFraction === null) return { status: 'unknown', reason: 'no_active_session', ...none };
  if (elapsedFraction < PACE_MIN_ELAPSED || i.calls < PACE_MIN_CALLS) return { status: 'unknown', reason: 'too_little_data', ...none };
  const projected = +(current / elapsedFraction).toFixed(6);
  const over = projected > value;
  return {
    status: over ? 'over_pace' : 'on_track',
    elapsedFraction,
    projected,
    projectedFraction: +(projected / value).toFixed(6),
    exhaustsAt: over ? new Date(start!.getTime() + elapsed! * value / current).toISOString() : null,
  };
}

const BUCKET_MS = { hour: 3_600_000, day: 86_400_000 };

/**
 * Consumption of `records` over [start, until], one point per hour or day (a wider step past SERIES_MAX_POINTS).
 * Cumulative from `start`; with `rollingMs` each point is instead the sum of the window that ends there.
 */
export function seriesPoints(
  lim: Limit, records: UsageRecord[], start: Date, until: Date, spanMs: number, rollingMs?: number,
): Pick<SpendGroupSeries, 'bucket' | 'points'> {
  const bucket = seriesBucket(spanMs);
  const from = start.getTime();
  const to = Math.max(from, until.getTime());
  const steps = Math.ceil((to - from) / BUCKET_MS[bucket]);
  const step = BUCKET_MS[bucket] * Math.max(1, Math.ceil(steps / (SERIES_MAX_POINTS - 1)));
  const times: number[] = [];
  for (let t = from; t < to; t += step) times.push(t);
  times.push(to);

  const sorted = records.map(r => ({ t: Date.parse(r.timestamp), v: amountOf(lim, r) })).sort((a, b) => a.t - b.t);
  const sums = [0];
  for (const r of sorted) sums.push(sums[sums.length - 1]! + r.v);
  /** Records strictly before `t`; with `inclusive`, up to `t` included. Both bounds only move forward. */
  const cursor = (inclusive: boolean) => { let n = 0; return (t: number) => { while (n < sorted.length && (inclusive ? sorted[n]!.t <= t : sorted[n]!.t < t)) n++; return n; }; };
  const low = cursor(false), high = cursor(rollingMs !== undefined);

  const points = times.map((t, i) => {
    // The last point takes every record of the window, as the block does.
    const end = i === times.length - 1 ? sorted.length : high(t);
    const begin = low(rollingMs !== undefined ? t - rollingMs : from);
    return { at: new Date(t).toISOString(), value: +(sums[Math.max(begin, end)]! - sums[begin]!).toFixed(6) };
  });
  return { bucket, points };
}

export interface LimitTrend extends Pick<SpendGroupSeries, 'bucket' | 'points'> {
  kind: WindowKind;
  /** Null when nothing counts: idle session, or a balance limit (a floor on an account, not a consumption). */
  windowStart: Date | null;
  windowEnd: Date | null;
  /** Records in the window. */
  calls: number;
}

/** The series of one limit over its own window: same window and same sums as the block (`snapshotLimits`). */
export function limitTrend(lim: Limit, records: UsageRecord[], now: Date): LimitTrend {
  const kind: WindowKind = lim.windowType === 'rolling' ? 'rolling' : lim.windowType === 'session' ? 'session' : 'fixed';
  const w = windowFor(lim, records, now);
  if (!w.start || (lim.providerWindow && quotaWindowKind(lim.providerWindow) === 'balance')) {
    return { kind, windowStart: null, windowEnd: null, calls: 0, bucket: 'hour', points: [] };
  }
  const inWindow = records.filter(r => new Date(r.timestamp) >= w.start!);
  const rollingMs = kind === 'rolling' ? now.getTime() - w.start.getTime() : undefined;
  const windowEnd = kind === 'rolling' ? now : w.resetsAt!;
  const series = seriesPoints(lim, rollingMs === undefined ? inWindow : records, w.start, now, windowEnd.getTime() - w.start.getTime(), rollingMs);
  // The last figure is the block's own sum, in its own order: no rounding drift between the two.
  const last = series.points[series.points.length - 1]!;
  last.value = +measure(lim, records, w.start).toFixed(6);
  return { kind, windowStart: w.start, windowEnd, calls: inWindow.length, ...series };
}

/** Current consumption of one group's limits: the successful usage of its routers and of every descendant group's. */
export function snapshotSpendGroup(groups: SpendGroupConfig[], group: SpendGroupConfig, records: UsageRecord[], now: Date): LimitSnapshot[] {
  const routers = subtreeRouterIds(groups, group.id);
  const relevant = records.filter(r => r.outcome === 'success' && routers.has(r.routerId));
  return snapshotLimits(group.limits, relevant, now).map(s => ({ ...s, group: group.name }));
}

/**
 * Limits of the spend groups a router falls under (its own group and every ancestor).
 * Models do not matter: a group caps the whole spend. [] when the router is in no group.
 */
export async function getSpendGroupSnapshots(routerId: string): Promise<LimitSnapshot[]> {
  const groups: SpendGroupConfig[] = await readConfig('spendGroups');
  const own = groupOfRouter(groups, routerId);
  if (!own) return [];
  const chain = groupChain(groups, own).filter(g => g.limits.length > 0);
  if (!chain.length) return [];
  const records = (await readUsageRecords()) as UsageRecord[];
  const now = new Date();
  return chain.flatMap(g => snapshotSpendGroup(groups, g, records, now));
}

/**
 * Limits on the token's user and on this model (spend limits), each over the calls it names: the user's, the model's,
 * the group subtree's, all combined. [] when none applies, and then the usage log is not read.
 */
async function getSpendLimitSnapshots(model: ModelConfig, routerId: string, token?: RouterToken): Promise<LimitSnapshot[]> {
  const configured = await readConfig('spendLimits');
  if (!configured.length) return [];
  const groups: SpendGroupConfig[] = await readConfig('spendGroups');
  const own = groupOfRouter(groups, routerId);
  const groupIds = own ? groupChain(groups, own).map(g => g.id) : [];
  let applicable = applicableSpendLimits(configured, { userId: token?.userId, modelId: model.id, groupIds });
  // a deleted user's token still carries the id: its limits stay, but hold nothing
  const email = applicable.some(l => l.userId) ? (await readConfig('users')).find(u => u.id === token?.userId)?.email : undefined;
  applicable = applicable.filter(l => !l.userId || email !== undefined);
  if (!applicable.length) return [];

  const records = (await readUsageRecords()) as UsageRecord[];
  const now = new Date();
  return applicable.flatMap(l => {
    const names = {
      level: l.userId ? 'user' as const : 'model' as const,
      ...(l.userId ? { user: email! } : {}),
      ...(l.modelId ? { model: model.name } : {}),
      ...(l.spendGroupId ? { group: groups.find(g => g.id === l.spendGroupId)!.name } : {}),
    };
    return snapshotSpendLimit(groups, l, records, now).map(s => ({ ...s, ...names }));
  });
}

/** Current consumption of one spend limit: the successful calls of the user, model and group subtree it names. */
export function snapshotSpendLimit(groups: SpendGroupConfig[], limit: SpendLimitConfig, records: UsageRecord[], now: Date): LimitSnapshot[] {
  const routers = limit.spendGroupId ? subtreeRouterIds(groups, limit.spendGroupId) : null;
  const relevant = records.filter(r => r.outcome === 'success'
    && (!limit.userId || r.userId === limit.userId)
    && (!limit.modelId || r.modelId === limit.modelId)
    && (!routers || routers.has(r.routerId)));
  return snapshotLimits(limit.limits, relevant, now);
}

async function spendGroupViolations(routerId: string): Promise<LimitSnapshot[]> {
  return (await getSpendGroupSnapshots(routerId)).filter(s => s.remaining <= 0);
}

/**
 * A dedicated model of the router's rule for accessory requests (ROUT-1221) need not be a target: it has no router-level
 * limits, and the model's own limits, the token's and the spend groups still apply to it.
 */
function isDedicatedAuxiliary(router: RouterConfig, modelId: string): boolean {
  const rule = router.auxiliaryRequests;
  return rule?.enabled === true && rule.serveWith === 'models' && (rule.modelIds ?? []).includes(modelId);
}

/**
 * Restituisce lo snapshot dei consumi correnti per tutti i limiti effettivi
 * del modello, rispettando la gerarchia token > router > global.
 * Se non ci sono limiti configurati, restituisce [].
 */
export async function getLimitUsageSnapshot(
  model: ModelConfig,
  router: RouterConfig,
  token?: RouterToken,
): Promise<LimitSnapshot[]> {
  const routerModelRef = router.models.find((m: { modelId: string }) => m.modelId === model.id);
  if (!routerModelRef && !isDedicatedAuxiliary(router, model.id)) return [];

  const tokenModelRef = token?.models?.find((m: { modelId: string }) => m.modelId === model.id);
  const globalLimits  = modelLimits(model);

  const routerResolution = resolveLevel(routerModelRef);
  const tokenResolution   = resolveLevel(tokenModelRef);

  const afterRouter = applyResolution(routerResolution, globalLimits);
  const limits       = applyResolution(tokenResolution, afterRouter);

  const spend = await getSpendLimitSnapshots(model, router.id, token);
  if (!limits.length) return spend;

  const records = await readUsageRecords();
  const now = new Date();

  const relevant = (records as UsageRecord[]).filter(
    r => r.modelId === model.id && r.outcome === 'success',
  );

  return [...snapshotLimits(limits, relevant, now, { routerId: router.id, ...(await quotaScope(model, limits)) }), ...spend];
}

/** Connection and quota sources a snapshot needs, read only when a limit names a provider window. */
async function quotaScope(model: ModelConfig, limits: Limit[]): Promise<Pick<SnapshotScope, 'connectionId' | 'quota'>> {
  const connectionId = (model as { connectionId?: string }).connectionId;
  if (!connectionId || !limits.some(l => l.providerWindow)) return {};
  const conn = (await readConfig('connections')).find(c => c.id === connectionId);
  return { connectionId, ...(conn?.quota ? { quota: conn.quota } : {}) };
}

/**
 * Quota status of a model's own limits across ALL routers: a provider quota
 * (subscription window, monthly allowance) is shared by every router, so usage is
 * not scoped per router. Values are Routerly estimates from its own usage records.
 */
export async function getModelLimitStatus(model: ModelConfig, limits = modelLimits(model), usage?: UsageRecord[]): Promise<LimitSnapshot[]> {
  if (!limits.length) return [];
  const records = usage ?? (await readUsageRecords()) as UsageRecord[];
  return snapshotLimits(limits, records.filter(r => r.modelId === model.id && r.outcome === 'success'), new Date(), await quotaScope(model, limits));
}

/**
 * Returns true if a model can be used for routing/internal calls,
 * checking the spend groups, the spend limits and the model's global limits against usage for the given router.
 */
export async function isAllowedForRoutingModel(
  model: ModelConfig,
  routerId: string,
  token?: RouterToken,
): Promise<boolean> {
  if ((await spendGroupViolations(routerId)).length) return false;
  if ((await getSpendLimitSnapshots(model, routerId, token)).some(s => s.remaining <= 0)) return false;
  const limits = modelLimits(model);

  if (!limits.length) return true;

  const records = await readUsageRecords();
  const now = new Date();

  const relevant = (records as UsageRecord[]).filter(
    r => r.modelId === model.id && r.outcome === 'success',
  );

  return checkLimits(limits, relevant, now, { routerId, ...(await quotaScope(model, limits)) });
}

/**
 * Returns true if a model can be used without exceeding any limit.
 * Priority: token-level > router-level > global model limits.
 */
export async function isAllowed(
  model: ModelConfig,
  router: RouterConfig,
  token?: RouterToken,
): Promise<boolean> {
  const routerModelRef = router.models.find((m: { modelId: string }) => m.modelId === model.id);
  if (!routerModelRef && !isDedicatedAuxiliary(router, model.id)) return false;
  if ((await spendGroupViolations(router.id)).length) return false;
  if ((await getSpendLimitSnapshots(model, router.id, token)).some(s => s.remaining <= 0)) return false;

  // Build effective limits applying mode: replace | extend | disable
  const tokenModelRef = token?.models?.find((m: { modelId: string }) => m.modelId === model.id);
  const globalLimits  = modelLimits(model);

  const routerResolution = resolveLevel(routerModelRef);
  const tokenResolution   = resolveLevel(tokenModelRef);

  // Apply from global → router → token
  const afterRouter = applyResolution(routerResolution, globalLimits);
  const limits       = applyResolution(tokenResolution, afterRouter);

  if (!limits.length) return true;

  const records = await readUsageRecords();
  const now = new Date();

  const relevant = (records as UsageRecord[]).filter(
    r => r.modelId === model.id && r.outcome === 'success',
  );

  return checkLimits(limits, relevant, now, { routerId: router.id, ...(await quotaScope(model, limits)) });
}

/**
 * Returns true if an Orchestrator can still forward to a given candidate Router without
 * exceeding that candidate's own configured limit (AC6) — the Orchestrator's own budget,
 * entirely separate from the candidate Router's own independent limit (`isAllowed`, checked
 * on the model inside that Router's own routing, untouched by this).
 *
 * Same `Limit` machinery as `isAllowed`, but with no tier to inherit from: an
 * `OrchestratorCandidateRef` has no token/global level above it (unlike a router-model ref),
 * so an unset `limits` simply means "no limit at this candidate" — always allowed.
 */
export async function isOrchestratorCandidateAllowed(
  orchestratorId: string,
  candidate: OrchestratorCandidateRef,
): Promise<boolean> {
  const limits = candidate.limits ?? [];
  if (!limits.length) return true;

  const records = await readUsageRecords();
  const now = new Date();

  const relevant = (records as UsageRecord[]).filter(
    r => r.orchestratorId === orchestratorId && r.routerId === candidate.routerId && r.outcome === 'success',
  );

  return checkLimits(limits, relevant, now);
}

/**
 * Snapshot of the current headroom for an Orchestrator candidate's own configured
 * limits — the soft-scoring counterpart to `isOrchestratorCandidateAllowed`'s hard
 * gate, used by the `budget-remaining` Orchestrator signal. Same scoping as that
 * gate (`orchestratorId` + `routerId`, `outcome === 'success'`); no `limits`
 * configured on the candidate returns `[]`, same "no limit configured" contract
 * as `getLimitUsageSnapshot`.
 */
export async function getOrchestratorCandidateLimitSnapshot(
  orchestratorId: string,
  candidate: OrchestratorCandidateRef,
): Promise<LimitSnapshot[]> {
  const limits = candidate.limits ?? [];
  if (!limits.length) return [];

  const records = await readUsageRecords();
  const now = new Date();

  const relevant = (records as UsageRecord[]).filter(
    r => r.orchestratorId === orchestratorId && r.routerId === candidate.routerId && r.outcome === 'success',
  );

  return snapshotLimits(limits, relevant, now);
}

/**
 * Returns the limits that are currently exceeded for a model in a router.
 * Returns [] if the model is within all limits (i.e. it is allowed).
 */
export async function getViolatedLimits(
  model: ModelConfig,
  router: RouterConfig,
  token?: RouterToken,
): Promise<LimitSnapshot[]> {
  const snapshots = await getLimitUsageSnapshot(model, router, token);
  return [...snapshots.filter(s => s.remaining <= 0), ...await spendGroupViolations(router.id)];
}

