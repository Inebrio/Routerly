/**
 * Token consumption on quota models (ROUT-1062): `GET /api/usage/quota-consumption` and the router
 * alert `quotaConsumptionAlert`. A quota model is `isQuotaModel` applied to the connection (quota-model.ts).
 */

/** Hourly token alert of one router (kind `router`). Absent = no alert. */
export interface QuotaConsumptionAlert {
  /** Integer >= 1: the alert is over the threshold when input + output tokens of one UTC hour are greater than this. */
  tokensPerHour: number;
  /** Absent = false. */
  enabled?: boolean;
}

/**
 * Consumption alerts of one router (ROUT-1138), evaluated every minute over the last 60 minutes by the usage
 * module. Absent, or `enabled` not `true` = off: nothing is read and nothing is notified.
 */
export interface UsageAlertsConfig {
  /** Weighted quota tokens of the last 60 minutes (the `quotaTokensLastHour` of the usage cache metrics). */
  quotaRate?: { enabled?: boolean; /** Integer >= 1: over when the tokens are greater than this. */ maxTokensPerHour: number };
  /** Cache write tokens per client request of the last 60 minutes (`cacheWriteTokensPerMessage`). */
  cacheWrites?: { enabled?: boolean; /** Integer >= 1: over when the tokens per message are greater than this. */ maxTokensPerMessage: number };
}

/**
 * State of one enabled consumption alert. `over`: the value is over the threshold. `ok`: under it, a window
 * with no calls included. `unknown`: not measurable (too few requests with cache data, calls without token
 * counts or weights under the threshold, data not readable): the alert keeps its previous state.
 */
export interface UsageAlertStatus {
  routerId: string;
  alert: 'quotaRate' | 'cacheWrites';
  threshold: number;
  /** The measured value, null when there is none. */
  value: number | null;
  /** quotaRate: client requests of the window; cacheWrites: requests whose provider reported cache writes. */
  requests: number;
  state: 'ok' | 'over' | 'unknown';
}

/** State of one saved consumption alert as read (ROUT-1275), computed for an alert turned off as well. */
export interface UsageAlertReadout {
  enabled: boolean;
  threshold: number;
  /** quotaRate: weighted quota tokens of the last 60 minutes; cacheWrites: tokens per message, null below `minRequests`. */
  value: number | null;
  /** true: over the threshold; false: under it; null: not measurable (the `unknown` state of the sweep). */
  exceeded: boolean | null;
}

/**
 * `cacheQuota.usageAlerts` of GET /api/usage?cacheQuota=1 (ROUT-1275): per router id, the alerts it has saved, judged
 * over the last 60 minutes with the same function as the sweep, whatever the period and filters of the query.
 */
export type UsageAlertsReadout = Record<string, {
  quotaRate?: UsageAlertReadout;
  cacheWrites?: UsageAlertReadout & { /** Requests that reported cache writes. */ measuredRequests: number; minRequests: number };
}>;

/**
 * `off`: the alert is disabled. `high`: the measured tokens are over the threshold (even with missing data,
 * the measured sum is already a minimum). `unknown`: under the threshold but some calls have no token count
 * or cannot be classified, or the data could not be read. `ok`: under the threshold, an hour with no calls included.
 */
export type QuotaAlertState = 'off' | 'high' | 'unknown' | 'ok';

/** Token sums over usage records, the same sums `GET /api/usage` puts in `byModel`. */
export interface TokenTotals {
  calls: number;
  /** All input tokens, prompt cache reads and writes included. */
  inputTokens: number;
  /** Input tokens read from the prompt cache (part of `inputTokens`). */
  cachedInputTokens: number;
  /** Input tokens written to the prompt cache (part of `inputTokens`). */
  cacheCreationInputTokens: number;
  outputTokens: number;
  /** Calls whose provider reported no token count: the sums leave them out, they are not zero. */
  unknownTokenCalls: number;
}

/** One UTC hour of one router and one router token. */
export interface QuotaConsumptionRow extends TokenTotals {
  /** Start of the UTC hour, ISO 8601. */
  hour: string;
  routerId: string;
  /** Null for calls made without a router token. */
  tokenId: string | null;
  /** Present when no router with `routerId` is configured any more. Decided over all routers, not only the caller's. */
  routerDeleted?: true;
  /** Present when no router and no experiment holds the token `tokenId` any more. */
  tokenDeleted?: true;
}

/** State of the alert of one router in the current UTC hour. */
export interface QuotaAlertStatus {
  routerId: string;
  enabled: boolean;
  tokensPerHour: number;
  hour: string;
  /** Calls of the hour on quota models. */
  calls: number;
  /** Input + output tokens of the hour on quota models. Null when there are calls and none of them was measured. */
  tokens: number | null;
  unknownTokenCalls: number;
  /** Calls of the hour whose model or connection no longer exists: they may or may not have drawn on a quota. */
  unclassifiedCalls: number;
  state: QuotaAlertState;
}

/** One UTC bucket of the consumption over time. */
export interface QuotaConsumptionPoint {
  /** `YYYY-MM-DDTHH` by hour, `YYYY-MM-DD` by day, UTC: the keys of the savings series. */
  bucket: string;
  /** Calls of the bucket on quota models. A bucket with no call at all is a true zero. */
  calls: number;
  /** Null when the bucket has calls and none of them was measured: a gap, never zero. */
  inputTokens: number | null;
  outputTokens: number | null;
  /** Calls of the bucket whose provider reported no token count. */
  unknownTokenCalls: number;
  /** Calls of the bucket whose model or connection no longer exists. */
  unclassifiedCalls: number;
}

/** The consumption of the window over time, oldest bucket first, at most the last 60. */
export interface QuotaConsumptionSeries {
  /** `hour` when the range drawn is two days or less, `day` otherwise. */
  bucket: 'hour' | 'day';
  /** Empty when the window has neither a quota call nor an unclassified one. */
  points: QuotaConsumptionPoint[];
}

/** Body of `GET /api/usage/quota-consumption`. */
export interface QuotaConsumptionResponse {
  /** Most recent hour first. Every call type, routing calls included. */
  rows: QuotaConsumptionRow[];
  totals: TokenTotals;
  /** The same calls over time, empty buckets filled. */
  series: QuotaConsumptionSeries;
  /** Calls of the window whose model or connection no longer exists: not in the sums. */
  unclassifiedCalls: number;
  /** The routers the caller can see that have an alert configured. */
  alerts: QuotaAlertStatus[];
}
