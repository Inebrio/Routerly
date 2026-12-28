import type { AppliedCallConfig, AuxiliaryKind, UsageRecord, CallType, CompactorCallStat, OptimizerCallStat, RequestType, RoutingMemoryStat, RoutingPurpose, ForwardedUnreadReason } from '@routerly/shared';
import { SUBSCRIPTION_PROVIDERS, isSubscriptionModel, outputTokensPerSec } from '@routerly/shared';
import { redactSecrets } from '../../lib/redact-secrets.js';
import { appendUsageRecord } from '../config/loader.js';
import { calculateCost, ratesFor } from '../../lib/cost.js';
import { getPersistableTrace, getTraceAuxiliary, isTraceOpen } from '../trace/store.js';
import { deferRecord } from './pending.js';
import { quotaReadSince } from '../budget/provider-quota.js';
import type { RequestToken } from '../auth/request-token.js';
import type { ModelConfig } from '@routerly/shared';
import { v4 as uuidv4 } from 'uuid';
import { recordRoutingOutcome } from '../routing/routingMemoryStore.js';
import { cacheSwitchOf, settleConversationTurn, type ConversationTurn } from '../routing/conversationCache.js';

export interface TrackUsageParams {
  routerId: string;
  /** Absent for traffic with no resolved model (e.g. Passthrough) — cost is recorded as null. */
  model?: ModelConfig;
  /** Model id to record when `model` is absent. Defaults to 'unknown' when neither is given. */
  modelId?: string;
  inputTokens: number;
  /** The provider reported no token counts: the record says so instead of showing 0 as measured. */
  tokensUnknown?: boolean;
  outputTokens: number;
  /** Input tokens served from prompt cache read (subset of inputTokens, billed at cachePerMillion rate). Pass it only when the provider reported it, 0 included. */
  cachedInputTokens?: number;
  /** Input tokens written to prompt cache (billed at cacheWritePerMillion rate). Same presence rule. */
  cacheCreationInputTokens?: number;
  /** Turn of a client call (`turnTaskId`); absent on internal calls. */
  taskId?: string;
  latencyMs: number;
  /**
   * When the call to the model started (epoch ms): picks the time-of-day price window (ROUT-1041).
   * Lanes that already priced the call in the trace pass their own start so trace and record agree;
   * absent = `now - latencyMs`, the same call start the quota window uses.
   */
  startedAt?: number;
  /** Streamed calls only: from the provider call start to the first output chunk (see UsageRecord.ttftMs). */
  ttftMs?: number;
  /** Streamed calls only: output chunks received (see UsageRecord.outputChunks). */
  outputChunks?: number;
  /** Streamed calls only: reasoning tokens counted but not streamed (see UsageRecord.hiddenReasoningTokens). */
  hiddenReasoningTokens?: number;
  /** Streamed calls only: first chunk of the answer and answer chunks (see UsageRecord.answerTtftMs, answerChunks). */
  answerTtftMs?: number;
  answerChunks?: number;
  /** Subset of outputTokens, with its source; absent = not measured (see UsageRecord.reasoningTokens). */
  reasoningTokens?: number;
  reasoningTokensSource?: UsageRecord['reasoningTokensSource'];
  outcome: UsageRecord['outcome'];
  errorMessage?: string;
  /** HTTP status of the failed attempt, when known (see UsageRecord.errorStatus, ROUT-1098). */
  errorStatus?: number;
  /** Provider refused the request for content policy (see UsageRecord.moderationRefusal). */
  moderationRefusal?: true;
  /** The client dropped the connection before the stream ended (see UsageRecord.clientAborted). */
  clientAborted?: true;
  /** The request carried tools (see UsageRecord.withTools, ROUT-1128). */
  withTools?: true;
  /** Provider rejected the request itself, a tool request (see UsageRecord.requestRejected, ROUT-1128). */
  requestRejected?: true;
  callType?: CallType;
  /** What the call asked for. Defaults to 'chat': everything routed through the executor is a chat-shaped call (T60) */
  requestType?: RequestType;
  traceId?: string;
  /** Kind of the accessory request this call belongs to; only needed on calls without a `traceId`, where the trace cannot tell. */
  auxiliary?: AuxiliaryKind;
  /** End-user id from OpenAI `user` field (#96) */
  endUserId?: string;
  /** Session identifier — groups related calls for cost attribution */
  sessionId?: string;
  /** Arbitrary key-value tags — for cost attribution and filtering */
  tags?: Record<string, string>;
  /** Name of the guardrail rule that triggered on this request (#77) */
  guardrailTriggered?: string;
  /** Guardrail rule that blocked the request (set with outcome 'blocked') (#77) */
  blockedBy?: string;
  /** PII entity types redacted before forwarding (#76) */
  piiRedacted?: string[];
  /** Something left unread because the router authorises it (RLY-703). */
  forwardedUnread?: ForwardedUnreadReason;
  /** What each optimizer step removed from this prompt, changed steps only (T63) */
  optimizerStats?: OptimizerCallStat[];
  /** What the compactor did to this call's request (ROUT-729) */
  compactor?: CompactorCallStat;
  /** Routing calls only: the reserve that made the call, 1 = the first reserve (ROUT-1118). */
  routingReserve?: number;
  /** Routing calls with memory on: where the routing memory stood (ROUT-1301). */
  routingMemory?: RoutingMemoryStat;
  /**
   * The token the call authenticated with (required, `undefined` when there is none). The tracker
   * derives `tokenId`, `experimentId`, `experimentVariantId` and `experimentPick` from it: a new write point cannot
   * forget the attribution, because it does not compile without this key.
   */
  token: RequestToken | undefined;
  /** Set when this call was forwarded through an Orchestrator (RTR-02). */
  orchestratorId?: string;
  /** Set when a passthrough exception rule diverted this call. */
  routedBy?: 'exception';
  /** Call configuration applied to this call (tier, applied, skipped); absent when no decision existed. */
  callConfig?: AppliedCallConfig;
  /** Conversation the call belongs to, read at routing time (ROUT-1108): remembers the model that cached its context and flags a cache miss caused by a model change. */
  conversationTurn?: ConversationTurn;
  /** Kind of routing policy that made a routing call (ROUT-1102). Stored only when `callType` is `routing`. */
  purpose?: RoutingPurpose;
  /** The provider's stop value for the answer, when the lane gets one from the provider (ROUT-1102). */
  stopReason?: string;
  /** Tool calls in the answer, when the lane gets the count from the provider (ROUT-1102). */
  toolCalls?: number;
}

/**
 * Records a usage event to usage.json after each API call.
 */
export async function trackUsage(params: TrackUsageParams): Promise<void> {
  const model = params.model;
  // Subscription connections say so, and carry the quota the provider reported on this call (ROUT-1102).
  // The window is the call itself: readings stamped after the call started and before it was recorded.
  // Billing needs no price above 0; the quota stays tied to the provider, so a priced oauth model still records its windows.
  const billing = model && isSubscriptionModel(model) ? 'subscription' as const : undefined;
  const connectionId = (model as { connectionId?: string } | undefined)?.connectionId;
  const startedAt = params.startedAt ?? Date.now() - params.latencyMs;
  const quota = model && (SUBSCRIPTION_PROVIDERS as readonly string[]).includes(model.provider) && connectionId ? quotaReadSince(connectionId, Date.now() - params.latencyMs) : [];
  const at = new Date(startedAt);

  // Calculate input/output cost breakdown for reporting. Only meaningful when a
  // model was resolved to price against — absent (e.g. Passthrough) means unknown cost.
  const plainInput = params.inputTokens - (params.cachedInputTokens ?? 0) - (params.cacheCreationInputTokens ?? 0);
  const price = model?.cost;
  const rates = price === undefined ? undefined : ratesFor(price, params.inputTokens, at);
  const priced = rates === undefined ? undefined : {
    costInput: Math.round((
      (plainInput / 1_000_000) * rates.inputPerMillion +
      ((params.cachedInputTokens ?? 0) / 1_000_000) * (rates.cachePerMillion ?? rates.inputPerMillion) +
      ((params.cacheCreationInputTokens ?? 0) / 1_000_000) * (rates.cacheWritePerMillion ?? rates.inputPerMillion)
    ) * 1_000_000_000) / 1_000_000_000,
    costOutput: Math.round(((params.outputTokens / 1_000_000) * rates.outputPerMillion) * 1_000_000_000) / 1_000_000_000,
    priceInput: rates.inputPerMillion,
    priceOutput: rates.outputPerMillion,
    ...(rates.window !== undefined ? { priceWindow: rates.window } : {}),
  };
  // A failed/blocked call with no resolved model sent nothing upstream: it cost nothing.
  // Unmeasured tokens give an unknown cost, not a price computed on 0 tokens (ROUT-663).
  // A model with no tracked price (ROUT-547) has no cost either: null, counted in "calls without a price".
  const cost = params.tokensUnknown ? null : model === undefined || price === undefined
    ? (params.outcome === 'success' ? null : 0)
    : calculateCost(
      params.inputTokens,
      params.outputTokens,
      model,
      at,
      params.cachedInputTokens,
      params.cacheCreationInputTokens,
    );

  // Read before any await: the mark lives on the trace buffer (ROUT-1110).
  const auxiliary = params.auxiliary ?? (params.traceId ? getTraceAuxiliary(params.traceId) : undefined);
  // Conversation cache (ROUT-1108): a compacted history is forgotten, not remembered. Only an answered call counts.
  const turn = params.conversationTurn;
  // A compactor that ran and changed nothing left the history, and its cache, as they were.
  const compacted = params.compactor?.steps.some(s => s.outcome === 'applied') === true;
  const answered = params.outcome === 'success' && model !== undefined;
  const cacheSwitch = turn && answered && !compacted
    ? cacheSwitchOf(turn, {
      model,
      inputTokens: params.inputTokens,
      cachedInputTokens: params.cachedInputTokens ?? 0,
      cacheCreationInputTokens: params.cacheCreationInputTokens ?? 0,
      tokensUnknown: params.tokensUnknown === true,
      at,
    })
    : undefined;
  if (turn && answered) {
    settleConversationTurn(turn, {
      model: model.id,
      cacheTokens: params.tokensUnknown ? 0 : (params.cachedInputTokens ?? 0) + (params.cacheCreationInputTokens ?? 0),
      compacted,
    });
  }

  // Routing memory (ROUT-1408): how the turn ended, for the next message built. The entry of the turn is never rewritten.
  if (turn?.routingEntry?.written) {
    const decided = turn.routingEntry.entry.model;
    recordRoutingOutcome(turn, params.clientAborted ? 'aborted'
      : params.outcome !== 'success' ? `error${params.errorStatus !== undefined ? ` ${params.errorStatus}` : ''}`
      : model && model.id !== decided ? `fallback ${model.id}` : 'ok');
  }

  // Only a measured speed is written; the summary gives the reason when there is none (ROUT-1297).
  const speed = outputTokensPerSec(params);
  const record: UsageRecord = {
    id: uuidv4(),
    timestamp: new Date().toISOString(),
    routerId: params.routerId,
    modelId: model ? model.id : (params.modelId ?? 'unknown'),
    inputTokens: params.inputTokens,
    outputTokens: params.outputTokens,
    ...(params.tokensUnknown ? { tokensUnknown: true as const } : {}),
    ...(params.cachedInputTokens !== undefined && !params.tokensUnknown ? { cachedInputTokens: params.cachedInputTokens } : {}),
    ...(params.cacheCreationInputTokens !== undefined && !params.tokensUnknown ? { cacheCreationInputTokens: params.cacheCreationInputTokens } : {}),
    ...(params.taskId ? { taskId: params.taskId } : {}),
    cost,
    latencyMs: params.latencyMs,
    ...(params.ttftMs !== undefined ? { ttftMs: params.ttftMs } : {}),
    ...(params.outputChunks !== undefined ? { outputChunks: params.outputChunks } : {}),
    ...(params.hiddenReasoningTokens ? { hiddenReasoningTokens: params.hiddenReasoningTokens } : {}),
    ...(params.answerTtftMs !== undefined ? { answerTtftMs: params.answerTtftMs } : {}),
    ...(params.answerChunks !== undefined ? { answerChunks: params.answerChunks } : {}),
    ...(params.reasoningTokens !== undefined && !params.tokensUnknown ? { reasoningTokens: params.reasoningTokens, ...(params.reasoningTokensSource ? { reasoningTokensSource: params.reasoningTokensSource } : {}) } : {}),
    ...('value' in speed ? { tokensPerSec: speed.value } : {}),
    outcome: params.outcome,
    ...(params.errorMessage !== undefined ? { errorMessage: redactSecrets(params.errorMessage, [model?.apiKey]) } : {}),
    ...(params.errorStatus !== undefined && params.outcome !== 'success' ? { errorStatus: params.errorStatus } : {}),
    ...(params.moderationRefusal ? { moderationRefusal: true as const } : {}),
    ...(params.clientAborted ? { clientAborted: true as const } : {}),
    ...(params.withTools ? { withTools: true as const } : {}),
    ...(params.requestRejected ? { requestRejected: true as const } : {}),
    callType: params.callType ?? 'completion',
    requestType: params.requestType ?? 'chat',
    ...(params.traceId ? { trace: getPersistableTrace(params.traceId) ?? [] } : {}),
    ...(params.traceId ? { traceId: params.traceId } : {}),
    ...(priced ?? {}),
    // Set for a model without a tracked price too (ROUT-1062): the record names a configured model.
    ...(model ? { modelResolved: true as const } : {}),
    ...(params.endUserId ? { endUserId: params.endUserId } : {}),
    ...(params.token?.id ? { tokenId: params.token.id } : {}),
    ...(params.token?.userId ? { userId: params.token.userId } : {}),
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    ...(params.tags ? { tags: params.tags } : {}),
    ...(params.guardrailTriggered ? { guardrailTriggered: params.guardrailTriggered } : {}),
    ...(params.blockedBy ? { blockedBy: params.blockedBy } : {}),
    ...(params.forwardedUnread ? { forwardedUnread: params.forwardedUnread } : {}),
    ...(params.piiRedacted && params.piiRedacted.length > 0 ? { piiRedacted: params.piiRedacted } : {}),
    ...(params.optimizerStats && params.optimizerStats.length > 0 ? { optimizers: params.optimizerStats } : {}),
    ...(params.compactor ? { compactor: params.compactor } : {}),
    ...(params.token?.experiment ? { experimentId: params.token.experiment.id, experimentVariantId: params.token.experiment.variantId, ...(params.token.experiment.pick ? { experimentPick: params.token.experiment.pick } : {}) } : {}),
    ...(params.orchestratorId ? { orchestratorId: params.orchestratorId } : {}),
    ...(auxiliary ? { auxiliary } : {}),
    ...(params.routingReserve ? { routingReserve: params.routingReserve } : {}),
    ...(params.routingMemory ? { routingMemory: params.routingMemory } : {}),
    ...(params.routedBy ? { routedBy: params.routedBy } : {}),
    ...(params.callConfig ? { callConfig: params.callConfig } : {}),
    ...(cacheSwitch ? { cacheSwitch } : {}),
    ...(billing ? { billing } : {}),
    ...(quota.length > 0 ? { quota } : {}),
    ...(params.purpose && params.callType === 'routing' ? { purpose: params.purpose } : {}),
    ...(params.stopReason !== undefined ? { stopReason: params.stopReason } : {}),
    ...(params.toolCalls !== undefined ? { toolCalls: params.toolCalls } : {}),
  };

  // A trace still open keeps growing (response guardrails, PII on the answer,
  // egress, recap): the record waits for it instead of storing a truncated copy.
  if (params.traceId && isTraceOpen(params.traceId)) {
    deferRecord(params.traceId, record);
    return;
  }
  await appendUsageRecord(record);
}
