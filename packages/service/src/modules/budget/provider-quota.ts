import type { ModelConfig, QuotaReading, QuotaUnit, ResilienceFault, UsageQuotaReading } from '@routerly/shared';
import { forgetConnectionQuotaAlerts, onQuotaReadings, SAME_PERIOD_MS, type QuotaChange } from './connection-quota-alerts.js';
import { clearThrottle, forgetThrottle } from './quota-throttle-state.js';

/**
 * Quota data reported by the provider itself, read from the response headers of
 * every call. Only numbers and timestamps are kept: no request content, no
 * header that carries a credential.
 *
 * Recognised header families (a window key is what a `Limit.providerWindow` names):
 *  - Anthropic subscription: `anthropic-ratelimit-unified-<w>-utilization` (0..1)
 *    and `anthropic-ratelimit-unified-<w>-reset` (unix seconds) -> key `unified-<w>`
 *    (e.g. `unified-5h`, `unified-7d`; `unified-7d_opus` is a window of one model family).
 *  - Anthropic API: `anthropic-ratelimit-<k>-limit|remaining|reset` (RFC 3339) -> key `<k>`
 *    (e.g. `requests`, `tokens`, `input-tokens`).
 *  - OpenAI-compatible: `x-ratelimit-limit|remaining|reset-<k>` (reset as `1m30s`) -> key `<k>`.
 *
 * In memory per connection, saved to `data/provider-limits.json` and read back at start
 * (`resilience/limits-file.ts`, ROUT-1092). Source order and expiry: `quota-source.ts`.
 */

export interface ProviderQuota {
  unit: QuotaUnit;
  limit: number;
  used: number;
  /** When the provider resets the window */
  resetsAt: Date;
  /** When Routerly read it (epoch ms) */
  readAt: number;
  /** Family windows only (`unified-7d_opus`): the Routerly model whose call returned the reading (ROUT-1199). */
  modelId?: string;
}

/** Unit of an API header key: `requests`, `tokens`/`input-tokens`/..., anything else is provider units. */
function unitOf(key: string): QuotaUnit {
  return key === 'requests' ? 'requests' : key.endsWith('tokens') ? 'tokens' : 'units';
}

/** Header readings per connection (a provider quota belongs to the account, not to a model). */
const store = new Map<string, Map<string, ProviderQuota>>();

/** `1m30s`, `6m0s`, `250ms`, `2h` -> milliseconds; null if not a duration. */
function parseDuration(v: string): number | null {
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let total = 0, matched = '';
  for (const m of v.matchAll(re)) {
    const n = Number(m[1]);
    total += m[2] === 'h' ? n * 3_600_000 : m[2] === 'm' ? n * 60_000 : m[2] === 's' ? n * 1000 : n;
    matched += m[0];
  }
  return matched && matched === v.trim() ? total : null;
}

function parseReset(v: string | undefined, now: number): Date | null {
  if (!v) return null;
  if (/^\d+(\.\d+)?$/.test(v)) return new Date(Number(v) * 1000);       // unix seconds
  const dur = parseDuration(v);
  if (dur !== null) return new Date(now + dur);
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t);
}

/** Pure: extract every recognised quota window from a header map (keys lower-case). */
export function parseProviderQuotaHeaders(headers: Record<string, string>, now = Date.now()): Map<string, ProviderQuota> {
  const out = new Map<string, ProviderQuota>();
  const h = (k: string) => headers[k];
  for (const key of Object.keys(headers)) {
    let m = /^anthropic-ratelimit-(unified-[a-z0-9]+(?:_[a-z0-9]+)*)-utilization$/.exec(key);
    if (m) {
      const u = Number(h(key));
      const r = parseReset(h(`anthropic-ratelimit-${m[1]}-reset`), now);
      if (Number.isFinite(u) && r) out.set(m[1]!, { unit: 'percent', limit: 100, used: Math.max(0, u) * 100, resetsAt: r, readAt: now });
      continue;
    }
    m = /^anthropic-ratelimit-([a-z-]+)-limit$/.exec(key) ?? /^x-ratelimit-limit-([a-z-]+)$/.exec(key);
    if (m) {
      const k = m[1]!;
      const anth = key.startsWith('anthropic-');
      const limit = Number(h(key));
      const remaining = Number(anth ? h(`anthropic-ratelimit-${k}-remaining`) : h(`x-ratelimit-remaining-${k}`));
      const r = parseReset(anth ? h(`anthropic-ratelimit-${k}-reset`) : h(`x-ratelimit-reset-${k}`), now);
      if (limit > 0 && Number.isFinite(remaining) && r) out.set(k, { unit: unitOf(k), limit, used: Math.max(0, limit - remaining), resetsAt: r, readAt: now });
    }
  }
  return out;
}

/** Record the quota windows found in a provider response for a connection; `modelId` marks who produced a family window. */
export function recordProviderQuota(connectionId: string, headers: Record<string, string>, modelId?: string, now = Date.now()): void {
  const parsed = parseProviderQuotaHeaders(headers, now);
  if (!parsed.size) return;
  const cur = store.get(connectionId) ?? new Map<string, ProviderQuota>();
  const changes: QuotaChange[] = [];
  for (const [k, v] of parsed) {
    const next = modelId !== undefined && k.includes('_') ? { ...v, modelId } : v;
    changes.push({ window: k, prev: cur.get(k), next, other: asQuota(reads.get(connectionId), k) });
    cur.set(k, next);
  }
  store.set(connectionId, cur);
  // The connection's threshold alerts (ROUT-1294) compare each reading with the one it replaced.
  onQuotaReadings(connectionId, changes);
}

/** Quota windows of a response's headers, recorded for its connection (verbatim lanes, which do not go through the SDK). */
export function recordQuotaFromHeaders(connectionId: string | undefined, headers: Headers, modelId?: string): void {
  if (connectionId) recordProviderQuota(connectionId, Object.fromEntries(headers.entries()), modelId);
}

/** Header readings of a connection (empty when none was recorded). */
export function getProviderQuota(connectionId: string): ReadonlyMap<string, ProviderQuota> {
  return store.get(connectionId) ?? new Map();
}

/**
 * The windows a connection's provider reported since `sinceMs` (epoch ms): the readings of the call
 * that just finished (ROUT-1102). Empty when that call carried no quota header.
 */
export function quotaReadSince(connectionId: string, sinceMs: number): UsageQuotaReading[] {
  const out: UsageQuotaReading[] = [];
  for (const [window, q] of getProviderQuota(connectionId)) {
    if (q.readAt < sinceMs) continue;
    out.push({ window, unit: q.unit, used: q.used, limit: q.limit, resetsAt: q.resetsAt.toISOString(), readAt: new Date(q.readAt).toISOString() });
  }
  return out;
}

// ─── Reads of the provider's own endpoint (ROUT-1362) ───────────────────────

/** Every unit a window can have, to check what comes from a reader or the limits file. */
export const QUOTA_UNITS: readonly QuotaUnit[] = ['percent', 'requests', 'tokens', 'usd', 'units'];

/**
 * One window as a reader returns it: Routerly stamps the origin and the times, a reader cannot declare them.
 * A prepaid balance gives `remaining` instead of `used`; without a `limit` the ceiling is derived (ROUT-1366).
 */
export type ReaderReading = Pick<QuotaReading, 'window' | 'unit' | 'resetsAt'> & ({ limit: number; used: number } | { remaining: number; limit?: number });

export interface ProviderReadWindow { unit: QuotaUnit; limit: number; used: number; resetsAt?: number; derived?: true }
/** One point of a window's series, for pacing over time. */
export interface QuotaSample { at: number; used: number; resetsAt?: number }
export interface ProviderRead {
  /** When Routerly read it (epoch ms) */
  readAt: number;
  windows: Map<string, ProviderReadWindow>;
  history: Map<string, QuotaSample[]>;
}

const SAMPLE_SLOT_MS = 300_000;
/** 7 days of one sample per slot, rounded up. */
const MAX_SAMPLES = 2100;
export const DEFAULT_HISTORY_HOURS = 168;

/** Last successful read per connection: one read replaces every window of the previous one. */
const reads = new Map<string, ProviderRead>();
/** Bumped on every forget: a read that was running when it happened is discarded. */
const generations = new Map<string, number>();

/** Whether two readings of a window belong to the same period. */
const samePeriod = (a: number | undefined, b: number | undefined) =>
  a === undefined || b === undefined ? a === b : Math.abs(a - b) <= SAME_PERIOD_MS;

/** A window of a provider read in the shape of a header reading, for the threshold alerts; they need the reset. */
function asQuota(read: ProviderRead | undefined, window: string): ProviderQuota | undefined {
  const w = read?.windows.get(window);
  return w?.resetsAt === undefined ? undefined : { unit: w.unit, limit: w.limit, used: w.used, resetsAt: new Date(w.resetsAt), readAt: read!.readAt };
}

/** `limit`/`used` of a reading. A derived ceiling is the last one until the balance rises above it (a top-up). */
function amounts(r: ReaderReading, before: ProviderReadWindow | undefined): Pick<ProviderReadWindow, 'limit' | 'used' | 'derived'> {
  if (!('remaining' in r)) return { limit: r.limit, used: r.used };
  const previous = before?.derived ? before : undefined;
  const limit = r.limit ?? (previous && r.remaining <= +(previous.limit - previous.used).toFixed(6) ? previous.limit : r.remaining);
  return { limit, used: Math.max(0, +(limit - r.remaining).toFixed(6)), ...(r.limit === undefined ? { derived: true as const } : {}) };
}

export function recordProviderRead(connectionId: string, readings: ReaderReading[], historyHours = DEFAULT_HISTORY_HOURS, now = Date.now()): void {
  const before = reads.get(connectionId);
  const history = before?.history ?? new Map<string, QuotaSample[]>();
  const windows = new Map<string, ProviderReadWindow>();
  for (const r of readings) {
    const w: ProviderReadWindow = { unit: r.unit, ...amounts(r, before?.windows.get(r.window)), ...(r.resetsAt !== undefined ? { resetsAt: Date.parse(r.resetsAt) } : {}) };
    windows.set(r.window, w);
    const series = history.get(r.window) ?? [];
    const last = series.at(-1);
    // One sample per slot: the last one is updated, except across a reset.
    if (last && Math.floor(last.at / SAMPLE_SLOT_MS) === Math.floor(now / SAMPLE_SLOT_MS) && samePeriod(last.resetsAt, w.resetsAt)) series.pop();
    series.push({ at: now, used: w.used, ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}) });
    history.set(r.window, series);
  }
  for (const [window, series] of history) {
    const kept = series.filter(s => s.at >= now - historyHours * 3_600_000).slice(-MAX_SAMPLES);
    if (kept.length) history.set(window, kept);
    else history.delete(window);
  }
  const read: ProviderRead = { readAt: now, windows, history };
  reads.set(connectionId, read);
  const changes: QuotaChange[] = [...windows.keys()].flatMap(window => {
    const next = asQuota(read, window);
    return next ? [{ window, prev: asQuota(before, window), next, other: store.get(connectionId)?.get(window) }] : [];
  });
  onQuotaReadings(connectionId, changes, 'provider');
}

export function getProviderRead(connectionId: string): Readonly<ProviderRead> | undefined {
  return reads.get(connectionId);
}

export function quotaSamples(connectionId: string, window: string): readonly QuotaSample[] {
  return reads.get(connectionId)?.history.get(window) ?? [];
}

export function allProviderReads(): ReadonlyMap<string, ProviderRead> {
  return reads;
}

/** Puts back a read from the limits file at start; a newer one already in memory stays. */
export function restoreProviderRead(connectionId: string, read: ProviderRead): void {
  if ((reads.get(connectionId)?.readAt ?? -Infinity) < read.readAt) reads.set(connectionId, read);
}

export const providerReadGeneration = (connectionId: string): number => generations.get(connectionId) ?? 0;

/** The read and its series belong to one account: turned off, deleted or changed credentials drop them. */
export function forgetProviderRead(connectionId: string): void {
  reads.delete(connectionId);
  generations.set(connectionId, providerReadGeneration(connectionId) + 1);
}

// ─── Pause until the provider restores (ROUT-1199) ───────────────────────────

/** Longest pause a provider reset can set: a malformed or far-future reset never parks a connection for good. */
const MAX_PAUSE_MS = 8 * 86_400_000;

/** `-reset` header as epoch ms: unix seconds (decimals allowed) or RFC 3339. Anything else, and anything not in the future, is undefined. */
function futureResetMs(v: string | undefined, now: number): number | undefined {
  if (!v) return undefined;
  const t = /^\d+(\.\d+)?$/.test(v) ? Number(v) * 1000 : /^\d{4}-\d\d-\d\dT/.test(v) ? Date.parse(v) : NaN;
  return Number.isFinite(t) && t > now ? Math.min(t, now + MAX_PAUSE_MS) : undefined;
}

interface Stop { window: string; resetAt: number }

/** The farthest reset of a level: the account stays stopped until every rejected window of that level restores. */
const farthest = (stops: Stop[]): Stop | undefined => stops.reduce<Stop | undefined>((a, s) => (!a || s.resetAt > a.resetAt ? s : a), undefined);

/** What `withQuotaPause` needs of a called model: its connection, its id, and the connection's header opt-out (derived `quotaHeader`). */
export function pauseContext(model: ModelConfig): { connectionId: string | undefined; modelId: string; quotaHeader?: false } {
  const m = model as ModelConfig & { connectionId?: string; quotaHeader?: false };
  return { connectionId: m.connectionId, modelId: m.id, ...(m.quotaHeader === false ? { quotaHeader: false as const } : {}) };
}

/**
 * The end of a rate-limit / quota pause as the provider declared it, the only reader of the quota headers:
 * a window rejected (`-<w>-status=rejected` with `-<w>-reset`, or the overall `unified-status`/`unified-reset`),
 * else the last reading of the connection at 100% with a reset still ahead.
 * The level comes from the window NAME: `unified-5h`/`unified-7d`/overall = connection, `unified-7d_opus` = the called model.
 * With `quotaHeader === false` the connection opted out of the header source: nothing here, retry-after and doubling stay.
 * Never throws: on any error the fault is returned as it came.
 */
export function withQuotaPause(
  fault: ResilienceFault,
  headers: Record<string, string> | undefined,
  ctx: { connectionId: string | undefined; modelId: string; quotaHeader?: false },
  now = Date.now(),
): ResilienceFault {
  if ((fault.category !== 'rate-limit' && fault.category !== 'quota') || ctx.quotaHeader === false) return fault;
  try {
    const h: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers ?? {})) if (typeof v === 'string') h[k.toLowerCase()] = v;
    const conn: Stop[] = [];
    const model: Stop[] = [];
    for (const [k, v] of Object.entries(h)) {
      const m = /^anthropic-ratelimit-(unified-[a-z0-9]+(?:_[a-z0-9]+)*)-status$/.exec(k);
      if (!m || v !== 'rejected') continue;
      const resetAt = futureResetMs(h[`anthropic-ratelimit-${m[1]}-reset`], now);
      if (resetAt !== undefined) (m[1]!.includes('_') ? model : conn).push({ window: m[1]!, resetAt });
    }
    const overall = h['anthropic-ratelimit-unified-status'] === 'rejected' ? futureResetMs(h['anthropic-ratelimit-unified-reset'], now) : undefined;
    // The representative claim only names the window of an overall stop: it never decides one.
    if (overall !== undefined) conn.push({ window: h['anthropic-ratelimit-unified-representative-claim'] || 'unified', resetAt: overall });

    if (!conn.length && !model.length) {
      // Last known reading at 100% with a reset ahead: a connection window stops the connection; a family window only the model that produced it.
      for (const [window, q] of ctx.connectionId ? getProviderQuota(ctx.connectionId) : []) {
        const resetAt = q.resetsAt.getTime();
        if (q.unit !== 'percent' || q.used < q.limit || resetAt <= now || !window.startsWith('unified-')) continue;
        if (!window.includes('_')) conn.push({ window, resetAt: Math.min(resetAt, now + MAX_PAUSE_MS) });
        else if (q.modelId === ctx.modelId) model.push({ window, resetAt: Math.min(resetAt, now + MAX_PAUSE_MS) });
      }
    }
    const c = farthest(conn);
    const mo = farthest(model);
    if (!c && !mo) return fault;
    const pause = (s: Stop): ResilienceFault => ({ ...fault, resetAt: s.resetAt, reason: 'provider-limit', window: s.window, origin: 'provider' });
    if (c) {
      const out = pause(c);
      if (mo) { const { retryAfterMs: _r, ...rest } = pause(mo); out.modelPause = rest; }
      return out;
    }
    return { ...pause(mo!), scope: 'model' };
  } catch {
    return fault;
  }
}

/** Every reading per connection, for the limits file. */
export function allProviderQuota(): ReadonlyMap<string, ReadonlyMap<string, ProviderQuota>> {
  return store;
}

/** Puts back a reading read from the limits file at start. */
export function restoreProviderQuota(connectionId: string, window: string, q: ProviderQuota): void {
  const cur = store.get(connectionId) ?? new Map<string, ProviderQuota>();
  cur.set(window, q);
  store.set(connectionId, cur);
}

/** A deleted connection takes its readings with it. */
export function forgetProviderQuota(connectionId: string): void {
  store.delete(connectionId);
  forgetProviderRead(connectionId);
  forgetThrottle(connectionId);
  forgetConnectionQuotaAlerts(connectionId);
}

/** Test helper. */
export function clearProviderQuota(): void {
  store.clear();
  reads.clear();
  clearThrottle();
}
