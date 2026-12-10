import type { ConnectionQuota, ProviderQuotaReadConfig, QuotaOrigin, QuotaReading, QuotaWindowStatus } from '@routerly/shared';
import { quotaWindowKind } from '@routerly/shared';
import { getProviderQuota, getProviderRead } from './provider-quota.js';

/**
 * Real-quota sources of a provider connection (ROUT-570).
 *
 * A source is optional and replaceable: it answers, for a connection, with the readings of every
 * window it knows (session, day, week, month, rolling). The chain asks the sources in order of
 * trust (provider, header, declared, measured); a reading past its `validUntil` is skipped and the
 * next source answers, with `stale: true` so the trace can say so. Between provider and header, both
 * valid, the most recent one wins. Pure: `now` and the config are inputs.
 */

/** What a source needs to know about the connection. */
export interface QuotaContext {
  connectionId?: string;
  quota?: ConnectionQuota;
}

export interface ProviderQuotaSource {
  readonly origin: QuotaOrigin;
  /** Every window this source reports for the connection, expired ones included (`validUntil` tells). */
  readings(ctx: QuotaContext, now: Date): QuotaReading[];
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Floor of `intervalSec`, and the shortest time between two forced reads (ROUT-1369). */
export const PROVIDER_MIN_INTERVAL_SEC = 30;
export const providerIntervalSec = (config: ProviderQuotaReadConfig | undefined) => config?.intervalSec ?? 60;

export const providerMaxAgeSec = (config: ProviderQuotaReadConfig | undefined) => config?.maxAgeSec ?? Math.max(3 * providerIntervalSec(config), 180);

/** The provider's own endpoint, read on a timer (`provider-read.ts`, ROUT-1362). Off unless `quota.provider.enabled`. */
export const providerQuotaSource: ProviderQuotaSource = {
  origin: 'provider',
  readings({ connectionId, quota }) {
    if (!connectionId || quota?.provider?.enabled !== true) return [];
    const read = getProviderRead(connectionId);
    if (!read) return [];
    const maxAgeSec = providerMaxAgeSec(quota.provider);
    return [...read.windows].map(([window, q]) => ({
      window, kind: quotaWindowKind(window), unit: q.unit, limit: q.limit, used: q.used,
      remaining: Math.max(0, q.limit - q.used), ...(q.resetsAt !== undefined ? { resetsAt: iso(q.resetsAt) } : {}),
      readAt: iso(read.readAt), validUntil: iso(Math.min(q.resetsAt ?? Infinity, read.readAt + maxAgeSec * 1000)), origin: 'provider' as const,
      ...(q.derived ? { limitDerived: true } : {}),
    }));
  },
};

/** Limit headers of the provider's responses, kept in memory per connection. Off with `quota.header === false`. */
export const headerQuotaSource: ProviderQuotaSource = {
  origin: 'header',
  readings({ connectionId, quota }) {
    if (!connectionId || quota?.header === false) return [];
    return [...getProviderQuota(connectionId)].map(([window, q]) => {
      const until = Math.min(q.resetsAt.getTime(), quota?.headerMaxAgeSec !== undefined ? q.readAt + quota.headerMaxAgeSec * 1000 : Infinity);
      return {
        window, kind: quotaWindowKind(window), unit: q.unit, limit: q.limit, used: q.used,
        remaining: Math.max(0, q.limit - q.used), resetsAt: q.resetsAt.toISOString(), readAt: iso(q.readAt), validUntil: iso(until), origin: 'header' as const,
      };
    });
  },
};

/** Values the operator typed in from the provider's own page; valid for `ttlSec` (default 24 h) and never past the reset. */
export const declaredQuotaSource: ProviderQuotaSource = {
  origin: 'declared',
  readings({ quota }) {
    return (quota?.declared ?? []).flatMap(d => {
      const limit = d.unit === 'percent' ? 100 : d.limit;
      if (!limit || limit <= 0) return [];
      const until = Math.min(Date.parse(d.declaredAt) + (d.ttlSec ?? 86_400) * 1000, d.resetsAt ? Date.parse(d.resetsAt) : Infinity);
      return [{
        window: d.window, kind: quotaWindowKind(d.window), unit: d.unit === 'percent' ? 'percent' as const : 'units' as const, limit, used: d.used,
        remaining: Math.max(0, limit - d.used), ...(d.resetsAt ? { resetsAt: d.resetsAt } : {}), readAt: d.declaredAt, validUntil: iso(until), origin: 'declared' as const,
      }];
    });
  },
};

/** Routerly's own consumption: the caller computes the readings from its usage records. Never expires. */
export function measuredQuotaSource(readings: QuotaReading[]): ProviderQuotaSource {
  return { origin: 'measured', readings: () => readings };
}

/** Sources in order of trust. */
export function defaultQuotaSources(measured: QuotaReading[] = []): ProviderQuotaSource[] {
  return [providerQuotaSource, headerQuotaSource, declaredQuotaSource, measuredQuotaSource(measured)];
}

/**
 * First valid reading of `window` along the chain; `stale` when a preferred source's value had expired. null = no source has the window.
 * One exception to the order: a header reading newer than a still valid provider read answers instead of it (ROUT-1377),
 * so that a read of a minute ago does not reopen a model the last response has just filled up.
 */
export function resolveQuotaWindow(sources: ProviderQuotaSource[], ctx: QuotaContext, window: string, now: Date): QuotaWindowStatus | null {
  let stale = false;
  let pick: QuotaReading | undefined;
  for (const src of sources) {
    // Once a value is picked, only the headers can still replace it.
    if (pick && src.origin !== 'header') break;
    const r = src.readings(ctx, now).find(x => x.window === window);
    if (!r) continue;
    if (r.validUntil !== undefined && Date.parse(r.validUntil) <= now.getTime()) {
      stale ||= !pick;
      continue;
    }
    if (!pick || Date.parse(r.readAt) > Date.parse(pick.readAt)) pick = r;
    if (src.origin !== 'provider') break;
  }
  return pick ? { ...pick, stale } : null;
}

/** Every window any source knows, each resolved along the chain. Windows with no valid reading are left out. */
export function listQuotaWindows(sources: ProviderQuotaSource[], ctx: QuotaContext, now: Date): QuotaWindowStatus[] {
  const keys = new Set(sources.flatMap(s => s.readings(ctx, now).map(r => r.window)));
  return [...keys].sort().flatMap(k => resolveQuotaWindow(sources, ctx, k, now) ?? []);
}
