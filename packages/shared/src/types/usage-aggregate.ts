/** `GET /api/usage/aggregate` (ROUT-1100): usage grouped by hour, day, model, router token or router, optionally against another window. */

export const USAGE_GROUP_BY = ['hour', 'day', 'model', 'token', 'router'] as const;
export type UsageGroupBy = (typeof USAGE_GROUP_BY)[number];

/** The sums of one group. Unknown stays unknown: `cost` is null when no call has a known cost, latencies when no call has one. */
export interface UsageAggregateFigures {
  calls: number;
  /** Calls that ended in neither success nor a guardrail block. */
  errors: number;
  /** Token sums leave out `unknownTokenCalls` (the provider reported no count): they are not zero. */
  inputTokens: number;
  outputTokens: number;
  /** Prompt-cache reads and writes (part of the input); null when no call reported them. */
  cachedInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  /** Calls with no cache data: the cache sums leave them out. */
  unknownCacheCalls: number;
  unknownTokenCalls: number;
  latencyMedianMs: number | null;
  latencyP95Ms: number | null;
  /** USD of the successful calls with a known cost. */
  cost: number | null;
  /** Successful calls left out of `cost` because their price is unknown. */
  unpricedCalls: number;
  /** Successful calls with no known cost, whatever the cause (no price, or no token count); each counted once (RLY-774). */
  unknownCostCalls: number;
  /** Successful calls included in a subscription (ROUT-1338): their cost is a known 0, not a missing price. */
  subscriptionCalls: number;
  /** There are successful calls and all are included in a subscription; false on an empty group. */
  subscriptionOnly: boolean;
}


export interface UsageAggregateRow extends UsageAggregateFigures {
  /** hour: UTC hour ISO 8601; day: UTC date; model/router/token: the id. Null: calls without a router token (token only). */
  key: string | null;
  /** Router name (group by router); absent when the router no longer exists. */
  label?: string;
  /** Only with `compare`: the same group in the other window (zeros when it had no calls) and the difference. */
  previous?: UsageAggregateFigures;
  delta?: { [K in Exclude<keyof UsageAggregateFigures, 'subscriptionOnly'>]: number | null };
}

export interface UsageAggregateResponse {
  groupBy: UsageGroupBy;
  window: { from: string; to: string };
  compareWindow?: { from: string; to: string };
  totals: UsageAggregateFigures & { previous?: UsageAggregateFigures; delta?: UsageAggregateRow['delta'] };
  rows: UsageAggregateRow[];
}
