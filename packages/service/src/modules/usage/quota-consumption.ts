/**
 * Token consumption on quota models (ROUT-1062): a read model over the usage records, with the token
 * sums of /api/usage (`addTokens`). A record does not store its connection: it is classified when read,
 * modelId → instance → connection → `isQuotaModel`, so a change of `quotaBased` reclassifies the history.
 */
import type {
  ModelInstance, ProviderConnection, QuotaAlertStatus, QuotaConsumptionResponse, QuotaConsumptionRow, RouterConfig, TokenTotals, UsageRecord,
} from '@routerly/shared';
import { isQuotaModel } from '@routerly/shared';
import { startOfPeriod } from '../budget/budget.js';
import { addTokens, emptyTokenTotals, namesConfiguredModel } from './timeline.js';

export const HOUR_MS = 3_600_000;

export interface QuotaConfig {
  instances: ModelInstance[];
  connections: ProviderConnection[];
  routers: RouterConfig[];
}

export interface ClassifiedRecords {
  /** Calls served by a quota model. */
  quota: UsageRecord[];
  /** Calls whose model or connection no longer exists: not knowable, never counted as zero. */
  unclassified: UsageRecord[];
}

/** Splits the records that used a connection; pay-per-use calls and traffic that used none are left out. */
export function classifyQuotaRecords(records: UsageRecord[], config: QuotaConfig): ClassifiedRecords {
  const instances = new Map(config.instances.map(i => [i.id, i]));
  const connections = new Map(config.connections.map(c => [c.id, c]));
  const passthrough = new Set(config.routers.filter(r => r.kind === 'passthrough').map(r => r.id));
  const out: ClassifiedRecords = { quota: [], unclassified: [] };
  for (const r of records) {
    const resolved = namesConfiguredModel(r);
    // An unresolved record of a passthrough router carries the client's own model string: no connection was used.
    if (!resolved && passthrough.has(r.routerId)) continue;
    // Legacy records may carry `model` instead of `modelId` (ROUT-461).
    const instance = instances.get(r.modelId ?? (r as { model?: string }).model ?? 'unknown');
    if (!instance) {
      if (resolved) out.unclassified.push(r);
      continue;
    }
    const connection = connections.get(instance.connectionId);
    if (!connection) out.unclassified.push(r);
    else if (isQuotaModel(connection)) out.quota.push(withMeasuredTokens(r));
  }
  return out;
}

/**
 * A call that failed or timed out after reaching the provider may have drawn on the quota, but its record
 * carries no token count: the 0 tokens are a placeholder, not a measure. It is marked `tokensUnknown`, so the
 * sums leave it out and count it in `unknownTokenCalls`. `blocked` and `budget_exceeded` never reached the
 * provider: their zero is true.
 */
export function withMeasuredTokens(r: UsageRecord): UsageRecord {
  const failedUpstream = r.outcome === 'error' || r.outcome === 'timeout';
  const reported = (r.inputTokens ?? 0) + (r.outputTokens ?? 0) > 0;
  return failedUpstream && !reported && !r.tokensUnknown ? { ...r, tokensUnknown: true } : r;
}

export function tokenTotals(records: UsageRecord[]): TokenTotals {
  const totals = emptyTokenTotals();
  for (const r of records) addTokens(totals, r);
  return totals;
}

export const hourOf = (at: Date): Date => startOfPeriod('hourly', at);

/** One row per UTC hour, router and router token, most recent hour first. */
export function quotaConsumptionRows(records: UsageRecord[]): QuotaConsumptionRow[] {
  const rows = new Map<string, QuotaConsumptionRow>();
  for (const r of records) {
    const hour = hourOf(new Date(r.timestamp)).toISOString();
    const tokenId = r.tokenId ?? null;
    const key = JSON.stringify([hour, r.routerId, tokenId]);
    let row = rows.get(key);
    if (!row) {
      row = { hour, routerId: r.routerId, tokenId, ...emptyTokenTotals() };
      rows.set(key, row);
    }
    addTokens(row, r);
  }
  return [...rows.values()].sort((a, b) =>
    b.hour.localeCompare(a.hour) || a.routerId.localeCompare(b.routerId) || (a.tokenId ?? '').localeCompare(b.tokenId ?? ''));
}

export type RouterWithAlert = RouterConfig & Required<Pick<RouterConfig, 'quotaConsumptionAlert'>>;

/** Routers of kind `router` that have an alert configured, enabled or not. */
export function routersWithAlert(routers: RouterConfig[]): RouterWithAlert[] {
  return routers.filter((r): r is RouterWithAlert => (r.kind ?? 'router') === 'router' && r.quotaConsumptionAlert !== undefined);
}

/** State of a router's alert for the UTC hour that starts at `hour`. Compared consumption: input + output tokens. */
export function quotaAlertStatus(router: RouterWithAlert, hour: Date, records: ClassifiedRecords): QuotaAlertStatus {
  const end = hour.getTime() + HOUR_MS;
  const inHour = (r: UsageRecord) => {
    const at = Date.parse(r.timestamp);
    return r.routerId === router.id && at >= hour.getTime() && at < end;
  };
  const totals = tokenTotals(records.quota.filter(inHour));
  const unclassifiedCalls = records.unclassified.filter(inHour).length;
  // Prompt cache reads and writes are already part of the input: not added twice.
  const measured = totals.inputTokens + totals.outputTokens;
  const nothingMeasured = totals.calls + unclassifiedCalls > 0 && totals.calls === totals.unknownTokenCalls;
  const { tokensPerHour } = router.quotaConsumptionAlert;
  const enabled = router.quotaConsumptionAlert.enabled === true;
  return {
    routerId: router.id,
    enabled,
    tokensPerHour,
    hour: hour.toISOString(),
    calls: totals.calls,
    tokens: nothingMeasured ? null : measured,
    unknownTokenCalls: totals.unknownTokenCalls,
    unclassifiedCalls,
    state: !enabled ? 'off'
      : measured > tokensPerHour ? 'high'
      : totals.unknownTokenCalls + unclassifiedCalls > 0 ? 'unknown'
      : 'ok',
  };
}

export interface QuotaConsumptionInput extends QuotaConfig {
  /** Records of the routers the caller may reach. */
  records: UsageRecord[];
  /** Routers asked for (and reachable): rows, totals and alerts show only these. */
  visibleRouter: (routerId: string) => boolean;
  window: { since: Date; until: Date };
  /** Narrows rows and totals; the state of an alert is always the one of the whole router. */
  tokenIds: Set<string> | null;
  now: Date;
}

/** Body of GET /api/usage/quota-consumption. */
export function quotaConsumption(input: QuotaConsumptionInput): QuotaConsumptionResponse {
  const { window, tokenIds, visibleRouter, now } = input;
  const all = classifyQuotaRecords(input.records.filter(r => visibleRouter(r.routerId)), input);
  const asked = (r: UsageRecord) => {
    const at = new Date(r.timestamp);
    return at >= window.since && at <= window.until && (!tokenIds || (r.tokenId !== undefined && tokenIds.has(r.tokenId)));
  };
  const quota = all.quota.filter(asked);
  const hour = hourOf(now);
  return {
    rows: quotaConsumptionRows(quota),
    totals: tokenTotals(quota),
    unclassifiedCalls: all.unclassified.filter(asked).length,
    alerts: routersWithAlert(input.routers).filter(r => visibleRouter(r.id)).map(r => quotaAlertStatus(r, hour, all)),
  };
}
