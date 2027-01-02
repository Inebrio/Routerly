// ─── Unified call timeline ───────────────────────────────────────────────────
// A read model over usage records (grouped by traceId) plus the activity log
// (MCP tool calls and non-model proxy routes). Nothing here is stored in
// usage.ndjson, so Usage totals are untouched.

import type { CacheSwitchStat, CallOutcome, RoutingMemoryStat, RoutingPurpose, TraceEntry } from './config.js';
import type { AuxiliaryKind, RequestType } from './usage.js';
import type { TokenTotals } from './quota-consumption.js';
import type { ForwardedUnreadReason } from '../forwarded-formats.js';

/** `attempt` = a completion-type upstream try of the client request. */
export type TimelineEventKind = 'attempt' | 'routing' | 'guardrail' | 'judge' | 'compaction' | 'rewrite' | 'mcp' | 'proxy';

export const TIMELINE_EVENT_KINDS = ['attempt', 'routing', 'guardrail', 'judge', 'compaction', 'rewrite', 'mcp', 'proxy'] as const;

export type ActivityKind = 'mcp' | 'proxy';

/** Outcome of an activity event. Never carries arguments, bodies or query strings. */
export type ActivityOutcome = 'success' | 'error' | 'blocked';

export interface ActivityRecord {
  id: string;
  timestamp: string; // ISO 8601
  kind: ActivityKind;
  outcome: ActivityOutcome;
  durationMs: number;
  routerId?: string;
  tokenId?: string;
  userId?: string;
  /** MCP gateway: the upstream server the call went through (`name` is then `<serverId>__<tool>`). */
  serverId?: string;
  /** MCP gateway the call came through, and who called: a secret (id + name) or nobody (`anonymous`). */
  gatewayId?: string;
  secretId?: string;
  secretName?: string;
  anonymous?: boolean;
  /** MCP tool name, or `METHOD /path` without query string for a proxy route. */
  name: string;
  /** HTTP status (proxy) */
  status?: number;
  errorMessage?: string;
  /** Proxy route blocked or refused by the security checks: the rule or code, as on a usage record (RLY-636). */
  blockedBy?: string;
  /** Something left unread because the router authorises it (RLY-703). Absent: nothing did; never false. */
  forwardedUnread?: ForwardedUnreadReason;
  /** Proxy route run through the security checks: their trace, without captured text (RLY-636). */
  trace?: TraceEntry[];
}

export interface TimelineEvent {
  id: string;
  timestamp: string;
  kind: TimelineEventKind;
  requestType?: RequestType;
  modelId?: string;
  outcome: CallOutcome | ActivityOutcome;
  durationMs: number;
  ttftMs?: number;
  /** First chunk of the answer (text or tool call); `ttftMs` also counts reasoning (ROUT-1331). */
  answerTtftMs?: number;
  /** USD. Null when unknown (never 0). */
  cost: number | null;
  /** Included in a subscription (`UsageRecord.billing`, read by `withBilling`). Absent on pay-per-use calls and on activity events (ROUT-1338). */
  billing?: 'subscription';
  inputTokens?: number;
  outputTokens?: number;
  /** The provider reported no token counts: the two numbers above are a placeholder, show n/a (ROUT-663). */
  tokensUnknown?: true;
  /** 1-based, attempt events only */
  attempt?: number;
  /** True on the attempt that answered: the last successful one. In a `blocked` request its answer was refused and never reached the client. */
  final?: boolean;
  blockedBy?: string;
  /** Something left unread because the router authorises it (RLY-703). Absent: nothing did, or not recorded; never false. */
  forwardedUnread?: ForwardedUnreadReason;
  /** Routing calls only: the reserve model that made the call (1 = first reserve), absent for the main model (ROUT-1118). */
  routingReserve?: number;
  /** Routing calls with memory on: where the routing memory stood (ROUT-1301). */
  routingMemory?: RoutingMemoryStat;
  /** Routing calls only: what the call decided for (ROUT-1000), so two routing calls to the same model can be told apart. */
  purpose?: RoutingPurpose;
  /** HTTP status of the failed attempt; absent = unknown (ROUT-1098). */
  errorStatus?: number;
  errorMessage?: string;
  /** The client dropped the connection before the stream ended; the call itself completed and is billed. */
  clientAborted?: true;
  /** The call moved its conversation to another model and rewrote the cached context (ROUT-1108). */
  cacheSwitch?: CacheSwitchStat;
  /** mcp tool name / proxy `METHOD /path` */
  name?: string;
  /** MCP calls through a gateway: which gateway and server, who called (secret name, or anonymous). */
  gatewayId?: string;
  serverId?: string;
  secretName?: string;
  anonymous?: boolean;
  /** HTTP status, proxy events only */
  status?: number;
  /** Usage record id (links to /api/usage/:id). Absent on activity events. */
  recordId?: string;
  /** Detail route only: the record's trace, `content` stripped. */
  trace?: TraceEntry[];
}

export interface TimelineGroup {
  /** traceId, or the record/activity id for an uncorrelated event */
  id: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  routerId?: string;
  tokenId?: string;
  sessionId?: string;
  endUserId?: string;
  userId?: string;
  /** Experiment and variant the request was routed by, from its usage records (ROUT-1304). */
  experimentId?: string;
  experimentVariantId?: string;
  outcome: CallOutcome | ActivityOutcome;
  /** Kind of an accessory request (`UsageRecord.auxiliary`); absent = work. */
  auxiliary?: AuxiliaryKind;
  /** Number of completion attempts */
  attempts: number;
  /** attempts > 1 */
  fallback: boolean;
  /**
   * The answer came from a quota model the fallback moved to (ROUT-1066), read from the trace of the
   * answering call. Absent when it did not, or when the trace cannot tell: never `false`.
   */
  quotaFallback?: true;
  /** Some event of the request was cut by the client disconnecting; `outcome` still says what the provider did */
  clientAborted?: true;
  /** False for events with no traceId: shown alone, never merged */
  correlated: boolean;
  /**
   * Sum of the known costs of the successful model calls; null when there are model calls and none of them has a known cost,
   * or when the group has no model call (MCP or proxy activity); 0 when no call succeeded (RLY-774).
   */
  cost: number | null;
  /** Successful calls left out of `cost` because their price is unknown. */
  unpricedCalls?: number;
  /** Successful calls without a provider token count. */
  unknownTokenCalls?: number;
  /** Successful calls with no known cost, whatever the cause; a subscription call is never one (RLY-774). */
  unknownCostCalls?: number;
  /** Successful model calls of the request included in a subscription (ROUT-1338). */
  subscriptionCalls: number;
  /** There are successful model calls and all are included in a subscription: false when there are none, never true by vacuity. */
  subscriptionOnly: boolean;
  events: TimelineEvent[];
  /** Recap of the whole request (ROUT-992): only on GET /api/timeline/:id, never in the list. */
  summary?: TimelineSummary;
}

/** Totals over the calls of one request (ROUT-992). Cost and duration are the group's own `cost` and `durationMs`. */
export interface TimelineSummary {
  /** Every event of the request: Routerly's own calls, attempts, MCP calls and proxy routes. */
  calls: number;
  succeeded: number;
  /** Neither a success nor a block, as the error count of /api/usage. */
  failed: number;
  blocked: number;
  /** Distinct models called, in the order they were first used. */
  models: string[];
  /** Tokens of every model call of the request, failed attempts and Routerly's own calls included. */
  tokens: TokenTotals;
  /** Successful calls left out of `cost` because their price is unknown. */
  unpricedCalls: number;
  /** Successful calls included in a subscription (ROUT-1338). */
  subscriptionCalls: number;
  /** Every successful call is included in a subscription; false when there is none. */
  subscriptionOnly: boolean;
}

/**
 * A request taken in whose trace is still open (GET /api/usage `inFlight`). Only what
 * is already known: tokens and cost are absent until the call ends, never 0.
 */
export interface InFlightRequest {
  traceId: string;
  routerId?: string;
  /** Kind of an accessory request, known at ingress. */
  auxiliary?: AuxiliaryKind;
  /** Ingress time, ISO */
  timestamp: string;
  elapsedMs: number;
  /** Model routed to / last attempted */
  modelId?: string;
  provider?: string;
  attempts: number;
  /** Last trace step reached, e.g. `model:request` */
  stage: string;
  /** Who is calling: same meaning as on the finished record (`UsageRecord`). Known at ingress. */
  tokenId?: string;
  endUserId?: string;
  sessionId?: string;
  /**
   * Routing decision already taken: the models in the order they will be tried
   * (first = chosen, rest = fallbacks) and, when the policies were skipped, why
   * (`single_candidate_bypass`, `tool_loop_model_kept`, `client_model_required`). Absent until routing ran.
   */
  routing?: { models: string[]; note?: string };
  /** Diverted by a passthrough exception rule, as on the finished record. */
  routedBy?: 'exception';
  /**
   * Cache known before the answer: true when the compactor reused a cached summary,
   * false when it had to summarise. Absent when no summary was involved. Prompt-cache
   * tokens come with the provider's answer, so they appear only on the finished record.
   */
  summaryCached?: boolean;
}
