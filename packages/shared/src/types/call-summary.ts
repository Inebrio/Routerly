/**
 * Summary of one call (ROUT-1103), computed by the service when the call is read: from the usage record, its trace
 * and the records that share its traceId. Never stored. It carries codes and numbers, never sentences: each surface
 * (API, MCP, CLI, dashboard) words them in its own language. An unknown value is absent or `null`, never 0.
 */
import type { CallEffortReason, CallType, RoutingMemoryStat, RoutingPurpose, UsageQuotaReading } from './config.js';
import type { SpeedUnavailable, AnswerTtftUnavailable, ReasoningTokensSource } from '../call-speed.js';
import type { ExperimentPickReason } from './experiments.js';
import type { ForwardedUnreadReason } from '../forwarded-formats.js';

/**
 * Why the served model is the one that served (`not_recorded`: the call has no routing trace, e.g. a record written before 0.6.2;
 * `not_served`: Routerly refused the call before any model was called, e.g. every model paused by a provider limit, and
 * `servedModel` is only the router's first model the row is filed under).
 */
export const CALL_DECISION_REASONS = [
  'exception', 'client_model_required', 'tool_loop_model_kept', 'auxiliary_request', 'cache_affinity', 'single_candidate', 'orchestrator',
  'ranking_decision_model', 'policy', 'tie', 'selector', 'fallback_after_error', 'not_recorded', 'not_served',
] as const;
export type CallDecisionReason = (typeof CALL_DECISION_REASONS)[number];

/** Why a figure that could not be computed is missing. */
export type CallSummaryGap =
  | 'auto' | 'same_model' | 'subscription' | 'cost_unknown' | 'tokens_unknown' | 'not_answered'
  | 'requested_model_unknown' | 'requested_model_unpriced' | 'not_comparable';

export interface CallSummaryRoutingCall {
  recordId: string;
  purpose: RoutingPurpose | null;
  modelId: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  latencyMs: number;
  outcome: string;
  /** Weight of the routing policy of the same kind in `router:recap`; null when the purpose has none. */
  policyWeight: number | null;
  /** Where the routing memory stood on this call; absent with memory off (ROUT-1301). */
  routingMemory?: RoutingMemoryStat;
  /** Input tokens the provider read from the prompt cache; null when it reported none (ROUT-1301: the memory line cites it). */
  cachedInputTokens: number | null;
}

export interface CallSummary {
  recordId: string;
  traceId?: string;
  /** Completion = the client's request. The other types are Routerly's own calls and carry `parent` instead of request and decision. */
  callType: CallType;
  purpose?: RoutingPurpose;
  /** Own calls only: the client request they belong to. */
  parent?: { traceId: string; recordId: string | null };
  request?: {
    /** Model the client asked for; absent when it sent none or the trace has no fact. */
    model?: string;
    /** The client's model did not name a model of the router: the router chose. */
    auto: boolean | 'unknown';
    messages: number | null;
    /** Number of tool definitions sent; null when not recorded. */
    tools: number | null;
    /** Input tokens counted by the provider (cache reads included); null when the provider gave none. */
    inputTokens: number | null;
    cachedInputTokens: number | null;
    cacheCreationInputTokens: number | null;
    /**
     * Routerly's own estimate (about 4 characters a token), not the provider's count: never subtract it from `inputTokens`.
     * `partial`: true when the request carries content the estimate cannot count (images, documents, redacted thinking);
     * null on traces written before 0.6.2, which did not record it.
     */
    estimate: { before: number | null; afterOptimizers: number | null; afterCompactor: number | null; partial: boolean | null };
    effort?: string;
    verbosity?: string;
    maxOutputTokens?: number;
    thinking?: string;
    stream: boolean | null;
  };
  /**
   * Completion calls routed by an experiment only (ROUT-1304): which experiment, which variant (a router) it drew and
   * why. `routerId` is the variant's router as the record names it. `name`/`variantName` (the variant's name, else its
   * router's) only for a caller holding `experiments:read`; `deleted`/`variantDeleted` when they no longer exist.
   * `variantId` is absent on records the 0.6.x attribution migration could not attribute to one variant; `pick` is absent
   * on calls recorded before the reason was stored.
   */
  experiment?: {
    id: string;
    name?: string;
    deleted?: true;
    variantId?: string;
    variantName?: string;
    variantDeleted?: true;
    routerId: string;
    pick?: ExperimentPickReason;
  };
  decision?: {
    servedModel: string;
    changed: boolean | 'unknown';
    reason: CallDecisionReason;
    /** The routing policy with the largest weighted advantage of the served model over the second, from `router:recap`. */
    decisivePolicy?: { type: string; weight: number; advantage: number };
    tie?: { models: string[] };
    /** A policy that gave no verdict on this call, with the service's code of why; absent when it decided or did not run. */
    abstained?: { policy: string; reason: string };
    attempts: number;
    tier?: string;
    applied?: { effort?: string; verbosity?: string; maxOutputTokens?: number };
    skipped?: { setting: string; reason: string }[];
    /** With `fixedEffortPerTask` on: where the round's effort came from (ROUT-1132); absent when the option is off. */
    effortReason?: CallEffortReason;
    orchestratorId?: string;
  };
  response: {
    outcome: string;
    error?: string;
    /** Something of the call left unread because the router authorises it (RLY-703). */
    forwardedUnread?: ForwardedUnreadReason;
    outputTokens: number | null;
    stopReason?: string;
    toolCalls?: number;
    /** Provider call, in ms. */
    providerMs: number;
    /**
     * Whole request, in ms: from its arrival to the end of the answer (routing, optimizers, compactor and provider), the
     * `durationMs` of the stored `trace:recap`. Null with `totalUnavailable`.
     */
    totalMs: number | null;
    /** `no_trace`: no stored recap (no trace, expired or incomplete); `own_call`: Routerly's own call, the total is on the client request. */
    totalUnavailable?: 'no_trace' | 'own_call';
    /** From the provider call start to the first output chunk; absent with `ttftUnavailable`. */
    ttftMs?: number;
    ttftUnavailable?: 'not_streamed' | 'not_measured' | 'no_output';
    /** From the provider call start to the first chunk of the ANSWER (text or tool call); absent with `answerTtftUnavailable` (`no_answer`: only reasoning arrived). */
    answerTtftMs?: number;
    answerTtftUnavailable?: AnswerTtftUnavailable;
    /** Time spent reasoning: `answerTtftMs - ttftMs`, computed here. Absent with `reasoningMsUnavailable` (the answer's reason, or `hidden`: the provider did not stream its reasoning). */
    reasoningMs?: number;
    reasoningMsUnavailable?: AnswerTtftUnavailable | 'hidden';
    /** Reasoning tokens, a subset of `outputTokens`; absent = not measured. */
    reasoningTokens?: number;
    reasoningTokensSource?: ReasoningTokensSource;
    /** Generation speed (shared `outputTokensPerSec`), recomputed on read; null with `tokensPerSecUnavailable`. */
    tokensPerSec: number | null;
    tokensPerSecUnavailable?: SpeedUnavailable;
    /** Routing calls, in ms, summed: policies may run in parallel, so it is not a wall-clock share. Null when there were none. */
    routingMs: number | null;
    provider?: string;
    modelId: string;
    /** Earlier turns sent to this model with their reasoning (ROUT-1046): from the client, from the gateway's memory, or both. */
    reasoningPassback?: { source: 'client' | 'gateway' | 'both'; turns: number };
    /** Reasoning taken out of the history sent to this model: it has no thinking, or the provider refused the request with it. */
    reasoningRemoved?: { reason: 'model_not_thinking' | 'upstream_refused' };
  };
  cost: {
    billing: 'subscription' | 'pay_per_use';
    /** Null when unknown, and always for a subscription: it is paid by quota, never $0. */
    costUsd: number | null;
    quota?: UsageQuotaReading[];
    /** Savings are estimates of the Routerly tokenizer, in homogeneous units: percent is against the same estimate. */
    optimizers?: { savedTokens: number; percent: number | null; costSavedUsd: number | null };
    compactor?: { savedTokens: number; percent: number | null; summaryCostUsd: number };
    cache?: { readTokens: number; savedUsd: number | null };
    /** Same call repriced on the requested model, as in the savings report. `gap` says why it is missing. */
    comparison?: { modelId: string; costUsd: number; deltaUsd: number; deltaPercent: number } | { gap: CallSummaryGap };
    routing: { calls: CallSummaryRoutingCall[]; costUsd: number | null };
    /**
     * Cost of the whole request: every record sharing the traceId (served call, failed fallback attempts, routing,
     * compaction, rewrite, guardrail), one record one addend; experiment judges excluded. Known costs only: a subscription
     * record adds 0 and `subscription`, an unknown cost adds `cost_unknown`. Null when no record has a known cost and
     * none is on subscription.
     */
    requestTotalUsd: number | null;
    requestTotalExcludes: Array<'subscription' | 'cost_unknown'>;
    /** Records summed into `requestTotalUsd`. */
    requestTotalCalls: number;
  };
}
