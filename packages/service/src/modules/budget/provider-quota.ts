import type { ConnectionQuota, QuotaOrigin } from '@routerly/shared';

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
 * over until the next response). Source order and expiry: `resolveQuota`.
 */

export interface ProviderQuota {
  /** Share of the window already used, 0..1 */
  utilization: number;
  /** When the provider resets the window */
  resetsAt: Date;
  /** When Routerly read it (epoch ms) */
  readAt: number;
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
      if (Number.isFinite(u) && r) out.set(m[1]!, { utilization: Math.max(0, u), resetsAt: r, readAt: now });
      continue;
    }
    m = /^anthropic-ratelimit-([a-z-]+)-limit$/.exec(key) ?? /^x-ratelimit-limit-([a-z-]+)$/.exec(key);
    if (m) {
      const k = m[1]!;
      const anth = key.startsWith('anthropic-');
      const limit = Number(h(key));
      const remaining = Number(anth ? h(`anthropic-ratelimit-${k}-remaining`) : h(`x-ratelimit-remaining-${k}`));
      const r = parseReset(anth ? h(`anthropic-ratelimit-${k}-reset`) : h(`x-ratelimit-reset-${k}`), now);
      if (limit > 0 && Number.isFinite(remaining) && r) out.set(k, { utilization: Math.max(0, 1 - remaining / limit), resetsAt: r, readAt: now });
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

/** Result of the source chain for one window. `reading` null = fall back to Routerly's own measure. */
export interface QuotaResolution {
  reading: { origin: 'header' | 'declared'; utilization: number; resetsAt?: Date } | null;
  /** Origin actually used. */
  origin: QuotaOrigin;
  /** A preferred source had a value that is no longer valid, so a lower one answered. */
  stale: boolean;
}

/**
 * Source chain: header, then operator-declared, then measured (the caller's own records).
 * A source is skipped when absent or past its validity; if it was present but expired the
 * answer is `stale`. Pure: `now` and the config are inputs.
 */
export function resolveQuota(connectionId: string | undefined, window: string, quota: ConnectionQuota | undefined, now: Date): QuotaResolution {
  let stale = false;
  const hq = connectionId && quota?.header !== false ? store.get(connectionId)?.get(window) : undefined;
  if (hq) {
    const aged = quota?.headerMaxAgeSec !== undefined && now.getTime() - hq.readAt > quota.headerMaxAgeSec * 1000;
    if (hq.resetsAt > now && !aged) return { reading: { origin: 'header', utilization: hq.utilization, resetsAt: hq.resetsAt }, origin: 'header', stale };
    stale = true;
  }
  const d = quota?.declared?.find(w => w.window === window);
  if (d) {
    const until = Math.min(
      Date.parse(d.declaredAt) + (d.ttlSec ?? 86_400) * 1000,
      d.resetsAt ? Date.parse(d.resetsAt) : Infinity,
    );
    const lim = d.unit === 'percent' ? 100 : d.limit;
    if (now.getTime() < until && lim && lim > 0) {
      return { reading: { origin: 'declared', utilization: Math.max(0, d.used / lim), ...(d.resetsAt ? { resetsAt: new Date(d.resetsAt) } : {}) }, origin: 'declared', stale };
    }
    stale = true;
  }
  return { reading: null, origin: 'measured', stale };
}

/** Test helper. */
export function clearProviderQuota(): void {
  store.clear();
}
