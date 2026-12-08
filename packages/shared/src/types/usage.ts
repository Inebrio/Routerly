/**
 * Request types for usage records (T60).
 *
 * `callType` says who made the call (the client, the router, a guardrail).
 * `requestType` says what was asked for, derived from the path the client hit,
 * so a usage record can be read without opening its trace.
 */

import type { OptimizerId } from './optimizers.js';
import type { UsageAlertsReadout } from './quota-consumption.js';

export const REQUEST_TYPES = ['chat', 'completion', 'embedding', 'rerank', 'image', 'audio'] as const;

export type RequestType = (typeof REQUEST_TYPES)[number];

/**
 * The request type a path stands for, or `undefined` when the path is not a
 * model API call. Order matters: `/chat/completions` is chat, plain
 * `/completions` is the legacy text-completion API.
 *
 * Matching is on the path suffix rather than the full route because the same
 * endpoints are reached both directly (`/v1/embeddings`) and through the
 * pass-through proxy, which forwards whatever prefix the client used.
 */
export function requestTypeFromPath(path: string): RequestType | undefined {
  const clean = (path.split('?')[0] ?? '').toLowerCase();
  if (clean.includes('/chat/completions')) return 'chat';
  if (clean.includes('/responses')) return 'chat';
  if (clean.includes('/messages')) return 'chat';
  if (clean.includes('/completions')) return 'completion';
  if (clean.includes('/embeddings')) return 'embedding';
  if (clean.includes('/rerank')) return 'rerank';
  if (clean.includes('/images')) return 'image';
  if (clean.includes('/audio')) return 'audio';
  return undefined;
}

/**
 * Display label for a request type, for tables and filter buttons.
 *
 * `completion` reads as "Text completion" so it never collides with the
 * `callType` label "completion", which means something else entirely (the
 * client's own call, as opposed to an internal routing or guardrail call).
 */
const REQUEST_TYPE_LABELS: Record<RequestType, string> = {
  chat: 'Chat',
  completion: 'Text completion',
  embedding: 'Embedding',
  rerank: 'Rerank',
  image: 'Image',
  audio: 'Audio',
};

export function requestTypeLabel(type: RequestType): string {
  return REQUEST_TYPE_LABELS[type];
}

/**
 * Kinds of accessory request (ROUT-1110): housekeeping a coding client sends next to the user's work
 * (the permission classifier, the session title, the summary of tool calls). `other` is a request the
 * client declared accessory without a known signature. A record without `auxiliary` is work.
 */
export const AUXILIARY_KINDS = ['classifier', 'title', 'summary', 'other'] as const;

export type AuxiliaryKind = (typeof AUXILIARY_KINDS)[number];

/** Values of the `auxiliary` usage filter: everything, accessory only, work only, or one kind. */
export const AUXILIARY_FILTERS = ['all', 'only', 'exclude', ...AUXILIARY_KINDS] as const;

export type AuxiliaryFilter = (typeof AUXILIARY_FILTERS)[number];

export function isAuxiliaryFilter(value: string): value is AuxiliaryFilter {
  return (AUXILIARY_FILTERS as readonly string[]).includes(value);
}

/** The one reading of the filter, shared by API and MCP. An empty filter or `all` matches everything. */
export function matchesAuxiliary(record: { auxiliary?: AuxiliaryKind | undefined }, filter: string | undefined): boolean {
  if (!filter || filter === 'all') return true;
  if (filter === 'only') return record.auxiliary !== undefined;
  if (filter === 'exclude') return record.auxiliary === undefined;
  return record.auxiliary === filter;
}

/** Accessory records per kind; kinds with no record are left out, work is not counted. */
export function countAuxiliary(records: { auxiliary?: AuxiliaryKind | undefined }[]): Partial<Record<AuxiliaryKind, number>> {
  const counts: Partial<Record<AuxiliaryKind, number>> = {};
  for (const r of records) if (r.auxiliary) counts[r.auxiliary] = (counts[r.auxiliary] ?? 0) + 1;
  return counts;
}

const AUXILIARY_KIND_LABELS: Record<AuxiliaryKind, string> = {
  classifier: 'Classifier',
  title: 'Title',
  summary: 'Summary',
  other: 'Other',
};

/** English label of a kind, for the CLI; the dashboard translates its own. */
export function auxiliaryKindLabel(kind: AuxiliaryKind): string {
  return AUXILIARY_KIND_LABELS[kind] ?? kind;
}

/**
 * Counterfactual for one baseline model (T61): what the compared traffic would
 * have cost, and how long it would have taken, had every client call gone to
 * this model instead of the one routing picked.
 */
export interface SavingsBaseline {
  modelId: string;
  /** The compared calls repriced at this model's rates, in USD. */
  cost: number;
  /** `cost - comparedCost`: money saved against this baseline. Negative means routing cost more. */
  costDelta: number;
  /** `costDelta` as a percentage of this baseline's cost. `0` when the baseline costs nothing. */
  costDeltaPercent: number;
  /**
   * Estimated total latency in ms, from this model's own throughput over the
   * same window. Absent when the model produced no output token in the window:
   * there is nothing to estimate from.
   */
  latencyMs?: number;
  /** `latencyMs - comparedLatencyMs`: time saved against this baseline. Absent with `latencyMs`. */
  latencyDeltaMs?: number;
  /** Calls of this model in the window that back the latency estimate. */
  latencySamples: number;
  /**
   * Input plus output tokens the same conversations are estimated to take on
   * this model, from the ratio between its tokenizer family and the family of
   * the model that actually served each call (T102).
   *
   * An estimate, not a measurement: prompts are not retained, so nothing is
   * re-tokenised. Every surface that shows it must say so.
   */
  tokensEstimated: number;
  /** `tokensEstimated - compared tokens`: tokens saved against this baseline. Positive means routing moved fewer. */
  tokenDelta: number;
}

/**
 * Measured saving of one optimizer over the compared calls (T63). Unlike the
 * baselines above this is not a counterfactual: the tokens were really removed
 * before the request left the gateway, and the money is those tokens priced at
 * the input rate of the model that actually served each call.
 */
export interface SavingsOptimizerEntry {
  id: OptimizerId;
  /** Calls where this optimizer ran and changed the prompt. */
  calls: number;
  /** Prompt tokens it removed, summed over those calls. */
  tokensSaved: number;
  /** USD those tokens would have cost at the serving model's input price. */
  costSaved: number;
  /** Calls where its output was rejected by the safety gate and rolled back. */
  rolledBack: number;
}

/**
 * One bucket of the savings series (T81): the compared calls of one hour or one
 * day, with what they cost and took and what the same calls would have cost and
 * taken on the baseline model.
 *
 * Totals rather than averages: they are additive, so a consumer can re-bucket
 * or average them without the service having to guess which it wanted.
 */
export interface UsageSeriesPoint {
  /** `YYYY-MM-DD` for a day bucket, `YYYY-MM-DDTHH` for an hour bucket. */
  bucket: string;
  /** Compared client calls in the bucket: the same set the savings summary counts. */
  calls: number;
  /** USD those calls actually cost. */
  cost: number;
  /** The same calls repriced at the costliest baseline model. `0` when there is no baseline. */
  baselineCost: number;
  /**
   * The same calls repriced at every paid baseline, keyed by model id (T100).
   * Empty when no baseline costs anything. The costliest entry is `baselineCost`.
   */
  baselineCosts: Record<string, number>;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** Summed end-to-end latency of those calls, in ms. */
  latencyMs: number;
  /** Estimated summed latency on the baseline model. `0` when it has no throughput sample. */
  baselineLatencyMs: number;
}

/** The savings series and what it is measured against (T81). */
export interface UsageSeries {
  bucket: 'hour' | 'day';
  /** Model the `baselineCost` and `baselineLatencyMs` fields are priced against: the costliest baseline. */
  baselineModelId?: string;
  /** Paid models `baselineCosts` is keyed by, cheapest first (T100). */
  baselineModelIds: string[];
  /** Oldest first, capped at the most recent 60 buckets. */
  points: UsageSeriesPoint[];
}

/**
 * Prompt-cache cost of model changes over a filtered set of usage records (ROUT-1108).
 * Shared by the Usage summary, its hourly series, the CLI report and the MCP usage summary.
 * Unknown values stay unknown: a switch without a token count or a price is counted apart, never as zero.
 */
export interface CacheSwitchSummary {
  /** Input minus cache reads and writes over the answered calls that reported cache data (shared `cacheTotals`). Null when none did. */
  uncachedInputTokens: number | null;
  /** Calls that moved their conversation to another model while its context was cached. */
  switches: number;
  /** Tokens those switches rewrote into cache, summed over the switches whose token counts are known. */
  rewrittenTokens: number;
  /** Switches whose rewritten tokens are unknown (the provider reported no token counts). */
  unknownTokenSwitches: number;
  /** USD of the switches whose cost is known. Null when no switch has a known cost. */
  cost: number | null;
  /** Switches with tokens known but no price tracked for the model, so no cost. */
  unpricedSwitches: number;
}

/**
 * Prompt-cache and quota measures over a filtered set of usage records (ROUT-1259), computed once in
 * `modules/usage/cache-metrics.ts` for the API, CLI, MCP, dashboard and alerts. A ratio with nothing to
 * divide is null, never 0; the calls a measure leaves out are counted beside it.
 */
export interface CacheQuotaMetrics {
  /** Cache reads / input tokens over the answered client calls that reported cache data. */
  hitRate: number | null;
  /** Answered client calls without cache data, outside `hitRate`. */
  callsWithoutCacheData: number;
  /** Client requests (distinct traceIds of answered client calls). */
  requests: number;
  /** Answered client calls without a traceId (older records), outside the two per-request ratios. */
  requestsWithoutTrace: number;
  /** Cache write tokens / requests whose provider reported cache writes. */
  cacheWriteTokensPerMessage: number | null;
  /** Requests whose provider reported cache writes: the base of `cacheWriteTokensPerMessage`. */
  requestsWithCacheWrites: number;
  /** Tasks (distinct taskIds of answered client calls). */
  tasks: number;
  /** Answered client calls without a taskId. */
  callsWithoutTask: number;
  /** Average model changes between consecutive answered calls of the same task. */
  modelSwitchesPerTask: number | null;
  /** Routing calls / client requests, joined on the traceId. */
  routingCallsPerRequest: number | null;
  /** Routing calls without a traceId, not attributable to a request. */
  routingCallsWithoutTrace: number;
  /** Calls served by a quota model. */
  quotaCalls: number;
  /** Weighted quota tokens of the period; null when no call could be weighted. */
  quotaTokens: number | null;
  /** Weighted quota tokens of the last 60 minutes, whatever the period. */
  quotaTokensLastHour: number | null;
  /** The UTC hour of the period with the most quota tokens (the earliest on a tie). */
  quotaTokensPeakHour: { hour: string; tokens: number } | null;
  /** Share of the connection's quota tokens; null for callers that cannot see every router, and on the total. */
  quotaShare: number | null;
  /** Quota calls left out because a component with tokens has no weight and no price. */
  unweightedCalls: number;
  /** Quota calls left out because the provider reported no token counts. */
  unknownTokenCalls: number;
  /** Calls left out because their model or connection no longer exists. */
  unclassifiedCalls: number;
}

/** The `cacheQuota` block of GET /api/usage?cacheQuota=1 (ROUT-1259). */
export interface CacheQuotaSummary {
  total: CacheQuotaMetrics;
  byRouter: Record<string, CacheQuotaMetrics>;
  byModel: Record<string, CacheQuotaMetrics>;
  /** State of the routers' consumption alerts over the last 60 minutes (ROUT-1275); absent outside the API route. */
  usageAlerts?: UsageAlertsReadout;
}

/**
 * Savings layer over a filtered set of usage records (T61). Shared by the
 * router dashboard, the CLI report and the overview: it is computed once,
 * server side, from whatever record set the usage filters produced.
 */
export interface SavingsSummary {
  /** Client calls the counterfactual covers: successful, with tokens, priced against a known model. */
  comparedCalls: number;
  /** What those calls actually cost, in USD. */
  comparedCost: number;
  /** What those calls actually took, in ms, summed. */
  comparedLatencyMs: number;
  comparedInputTokens: number;
  comparedOutputTokens: number;
  /** Prompt-cache savings already realised on the compared calls. */
  cache: {
    /** Input tokens served from cache instead of being charged at full input price. */
    inputTokens: number;
    /** USD those cached tokens saved against the same model's full input price. */
    cost: number;
  };
  /** One entry per baseline model, cheapest first. */
  baselines: SavingsBaseline[];
  /**
   * One entry per optimizer that changed at least one compared call, most
   * tokens saved first. Empty when no record in the window carries optimizer
   * stats: records written before 0.4.0 never do (T63).
   */
  optimizers: SavingsOptimizerEntry[];
  /** Compactor totals over the compared window. Separate from `optimizers`. Absent when no record carries compactor stats. */
  compactor?: {
    calls: number;
    tokensSaved: number;
    summaryCostUsd: number;
    /** Compared calls whose compaction rewrote the conversation sent to a provider with prompt cache (ROUT-1069). */
    cacheRewrites: number;
  };
}
