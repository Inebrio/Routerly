import type { QuotaUnit, UsageQuotaReading } from '@routerly/shared';

/**
 * Quota data reported by the provider itself, read from the response headers of
 * every call. Only numbers and timestamps are kept: no request content, no
 * header that carries a credential.
 *
 * Recognised header families (a window key is what a `Limit.providerWindow` names):
 *  - Anthropic subscription: `anthropic-ratelimit-unified-<w>-utilization` (0..1)
 *    and `anthropic-ratelimit-unified-<w>-reset` (unix seconds) -> key `unified-<w>`
 *    (e.g. `unified-5h`, `unified-7d`).
 *  - Anthropic API: `anthropic-ratelimit-<k>-limit|remaining|reset` (RFC 3339) -> key `<k>`
 *    (e.g. `requests`, `tokens`, `input-tokens`).
 *  - OpenAI-compatible: `x-ratelimit-limit|remaining|reset-<k>` (reset as `1m30s`) -> key `<k>`.
 *
 * In memory per connection, lost on restart (the declared value or the measure takes
 * over until the next response). Source order and expiry: `quota-source.ts`.
 */

export interface ProviderQuota {
  unit: QuotaUnit;
  limit: number;
  used: number;
  /** When the provider resets the window */
  resetsAt: Date;
  /** When Routerly read it (epoch ms) */
  readAt: number;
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
    let m = /^anthropic-ratelimit-(unified-[a-z0-9]+)-utilization$/.exec(key);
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

/** Record the quota windows found in a provider response for a connection. */
export function recordProviderQuota(connectionId: string, headers: Record<string, string>): void {
  const parsed = parseProviderQuotaHeaders(headers);
  if (!parsed.size) return;
  const cur = store.get(connectionId) ?? new Map<string, ProviderQuota>();
  for (const [k, v] of parsed) cur.set(k, v);
  store.set(connectionId, cur);
}

/** Quota windows of a response's headers, recorded for its connection (verbatim lanes, which do not go through the SDK). */
export function recordQuotaFromHeaders(connectionId: string | undefined, headers: Headers): void {
  if (connectionId) recordProviderQuota(connectionId, Object.fromEntries(headers.entries()));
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

/** Test helper. */
export function clearProviderQuota(): void {
  store.clear();
}
