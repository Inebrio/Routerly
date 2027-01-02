import type {
  ActivityRecord, CallOutcome, ActivityOutcome, TimelineEvent, TimelineEventKind, TimelineGroup, TimelineSummary, TokenTotals, TraceEntry, UsageRecord,
} from '@routerly/shared';
import { isCompletionCall, streamedTtftMs } from '@routerly/shared';
import { experimentIdOf, type ExperimentTokens } from './filter.js';

// Unified call timeline (ROUT-563): a pure read model over usage records, grouped
// by traceId, plus activity events (MCP tool calls, non-model proxy routes).
// Nothing is invented: a record without a traceId and every activity event is its
// own group, never merged into another.

const byTime = (a: TimelineEvent, b: TimelineEvent) => a.timestamp.localeCompare(b.timestamp);

function usageKind(r: UsageRecord): TimelineEventKind {
  // Records written before callType existed were all completions.
  return isCompletionCall(r.callType) ? 'attempt' : (r.callType as 'routing' | 'guardrail' | 'judge' | 'compaction' | 'rewrite');
}

function usageEvent(r: UsageRecord): TimelineEvent {
  return {
    id: r.id,
    recordId: r.id,
    timestamp: r.timestamp,
    kind: usageKind(r),
    ...(r.requestType !== undefined ? { requestType: r.requestType } : {}),
    modelId: r.modelId,
    outcome: r.outcome,
    durationMs: r.latencyMs,
    ...(streamedTtftMs(r) !== undefined ? { ttftMs: streamedTtftMs(r)! } : {}),
    ...(r.answerTtftMs !== undefined ? { answerTtftMs: r.answerTtftMs } : {}),
    cost: r.cost ?? null,
    ...(r.billing ? { billing: r.billing } : {}),
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    ...(r.tokensUnknown ? { tokensUnknown: true as const } : {}),
    ...(r.blockedBy !== undefined ? { blockedBy: r.blockedBy } : {}),
    ...(r.forwardedUnread ? { forwardedUnread: r.forwardedUnread } : {}),
    ...(r.routingReserve ? { routingReserve: r.routingReserve } : {}),
    ...(r.routingMemory ? { routingMemory: r.routingMemory } : {}),
    ...(r.purpose ? { purpose: r.purpose } : {}),
    ...(r.errorStatus !== undefined ? { errorStatus: r.errorStatus } : {}),
    ...(r.errorMessage !== undefined ? { errorMessage: r.errorMessage } : {}),
    ...(r.clientAborted ? { clientAborted: true as const } : {}),
    ...(r.cacheSwitch ? { cacheSwitch: r.cacheSwitch } : {}),
  };
}

function activityEvent(a: ActivityRecord): TimelineEvent {
  return {
    id: a.id,
    timestamp: a.timestamp,
    kind: a.kind,
    name: a.name,
    outcome: a.outcome,
    durationMs: a.durationMs,
    cost: null,
    ...(a.status !== undefined ? { status: a.status } : {}),
    ...(a.gatewayId !== undefined ? { gatewayId: a.gatewayId } : {}),
    ...(a.serverId !== undefined ? { serverId: a.serverId } : {}),
    ...(a.secretName !== undefined ? { secretName: a.secretName } : {}),
    ...(a.anonymous ? { anonymous: true } : {}),
    ...(a.errorMessage !== undefined ? { errorMessage: a.errorMessage } : {}),
    ...(a.blockedBy !== undefined ? { blockedBy: a.blockedBy } : {}),
    ...(a.forwardedUnread ? { forwardedUnread: a.forwardedUnread } : {}),
  };
}

/**
 * Cost of a group (RLY-774). `recorded` are the events that are usage records: an activity event has no cost,
 * so a group of activity alone is null. Otherwise the known costs of its successful calls, the rule /api/usage
 * applies: 0 when no call succeeded, null when every successful call has an unknown cost.
 */
function sumCost(recorded: TimelineEvent[]): number | null {
  if (recorded.length === 0) return null;
  return knownCost(recorded.filter((e) => e.outcome === 'success'));
}

function buildGroup(
  id: string,
  events: TimelineEvent[],
  meta: Partial<Record<'routerId' | 'tokenId' | 'sessionId' | 'endUserId' | 'userId' | 'experimentId' | 'experimentVariantId', string | undefined>>,
  correlated: boolean,
  auxiliary?: UsageRecord['auxiliary'],
): TimelineGroup {
  events.sort(byTime);
  // The block record of an answer a model had already given is the refusal, not another model tried: a judge over
  // budget records it as a completion (RLY-739), and it reads as the guardrail block a response rule writes.
  if (events.some((e) => e.kind === 'attempt' && e.outcome === 'success')) {
    for (const e of events) if (e.kind === 'attempt' && e.outcome === 'blocked') e.kind = 'guardrail';
  }
  const attempts = events.filter((e) => e.kind === 'attempt');
  attempts.forEach((e, i) => { e.attempt = i + 1; });
  // The attempt that answered: the last successful one.
  const final = [...attempts].reverse().find((e) => e.outcome === 'success');
  if (final) final.final = true;

  // Outcome: what the client got. A block is that even after a model answered, else the final attempt,
  // else how the last try ended.
  const outcome: CallOutcome | ActivityOutcome =
    events.find((e) => e.outcome === 'blocked')?.outcome ??
    final?.outcome ??
    (attempts.at(-1) ?? events.at(-1)!).outcome;

  const startedMs = Math.min(...events.map((e) => Date.parse(e.timestamp) - e.durationMs));
  const endedMs = Math.max(...events.map((e) => Date.parse(e.timestamp)));
  const defined = Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined)) as Partial<Record<keyof typeof meta, string>>;
  const recorded = events.filter((e) => e.recordId !== undefined);
  const ok = recorded.filter((e) => e.outcome === 'success');

  return {
    id,
    startedAt: new Date(startedMs).toISOString(),
    endedAt: new Date(endedMs).toISOString(),
    durationMs: endedMs - startedMs,
    ...defined,
    outcome,
    ...(auxiliary ? { auxiliary } : {}),
    attempts: attempts.length,
    fallback: attempts.length > 1,
    ...(events.some((e) => e.clientAborted) ? { clientAborted: true as const } : {}),
    correlated,
    cost: sumCost(recorded),
    unpricedCalls: unpricedCalls(ok),
    unknownTokenCalls: unknownTokenCalls(ok),
    unknownCostCalls: unknownCostCalls(ok),
    ...subscriptionFields(recorded),
    events,
  };
}

const firstDefined = <T>(records: UsageRecord[], pick: (r: UsageRecord) => T | undefined): T | undefined => {
  for (const r of records) { const v = pick(r); if (v !== undefined) return v; }
  return undefined;
};

/**
 * True when the trace of the answering call says the fallback moved to a quota model and that model
 * answered (ROUT-1066). The last decision of the loop (a `retry` stays on the same model) must be
 * `next` with `quotaModel: true`, and nothing after it may have passed the next model over: a budget
 * skip leaves no new decision, and an Orchestrator may have moved on to another candidate Router.
 * In every doubtful case the answer is false, and the group then says nothing.
 */
export function answeredAfterQuotaFallback(trace: ReadonlyArray<TraceEntry> | undefined): boolean {
  if (!trace) return false;
  const at = trace.map((e) => e.message === 'router:fallback' && e.details['action'] !== 'retry').lastIndexOf(true);
  const decision = trace[at];
  if (!decision || decision.details['action'] !== 'next' || decision.details['quotaModel'] !== true) return false;
  return !trace.slice(at + 1).some((e) =>
    e.message === 'model:skipped'
    || (e.message === 'budget:checked' && (e.details['allowed'] === false || e.router?.id !== decision.router?.id)));
}

/**
 * Groups usage records by traceId and wraps activity events; most recent group first. `experiments` (their ids and
 * token ids) lets a request the attribution migration left with only the experiment token show its experiment.
 */
export function groupTimeline(usage: UsageRecord[], activity: ActivityRecord[], experiments: ExperimentTokens = []): TimelineGroup[] {
  const traced = new Map<string, UsageRecord[]>();
  const groups: TimelineGroup[] = [];

  for (const r of usage) {
    if (!r.traceId) {
      groups.push(buildGroup(r.id, [usageEvent(r)], usageMeta([r], experiments), false, r.auxiliary));
      continue;
    }
    const list = traced.get(r.traceId);
    if (list) list.push(r); else traced.set(r.traceId, [r]);
  }
  for (const [traceId, records] of traced) {
    const group = buildGroup(traceId, records.map(usageEvent), usageMeta(records, experiments), true, firstDefined(records, (r) => r.auxiliary));
    const answeredBy = group.events.find((e) => e.final)?.recordId;
    // The flag means a request that succeeded: a refused answer never reached the client.
    if (group.outcome === 'success' && answeredBy && answeredAfterQuotaFallback(records.find((r) => r.id === answeredBy)?.trace)) group.quotaFallback = true;
    groups.push(group);
  }
  for (const a of activity) {
    groups.push(buildGroup(a.id, [activityEvent(a)], {
      ...(a.routerId !== undefined ? { routerId: a.routerId } : {}),
      ...(a.tokenId !== undefined ? { tokenId: a.tokenId } : {}),
      ...(a.userId !== undefined ? { userId: a.userId } : {}),
    }, false));
  }
  return groups.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function usageMeta(records: UsageRecord[], experiments: ExperimentTokens) {
  return {
    routerId: firstDefined(records, (r) => r.routerId),
    tokenId: firstDefined(records, (r) => r.tokenId),
    sessionId: firstDefined(records, (r) => r.sessionId),
    endUserId: firstDefined(records, (r) => r.endUserId),
    experimentId: firstDefined(records, (r) => experimentIdOf(r, experiments)),
    experimentVariantId: firstDefined(records, (r) => r.experimentVariantId),
  };
}

/** Group-level `kind` / `outcome` filters. `error` = any outcome that is neither success nor blocked, as in /api/usage. */
export function filterGroups(groups: TimelineGroup[], f: { kind?: string | undefined; outcome?: string | undefined }): TimelineGroup[] {
  let out = groups;
  if (f.kind && f.kind !== 'all') out = out.filter((g) => g.events.some((e) => e.kind === f.kind));
  if (f.outcome && f.outcome !== 'all') {
    out = f.outcome === 'error'
      ? out.filter((g) => g.outcome !== 'success' && g.outcome !== 'blocked')
      : out.filter((g) => g.outcome === f.outcome);
  }
  return out;
}

/** What the subscription rules read of a call: a record or a timeline event. */
type Billed = { cost?: number | null; tokensUnknown?: boolean; billing?: 'subscription'; outcome?: string };

/**
 * A call included in a subscription (ROUT-1338): `billing` says so and it answered. A failed or blocked call is
 * never one, so a subscription provider's error leaves the cost as unknown as it was. A set that holds only
 * successful calls (the usual one) may omit `outcome`.
 */
function inSubscription(c: Billed): boolean {
  return c.billing === 'subscription' && (c.outcome === undefined || c.outcome === 'success');
}

/**
 * Cost of a set of successful calls, the one rule /api/usage and the timeline
 * share (ROUT-778): the known costs summed, null when there are calls and none
 * of them has a known cost. A zero there would claim the traffic was free.
 * A call included in a subscription with no stored cost is a known 0 (ROUT-1338).
 */
export function knownCost(calls: ReadonlyArray<Billed>): number | null {
  let sum = 0;
  let known = false;
  for (const c of calls) {
    if (c.cost == null) {
      if (inSubscription(c)) known = true;
      continue;
    }
    sum += c.cost;
    known = true;
  }
  return known || calls.length === 0 ? sum : null;
}

/**
 * Successful calls left out of a cost total because their price is unknown (QUALITY-DEBT: partial totals say so).
 * A call whose tokens the provider did not report (ROUT-663) also has no cost, but the cause is the
 * missing token count, not the price: it is counted by `unknownTokenCalls`, never here.
 * A call included in a subscription has no price to know (ROUT-1338): it is never here.
 */
export function unpricedCalls(calls: ReadonlyArray<Billed>): number {
  return calls.filter((c) => c.cost == null && !c.tokensUnknown && !inSubscription(c)).length;
}

/**
 * Successful calls with no known cost, whatever the cause: no price, or no token count (RLY-774). Each is counted
 * once, so a client shows one suffix instead of adding two fields. A subscription call is never one.
 */
export function unknownCostCalls(calls: ReadonlyArray<Billed>): number {
  return calls.filter((c) => c.cost == null && !inSubscription(c)).length;
}

/** Successful calls included in a subscription (ROUT-1338), read from `billing` of the records `withBilling` returns. */
export function subscriptionCalls(calls: ReadonlyArray<Billed>): number {
  return calls.filter(inSubscription).length;
}

/** True when there are successful calls and every one is included in a subscription: false on an empty set, never true by vacuity. */
export function subscriptionOnly(calls: ReadonlyArray<Billed>): boolean {
  const answered = calls.filter((c) => c.outcome === undefined || c.outcome === 'success');
  return answered.length > 0 && answered.every((c) => c.billing === 'subscription');
}

/** The two subscription fields every aggregate carries, over the calls it counted. */
export function subscriptionFields(calls: ReadonlyArray<Billed>): { subscriptionCalls: number; subscriptionOnly: boolean } {
  return { subscriptionCalls: subscriptionCalls(calls), subscriptionOnly: subscriptionOnly(calls) };
}

/** Successful calls left out of token and cost totals because the provider reported no token count (ROUT-663). */
export function unknownTokenCalls(calls: ReadonlyArray<{ tokensUnknown?: boolean }>): number {
  return calls.filter((c) => c.tokensUnknown).length;
}

export function emptyTokenTotals(): TokenTotals {
  return { calls: 0, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, unknownTokenCalls: 0 };
}

/**
 * Adds one record to a set of token sums: the one token aggregation, shared by `byModel` of /api/usage
 * and by the quota consumption (ROUT-1062). A call with no token count adds nothing and is counted apart.
 */
export function addTokens(
  totals: TokenTotals,
  r: Pick<UsageRecord, 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens' | 'tokensUnknown'>,
): void {
  totals.calls++;
  totals.inputTokens += r.inputTokens ?? 0;
  totals.cachedInputTokens += r.cachedInputTokens ?? 0;
  totals.cacheCreationInputTokens += r.cacheCreationInputTokens ?? 0;
  totals.outputTokens += r.outputTokens ?? 0;
  if (r.tokensUnknown) totals.unknownTokenCalls++;
}

/**
 * True when the record was resolved against a configured model, so its `modelId` names a real model.
 * Passthrough and unresolved-model records carry the client's own model string instead.
 * `priceInput` covers the records written before `modelResolved`.
 */
export function namesConfiguredModel(r: Pick<UsageRecord, 'modelResolved' | 'priceInput'>): boolean {
  return !!r.modelResolved || r.priceInput !== undefined;
}

/**
 * True for a call the client made as text: the client's own completion call, and a request type that is text or
 * absent (records written before `requestType`). Gateway overhead and embeddings, rerank, image and audio are not.
 * Was `entersComparison` of the experiment metrics (RLY-774): one definition for both.
 */
export function isClientText(r: Pick<UsageRecord, 'callType' | 'requestType'>): boolean {
  if (!isCompletionCall(r.callType)) return false;
  return r.requestType === undefined || r.requestType === 'chat' || r.requestType === 'completion';
}

/** A successful client text call that names a configured model: the records a baseline is made of (RLY-759 uses it). */
export function isBaselineRecord(r: UsageRecord): boolean {
  return r.outcome === 'success' && isClientText(r) && namesConfiguredModel(r);
}

/**
 * Totals over the groups. `requests`, `cost` and `unpricedCalls` cover model
 * traffic only (usage records), as /api/usage `summary` does: activity events
 * (MCP tool calls, proxy routes) have no tokens and no price, so they are
 * counted in `events` / `eventsByKind` but never as requests or unpriced calls.
 */
export function timelineTotals(groups: TimelineGroup[]) {
  const eventsByKind: Partial<Record<TimelineEventKind, number>> = {};
  let events = 0;
  let requests = 0;
  const succeeded: TimelineEvent[] = [];
  for (const g of groups) {
    let model = false;
    for (const e of g.events) {
      events++;
      eventsByKind[e.kind] = (eventsByKind[e.kind] ?? 0) + 1;
      if (e.recordId === undefined) continue; // activity event
      model = true;
      if (e.outcome === 'success') succeeded.push(e);
    }
    if (model) requests++;
  }
  return {
    groups: groups.length, requests, events, cost: knownCost(succeeded),
    unpricedCalls: unpricedCalls(succeeded), unknownTokenCalls: unknownTokenCalls(succeeded), ...subscriptionFields(succeeded), eventsByKind,
  };
}

/** Recap of one request (ROUT-992): `records` are the usage records the group was built from. */
export function requestSummary(group: TimelineGroup, records: UsageRecord[]): TimelineSummary {
  const tokens = emptyTokenTotals();
  for (const r of records) addTokens(tokens, r);
  const usage = group.events.filter((e) => e.recordId !== undefined);
  const count = (o: string) => group.events.filter((e) => e.outcome === o).length;
  const succeeded = count('success');
  const blocked = count('blocked');
  return {
    calls: group.events.length,
    succeeded,
    failed: group.events.length - succeeded - blocked,
    blocked,
    models: [...new Set(usage.flatMap((e) => (e.modelId ? [e.modelId] : [])))],
    tokens,
    unpricedCalls: unpricedCalls(usage.filter((e) => e.outcome === 'success')),
    ...subscriptionFields(usage),
  };
}
