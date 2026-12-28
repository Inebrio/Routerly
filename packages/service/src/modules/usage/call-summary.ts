/**
 * Summary of one call (ROUT-1103): what was asked, what was chosen and why, how it went and what it cost.
 *
 * One calculation for every surface (API, MCP, CLI, dashboard), derived on read from the usage record, its trace and
 * the records that share its traceId; never stored. Aggregates come from `buildRecap` and the cost comparisons from
 * `computeSavings`: there is no second formula. It returns codes and numbers, not sentences. What the record or the
 * trace does not carry stays unknown (absent or null), never 0.
 */
import type { CallDecisionReason, CallSummary, CallSummaryGap, CallSummaryRoutingCall, ExperimentConfig, ModelConfig, RoutingPurpose, TraceEntry, UsageRecord } from '@routerly/shared';
import { outputTokensPerSec, streamedTtftMs } from '@routerly/shared';
import type { AnswerTtftUnavailable } from '@routerly/shared';
import { buildRecap } from '../trace/recap.js';
import { computeSavings } from './savings.js';
import { experimentIdOf } from './filter.js';

type Details = Record<string, unknown>;
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const list = (v: unknown): Details[] => (Array.isArray(v) ? v.filter((x): x is Details => !!x && typeof x === 'object') : []);
const round = (n: number, digits = 1): number => +n.toFixed(digits);

/** Routing policy that corresponds to the purpose of a routing call; the others have no weight in `router:recap`. */
const POLICY_OF_PURPOSE: Partial<Record<RoutingPurpose, string>> = { llm: 'llm', 'semantic-intent': 'semantic-intent', decision: 'decision' };

/**
 * The policy whose weighted advantage for the served model over the second best is the largest, from the same
 * numbers `router:recap` carries (weight x score difference). No threshold: it is the largest positive advantage.
 */
function decisivePolicy(recap: Details | undefined, served: string): { type: string; weight: number; advantage: number } | undefined {
  let best: { type: string; weight: number; advantage: number } | undefined;
  for (const p of list(recap?.policies)) {
    const weight = num(p.weight);
    const scores = list(p.scores);
    const own = num(scores.find((s) => s.model === served)?.point);
    const others = scores.filter((s) => s.model !== served).map((s) => num(s.point)).filter((x): x is number => x !== undefined);
    if (weight === undefined || own === undefined || others.length === 0) continue;
    const advantage = weight * (own - Math.max(...others));
    if (advantage > 0 && (!best || advantage > best.advantage)) best = { type: str(p.type) ?? 'unknown', weight, advantage: round(advantage, 4) };
  }
  return best;
}

// A model the client named that this router does not serve is ignored: the call is served by another one (the virtual model `routerly/ada` names none).
const namedIgnored = (named: unknown, served: string): boolean => typeof named === 'string' && named !== '' && named !== 'routerly/ada' && named !== served;

/** Error codes of the rows Routerly writes when it refuses a call before calling any model. */
const NOT_SERVED_CODES = new Set(['provider_limit_paused', 'no_models_available', 'all_models_excluded_by_policies']);

function reasonOf(r: UsageRecord, trace: TraceEntry[], recap: Details | undefined, result: Details | undefined, attempts: Details[], tie: string[]): CallDecisionReason {
  // Routerly's own refusal before any model was called (usage.finalize, ROUT-794 / ROUT-1089): nothing was served.
  if (attempts.length === 0 && r.outcome === 'error' && r.errorMessage !== undefined && NOT_SERVED_CODES.has(r.errorMessage)) return 'not_served';
  const first = str(attempts[0]?.modelId);
  if (attempts.length > 1 && first !== undefined && first !== r.modelId) return 'fallback_after_error';
  if (r.routedBy === 'exception') return 'exception';
  const note = str(result?.note);
  if (note === 'client_model_required' || note === 'tool_loop_model_kept' || note === 'auxiliary_request') return note;
  if (note === 'cache_affinity_kept') return 'cache_affinity';
  if (note === 'single_candidate_bypass') return 'single_candidate';
  if (recap) {
    if (recap.decision !== undefined) return 'ranking_decision_model';
    if (decisivePolicy(recap, r.modelId)) return 'policy';
    return tie.includes(r.modelId) ? 'tie' : 'selector';
  }
  return r.orchestratorId && trace.length > 0 ? 'orchestrator' : 'not_recorded';
}

/** Routerly's own calls cost 0 when the trace shows none; with no trace there is nothing to say. */
const overheadCost = (overhead: unknown, hasTrace: boolean): number | null =>
  overhead ? ((overhead as { costUsd: number | null }).costUsd) : hasTrace ? 0 : null;

const sumKnown = (values: Array<number | null>): number | null =>
  values.some((v) => v === null) ? null : values.reduce<number>((t, v) => t + (v ?? 0), 0);

function routingCall(c: UsageRecord, recap: Details | undefined): CallSummaryRoutingCall {
  const type = c.purpose ? POLICY_OF_PURPOSE[c.purpose] : undefined;
  const policy = type ? list(recap?.policies).find((p) => p.type === type) : undefined;
  return {
    recordId: c.id,
    purpose: c.purpose ?? null,
    modelId: c.modelId,
    inputTokens: c.tokensUnknown ? null : c.inputTokens,
    outputTokens: c.tokensUnknown ? null : c.outputTokens,
    costUsd: c.cost,
    latencyMs: c.latencyMs,
    outcome: c.outcome,
    policyWeight: num(policy?.weight) ?? null,
    ...(c.routingMemory ? { routingMemory: c.routingMemory } : {}),
    cachedInputTokens: c.tokensUnknown ? null : c.cachedInputTokens ?? null,
  };
}

function comparison(r: UsageRecord, requested: string | undefined, models: ModelConfig[]): NonNullable<CallSummary['cost']['comparison']> {
  const gap = (g: CallSummaryGap) => ({ gap: g });
  // A call nobody answered has nothing to compare, whatever was asked (ROUT-1298).
  if (r.outcome !== 'success') return gap('not_answered');
  if (requested === undefined) return gap('auto');
  if (requested === r.modelId) return gap('same_model');
  if (r.billing === 'subscription') return gap('subscription');
  if (r.tokensUnknown) return gap('tokens_unknown');
  if (r.cost === null) return gap('cost_unknown');
  const model = models.find((m) => m.id === requested);
  if (!model) return gap('requested_model_unknown');
  if (!model.cost) return gap('requested_model_unpriced');
  const base = computeSavings([r], models, [requested]).baselines[0];
  if (!base) return gap('not_comparable');
  return { modelId: requested, costUsd: base.cost, deltaUsd: base.costDelta, deltaPercent: base.costDeltaPercent };
}

/**
 * Total latency, first token and generation speed (ROUT-1297), recomputed on read from the raw fields: the speed
 * stored by records before 0.6.2 is never read. `stream` is the client's request; Routerly's own calls never stream.
 */
function timing(r: UsageRecord, stream: boolean | null, own: boolean): Pick<CallSummary['response'], 'totalMs' | 'totalUnavailable' | 'ttftMs' | 'ttftUnavailable' | 'tokensPerSec' | 'tokensPerSecUnavailable' | 'answerTtftMs' | 'answerTtftUnavailable' | 'reasoningMs' | 'reasoningMsUnavailable' | 'reasoningTokens' | 'reasoningTokensSource'> {
  const recapMs = num((r.trace ?? []).filter((e) => e.message === 'trace:recap').at(-1)?.details?.durationMs);
  const speed = outputTokensPerSec({ ...r, stream, tokensUnknown: r.tokensUnknown === true });
  const ttft = streamedTtftMs(r);
  const noOutput = r.outcome !== 'success' || (!r.tokensUnknown && r.outputTokens <= 0);
  // First reason that holds (ROUT-1330): no_output, not_streamed, no_answer (streamed, reasoning only), not_measured.
  const answerGap: AnswerTtftUnavailable | undefined = r.answerTtftMs !== undefined ? undefined
    : noOutput ? 'no_output'
    : stream === false || (r.ttftMs !== undefined && ttft === undefined) ? 'not_streamed'
    : r.outputChunks !== undefined && r.answerChunks === 0 ? 'no_answer'
    : 'not_measured';
  const reasoningMsGap = answerGap ?? (r.hiddenReasoningTokens ? 'hidden' as const : ttft === undefined ? 'not_measured' as const : undefined);
  return {
    ...(own ? { totalMs: null, totalUnavailable: 'own_call' as const } : recapMs !== undefined ? { totalMs: recapMs } : { totalMs: null, totalUnavailable: 'no_trace' as const }),
    ...(ttft !== undefined ? { ttftMs: ttft }
      : { ttftUnavailable: noOutput ? 'no_output' as const : stream === false || r.ttftMs !== undefined ? 'not_streamed' as const : 'not_measured' as const }),
    ...(r.answerTtftMs !== undefined ? { answerTtftMs: r.answerTtftMs } : answerGap ? { answerTtftUnavailable: answerGap } : {}),
    ...(reasoningMsGap === undefined && r.answerTtftMs !== undefined && ttft !== undefined ? { reasoningMs: Math.max(0, r.answerTtftMs - ttft) } : reasoningMsGap ? { reasoningMsUnavailable: reasoningMsGap } : {}),
    ...(r.reasoningTokens !== undefined ? { reasoningTokens: r.reasoningTokens, ...(r.reasoningTokensSource ? { reasoningTokensSource: r.reasoningTokensSource } : {}) } : {}),
    ...('value' in speed ? { tokensPerSec: speed.value } : { tokensPerSec: null, tokensPerSecUnavailable: speed.unavailable }),
  };
}

/**
 * Cost of the whole request (ROUT-1297): every record of the trace, one record one addend. A subscription adds 0 and
 * says so, an unknown cost is left out and says so; null when nothing is known and nothing is on subscription.
 */
function requestTotal(records: UsageRecord[]): Pick<CallSummary['cost'], 'requestTotalUsd' | 'requestTotalExcludes' | 'requestTotalCalls'> {
  const excludes = new Set<'subscription' | 'cost_unknown'>();
  let usd = 0;
  let known = false;
  for (const r of records) {
    if (r.billing === 'subscription') { excludes.add('subscription'); known = true; }
    else if (r.cost === null) excludes.add('cost_unknown');
    else { usd += r.cost; known = true; }
  }
  return { requestTotalUsd: known ? Math.round(usd * 1e10) / 1e10 : null, requestTotalExcludes: [...excludes], requestTotalCalls: records.length };
}

/**
 * What the summary reads to describe an experiment call (ROUT-1304): the configured experiments, the routers (a
 * variant without a name is shown with its router's), and whether the caller holds `experiments:read` (names).
 */
export interface CallSummaryExperiments {
  experiments: ExperimentConfig[];
  routers: { id: string; name: string }[];
  names: boolean;
}

/**
 * The experiment block of a completion call, undefined when the call was not routed by an experiment. A record the
 * attribution migration left with only the experiment's token is recognised as `experimentFilter` does, variant
 * absent. Without `ctx` only the ids are known: no names, and nothing can be said deleted.
 */
function experimentOf(r: UsageRecord, ctx: CallSummaryExperiments | undefined): CallSummary['experiment'] {
  const id = experimentIdOf(r, ctx?.experiments ?? []);
  if (id === undefined) return undefined;
  const exp = ctx?.experiments.find((e) => e.id === id);
  const variant = r.experimentVariantId !== undefined ? exp?.variants.find((v) => v.id === r.experimentVariantId) : undefined;
  const variantName = variant ? (variant.name ?? ctx?.routers.find((p) => p.id === variant.routerId)?.name) : undefined;
  return {
    id,
    ...(ctx?.names && exp ? { name: exp.name } : {}),
    ...(ctx && !exp ? { deleted: true as const } : {}),
    ...(r.experimentVariantId !== undefined ? { variantId: r.experimentVariantId } : {}),
    ...(ctx?.names && variantName ? { variantName } : {}),
    ...(ctx && r.experimentVariantId !== undefined && !variant ? { variantDeleted: true as const } : {}),
    routerId: r.orchestratorId ?? r.routerId,
    ...(r.experimentPick ? { pick: r.experimentPick } : {}),
  };
}

export function buildCallSummary(record: UsageRecord, siblings: UsageRecord[], models: ModelConfig[], experiments?: CallSummaryExperiments): CallSummary {
  const callType = record.callType ?? 'completion';
  const own = siblings.filter((s) => s.id !== record.id && s.traceId !== undefined && s.traceId === record.traceId);
  const base = { recordId: record.id, ...(record.traceId ? { traceId: record.traceId } : {}), callType, ...(record.purpose ? { purpose: record.purpose } : {}) };
  const tokens = (n: number): number | null => (record.tokensUnknown ? null : n);
  const subscription = record.billing === 'subscription';

  if (callType !== 'completion') {
    const parent = own.find((s) => (s.callType ?? 'completion') === 'completion');
    return {
      ...base,
      ...(record.traceId ? { parent: { traceId: record.traceId, recordId: parent?.id ?? null } } : {}),
      response: {
        outcome: record.outcome, ...(record.errorMessage ? { error: record.errorMessage } : {}),
        ...(record.forwardedUnread ? { forwardedUnread: record.forwardedUnread } : {}),
        outputTokens: tokens(record.outputTokens), providerMs: record.latencyMs, ...timing(record, false, true), routingMs: null, modelId: record.modelId,
      },
      cost: {
        billing: subscription ? 'subscription' : 'pay_per_use', costUsd: subscription ? null : record.cost,
        ...(record.quota ? { quota: record.quota } : {}),
        routing: { calls: [], costUsd: null },
        ...requestTotal([record]),
      },
    };
  }

  const trace = record.trace ?? [];
  const at = (message: string): Details | undefined => trace.filter((e) => e.message === message).at(-1)?.details;
  const received = at('request:received');
  const stream = typeof received?.stream === 'boolean' ? received.stream : null;
  const intake = at('router:intake');
  const result = at('router:result');
  const routerRecap = at('router:recap');
  const recap = buildRecap(trace, 0).details;
  const attempts = trace.filter((e) => e.message === 'model:request' && e.panel === 'request').map((e) => e.details);
  const resolved = Array.isArray(intake?.resolvedModels) ? (intake!.resolvedModels as unknown[]).filter((m): m is string => typeof m === 'string') : undefined;
  const requested = resolved && resolved.length > 0 ? resolved[0] : undefined;
  const hasIntake = intake !== undefined;
  const auto: boolean | 'unknown' = hasIntake ? resolved === undefined || resolved.length === 0 : 'unknown';
  const changed: boolean | 'unknown' = !hasIntake ? 'unknown' : resolved && resolved.length > 0 ? !resolved.includes(record.modelId) : namedIgnored(intake?.model, record.modelId);
  const tiedModels = list([routerRecap?.tie]).flatMap((t) => (Array.isArray(t.models) ? (t.models as string[]) : []));

  const optimizers = record.optimizers ?? [];
  const effective = optimizers.filter((o) => !o.rolledBack);
  const compactor = record.compactor;
  const compacted = compactor && (compactor.outcome === 'compacted' || compactor.outcome === 'target-missed');
  const savings = computeSavings([record], models, []);
  const optSaved = savings.optimizers.reduce((t, o) => t + o.tokensSaved, 0);
  const optCost = savings.optimizers.reduce((t, o) => t + o.costSaved, 0);
  const optBefore = optimizers[0]?.tokensBefore;
  const routing = own.filter((s) => s.callType === 'routing').sort((a, b) => a.timestamp.localeCompare(b.timestamp)).map((c) => routingCall(c, routerRecap));
  const applied = record.callConfig?.applied;
  // What happened to the earlier reasoning for the model that answered (ROUT-1046): a failed candidate's entries do not count.
  const compat = (kind: string): Details | undefined => trace.filter((e) => e.message === `compat:${kind}` && e.details?.modelId === record.modelId).at(-1)?.details;
  const reasoningRemoved = compat('reasoning-removed');
  // A history refused and resent without reasoning was not passed back.
  const reasoningPassback = reasoningRemoved?.reason === 'upstream_refused' ? undefined : compat('reasoning-passback');
  const experiment = experimentOf(record, experiments);
  const verdict = at('decision-policy:result');

  return {
    ...base,
    ...(experiment ? { experiment } : {}),
    request: {
      ...(str(received?.model ?? intake?.model) ? { model: str(received?.model ?? intake?.model)! } : {}),
      auto,
      messages: num(received?.messageCount ?? intake?.messageCount) ?? null,
      tools: num(received?.toolCount) ?? null,
      inputTokens: tokens(record.inputTokens),
      cachedInputTokens: record.cachedInputTokens ?? null,
      cacheCreationInputTokens: record.cacheCreationInputTokens ?? null,
      estimate: {
        before: num(received?.estimatedInputTokens) ?? null,
        afterOptimizers: effective.length > 0 ? effective.at(-1)!.tokensAfter : null,
        afterCompactor: compacted ? compactor.tokensAfter : null,
        partial: typeof received?.estimatePartial === 'boolean' ? received.estimatePartial : null,
      },
      ...(str(received?.effort) ? { effort: str(received?.effort)! } : {}),
      ...(str(received?.verbosity) ? { verbosity: str(received?.verbosity)! } : {}),
      ...(num(received?.maxOutputTokens) !== undefined ? { maxOutputTokens: num(received?.maxOutputTokens)! } : {}),
      ...(str(received?.thinking) ? { thinking: str(received?.thinking)! } : {}),
      stream,
    },
    decision: {
      servedModel: record.modelId,
      changed,
      reason: reasonOf(record, trace, routerRecap, result, attempts, tiedModels),
      ...(decisivePolicy(routerRecap, record.modelId) ? { decisivePolicy: decisivePolicy(routerRecap, record.modelId)! } : {}),
      ...(tiedModels.length > 1 ? { tie: { models: tiedModels } } : {}),
      attempts: attempts.length,
      ...(verdict?.abstained === true ? { abstained: { policy: 'decision', reason: str(verdict.reason) ?? 'unavailable' } } : {}),
      ...(record.callConfig ? { tier: record.callConfig.tier } : {}),
      ...(applied && Object.keys(applied).length > 0 ? { applied } : {}),
      ...(record.callConfig?.skipped?.length ? { skipped: record.callConfig.skipped.map((s) => ({ setting: s.setting, reason: s.reason })) } : {}),
      ...(record.callConfig?.effortReason ? { effortReason: record.callConfig.effortReason } : {}),
      ...(record.orchestratorId ? { orchestratorId: record.orchestratorId } : {}),
    },
    response: {
      outcome: record.outcome,
      ...(record.errorMessage ? { error: record.errorMessage } : {}),
      ...(record.forwardedUnread ? { forwardedUnread: record.forwardedUnread } : {}),
      outputTokens: tokens(record.outputTokens),
      ...(record.stopReason ? { stopReason: record.stopReason } : {}),
      ...(record.toolCalls !== undefined ? { toolCalls: record.toolCalls } : {}),
      providerMs: record.latencyMs,
      ...timing(record, stream, false),
      routingMs: routing.length > 0 ? routing.reduce((t, c) => t + c.latencyMs, 0) : null,
      ...(str(recap.provider) ? { provider: str(recap.provider)! } : {}),
      modelId: record.modelId,
      ...(reasoningPassback ? { reasoningPassback: { source: reasoningPassback.source as 'client' | 'gateway' | 'both', turns: Number(reasoningPassback.turns) } } : {}),
      ...(reasoningRemoved ? { reasoningRemoved: { reason: reasoningRemoved.reason as 'model_not_thinking' | 'upstream_refused' } } : {}),
    },
    cost: {
      billing: subscription ? 'subscription' : 'pay_per_use',
      costUsd: subscription ? null : record.cost,
      ...(record.quota ? { quota: record.quota } : {}),
      ...(optimizers.length > 0
        ? { optimizers: { savedTokens: optSaved, percent: optBefore ? round((optSaved / optBefore) * 100) : null, costSavedUsd: record.tokensUnknown ? null : optCost } }
        : {}),
      ...(compactor && compactor.outcome !== 'disabled' && compactor.outcome !== 'unchecked'
        ? {
            compactor: {
              savedTokens: savings.compactor?.tokensSaved ?? 0,
              percent: compactor.tokensBefore > 0 ? round(((savings.compactor?.tokensSaved ?? 0) / compactor.tokensBefore) * 100) : null,
              summaryCostUsd: compactor.summary?.costUsd ?? 0,
            },
          }
        : {}),
      ...(record.cachedInputTokens !== undefined ? { cache: { readTokens: record.cachedInputTokens, savedUsd: savings.cache.inputTokens > 0 ? savings.cache.cost : null } } : {}),
      comparison: comparison(record, requested, models),
      routing: { calls: routing, costUsd: routing.length > 0 ? sumKnown(routing.map((c) => c.costUsd)) : overheadCost(recap.overhead, trace.length > 0) },
      ...requestTotal([record, ...own]),
    },
  };
}
