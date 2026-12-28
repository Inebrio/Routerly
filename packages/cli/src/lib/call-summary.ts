import type { CallSummary, ExperimentPickReason, RoutingMemoryStat } from '@routerly/shared';
import { fmtUsd, fmtSubscription } from './fmt.js';
import { effortReasonText, passbackText, reasoningRemovedText, skipReasonText } from './call-config.js';

const n = (v: number | null | undefined): string => (v == null ? 'n/a' : v.toLocaleString());
const usd = (v: number | null | undefined): string => (v == null ? 'unknown' : `${fmtUsd(v, 6)} USD`);

const TOTAL_GAP: Record<NonNullable<CallSummary['response']['totalUnavailable']>, string> = {
  no_trace: 'trace not recorded',
  own_call: "Routerly's own call, the total is on the client request",
};
const TTFT_GAP: Record<NonNullable<CallSummary['response']['ttftUnavailable']>, string> = {
  not_streamed: 'not streamed', not_measured: 'not measured by this lane', no_output: 'no output',
};
const ANSWER_GAP: Record<NonNullable<CallSummary['response']['answerTtftUnavailable']>, string> = {
  ...TTFT_GAP, no_answer: 'only reasoning arrived',
};
const REASONING_GAP: Record<NonNullable<CallSummary['response']['reasoningMsUnavailable']>, string> = {
  ...ANSWER_GAP, hidden: 'not streamed by the provider',
};
const SPEED_GAP: Record<NonNullable<CallSummary['response']['tokensPerSecUnavailable']>, string> = {
  tokens_unknown: 'tokens not reported by the provider',
  no_output: 'no output',
  not_streamed: 'not streamed',
  not_measured: 'first token not measured by this lane',
  single_chunk: 'the answer arrived in a single chunk',
  not_recorded: 'not recorded (call written before 0.6.2)',
};

/** First answer token and reasoning time (ROUT-1331); nothing when the service sends neither. */
function answerTiming(r: CallSummary['response']): string {
  const part = (label: string, ms: number | undefined, why: string | undefined) =>
    ms !== undefined ? `, ${label} ${ms} ms` : why !== undefined ? `, ${label} ${why}` : '';
  return part('first answer token', r.answerTtftMs, r.answerTtftUnavailable && ANSWER_GAP[r.answerTtftUnavailable])
    + part('reasoning', r.reasoningMs, r.reasoningMsUnavailable && REASONING_GAP[r.reasoningMsUnavailable]);
}

/** Reasoning is a subset of the output tokens (ROUT-1330): n/a when not measured. */
function reasoningTokensText(r: CallSummary['response']): string {
  if (r.reasoningTokens !== undefined) return ` (reasoning ${n(r.reasoningTokens)}, ${r.reasoningTokensSource})`;
  return answerTiming(r) ? ' (reasoning n/a)' : '';
}

/** Total, provider, first token and generation speed of a call (ROUT-1297): a missing value says why, never a number. */
function timingLine(r: CallSummary['response']): string {
  const total = r.totalMs != null ? `${r.totalMs} ms` : `not available: ${TOTAL_GAP[r.totalUnavailable ?? 'no_trace']}`;
  const ttft = r.ttftMs != null ? `${r.ttftMs} ms` : TTFT_GAP[r.ttftUnavailable ?? 'not_measured'];
  const speed = r.tokensPerSec != null ? `${r.tokensPerSec} tok/s` : `not available: ${SPEED_GAP[r.tokensPerSecUnavailable ?? 'not_measured']}`;
  return `  Total ${total}, provider ${r.providerMs} ms, first token ${ttft}${answerTiming(r)}, generation ${speed}${r.routingMs != null ? `, routing ${r.routingMs} ms (sum of its calls)` : ''}`;
}

/** Cost of the whole request: known costs summed, what is left out said apart (ROUT-1297). */
function requestTotalLine(c: CallSummary['cost']): string {
  // A subscription is never $0: with nothing else to pay, the total is the quota alone.
  if (c.requestTotalUsd === 0 && c.requestTotalExcludes.includes('subscription')) return `  Request total: subscription quota only, over ${c.requestTotalCalls} calls`;
  return `  Request total ${c.requestTotalUsd != null ? usd(c.requestTotalUsd) : 'unknown'} over ${c.requestTotalCalls} calls`
    + `${c.requestTotalExcludes.includes('subscription') ? ' (plus subscription quota)' : ''}`
    + `${c.requestTotalExcludes.includes('cost_unknown') ? ' (partial: some costs unknown)' : ''}`;
}

/** Why the decision policy abstained (service codes); an unknown code is printed as it is. */
const ABSTAINED_TEXT: Record<string, string> = {
  uncertain: 'confidence below the threshold',
  unavailable: 'decision model not reachable or too slow',
  skipped: 'does not apply to this request',
  no_intent: 'the request fits no intent',
  no_candidate: 'no candidate of the intent is active',
};

const PICK_TEXT: Record<ExperimentPickReason, string> = {
  only_variant: 'the only usable variant',
  round_robin: 'round robin, its turn',
  weighted_draw: 'drawn by weight',
  sticky_kept: 'sticky, the caller keeps the variant it had',
  sticky_first_draw: 'sticky, first call of the caller: drawn by weight and remembered',
  sticky_no_key: 'sticky, but the request carried nothing to recognise the caller: drawn by weight',
};

/** The Experiment section (ROUT-1304): names when the caller may read experiments (routers: names from GET /api/routers), ids otherwise. */
function experimentLines(x: NonNullable<CallSummary['experiment']>, routers: ReadonlyMap<string, string>): string[] {
  const variant = x.variantId === undefined ? 'not recorded' : `${x.variantName ?? x.variantId}${x.variantDeleted ? ' (deleted)' : ''}`;
  const router = routers.get(x.routerId) ?? x.routerId;
  // A variant without a name of its own already carries its router's name: not said twice.
  return [
    'Experiment',
    `  ${x.name ?? x.id}${x.deleted ? ' (deleted)' : ''}: variant ${variant}${x.variantName === router ? '' : `, router ${router}`}`,
    `  Variant chosen: ${x.pick ? PICK_TEXT[x.pick] : 'not recorded (call made before the reason was recorded)'}`,
  ];
}

/** Where the routing memory stood on a routing call (ROUT-1301); no_identity has no numbers to show. The cache read only when the provider reported some. */
export function routingMemoryText(m: RoutingMemoryStat, cachedInputTokens?: number | null): string {
  if (m.state === 'no_identity') return 'memory no identity';
  return `memory turn ${m.turn} (${m.loggedTurns} logged, ${m.state})${cachedInputTokens ? `, ${n(cachedInputTokens)} tokens read from cache` : ''}`;
}

/** A call, or part of it, that left unread because the router authorises it (RLY-703). Empty when nothing did. */
export const forwardedUnreadText = (reason: string | undefined): string => (reason ? `forwarded unread (${reason})` : '');

/** Lines of `routerly report call`: the service's CallSummary worded for the terminal (the service sends codes and numbers). */
export function callSummaryLines(s: CallSummary, routers: ReadonlyMap<string, string> = new Map()): string[] {
  const out: string[] = [];
  if (!s.request || !s.decision) {
    out.push(`${s.callType} call${s.purpose ? ` (${s.purpose})` : ''}: ${s.response.modelId}, ${s.response.outcome}`);
    out.push(`  Tokens out ${n(s.response.outputTokens)}, cost ${s.cost.billing === 'subscription' ? fmtSubscription(null, { subscriptionCalls: 1, subscriptionOnly: true }, { short: true }) : usd(s.cost.costUsd)}`);
    out.push(timingLine(s.response));
    out.push(`  Belongs to the client request ${s.parent?.recordId ?? s.parent?.traceId ?? 'unknown'}`);
    return out;
  }
  const q = s.request;
  const d = s.decision;
  const r = s.response;
  const c = s.cost;
  out.push('Request');
  out.push(`  Model asked: ${q.auto === true ? 'automatic' : q.model ?? 'unknown'}; ${n(q.messages)} messages, ${q.tools == null ? 'tools n/a' : q.tools > 0 ? `${q.tools} tools` : 'no tools'}${q.stream === null ? '' : q.stream ? ', stream' : ''}`);
  out.push(`  Input tokens (provider): ${n(q.inputTokens)}${q.cachedInputTokens != null ? `, ${n(q.cachedInputTokens)} read from cache` : ''}`);
  const e = q.estimate;
  if (e.before != null) out.push(`  Estimate (Routerly): ${n(e.before)} before${e.afterOptimizers != null ? `, ${n(e.afterOptimizers)} after optimizers` : ''}${e.afterCompactor != null ? `, ${n(e.afterCompactor)} after compactor` : ''}${e.partial ? ' (partial: images, documents or redacted thinking not counted)' : ''}`);
  const asked = [q.effort && `effort ${q.effort}`, q.verbosity && `verbosity ${q.verbosity}`, q.maxOutputTokens != null && `max output ${q.maxOutputTokens}`, q.thinking && `thinking ${q.thinking}`].filter(Boolean);
  out.push(`  Settings asked: ${asked.length > 0 ? asked.join(', ') : 'none'}`);
  if (s.experiment) out.push(...experimentLines(s.experiment, routers));
  out.push('Decision');
  if (d.reason === 'not_served') out.push(`  Not served: Routerly refused the call before calling any model${s.response.error ? ` (${s.response.error})` : ''}`);
  else out.push(`  Served by ${d.servedModel}${d.changed === true ? ' (changed by the router)' : d.changed === false ? '' : ' (change unknown)'}; reason: ${d.reason}${d.decisivePolicy ? ` (${d.decisivePolicy.type}, weight ${d.decisivePolicy.weight}, advantage ${d.decisivePolicy.advantage})` : ''}${d.tie ? `, tie between ${d.tie.models.join(', ')}` : ''}`);
  if (d.abstained) out.push(`  Decision policy: not decided (${ABSTAINED_TEXT[d.abstained.reason] ?? d.abstained.reason})`);
  out.push(`  Attempts ${d.attempts}${d.tier ? `, tier ${d.tier}` : ''}${d.applied ? `, applied ${Object.entries(d.applied).map(([k, v]) => `${k} ${v}`).join(', ')}` : ''}${d.skipped ? `, skipped ${d.skipped.map((x) => `${x.setting} (${skipReasonText(x.reason)})`).join(', ')}` : ''}${d.effortReason ? `, effort ${effortReasonText(d.effortReason)}` : ''}`);
  out.push('Response');
  out.push(`  ${r.outcome}${r.error ? `: ${r.error}` : ''}; ${n(r.outputTokens)} tokens out${reasoningTokensText(r)}${r.stopReason ? `, stop ${r.stopReason}` : ''}${r.toolCalls != null ? `, ${r.toolCalls} tool calls` : ''}`);
  if (r.forwardedUnread) out.push(`  Security checks: ${forwardedUnreadText(r.forwardedUnread)}`);
  if (r.reasoningPassback) out.push(`  Reasoning sent back: ${passbackText(r.reasoningPassback.source, r.reasoningPassback.turns)}`);
  if (r.reasoningRemoved) out.push(`  Reasoning removed: ${reasoningRemovedText(r.reasoningRemoved.reason)}`);
  out.push(timingLine(r));
  out.push('Cost');
  out.push(c.billing === 'subscription'
    ? `  Subscription: paid by quota, not by price${c.quota?.length ? ` (${c.quota.map((w) => `${w.window} ${w.used}/${w.limit} ${w.unit}`).join(', ')})` : ''}`
    : `  ${usd(c.costUsd)}`);
  if (c.optimizers) out.push(`  Optimizers saved ${n(c.optimizers.savedTokens)} tokens (estimate)${c.optimizers.percent != null ? `, ${c.optimizers.percent}%` : ''}`);
  if (c.compactor) out.push(`  Compactor saved ${n(c.compactor.savedTokens)} tokens (estimate)${c.compactor.percent != null ? `, ${c.compactor.percent}%` : ''}, summary ${usd(c.compactor.summaryCostUsd)}`);
  if (c.cache) out.push(`  Prompt cache: ${n(c.cache.readTokens)} tokens read${c.cache.savedUsd != null ? `, saved ${usd(c.cache.savedUsd)}` : ''}`);
  if (c.comparison) out.push('gap' in c.comparison
    ? `  Against the requested model: not available (${c.comparison.gap})`
    : `  Against ${c.comparison.modelId}: it would have cost ${usd(c.comparison.costUsd)} (${c.comparison.deltaUsd >= 0 ? 'saved' : 'extra'} ${usd(Math.abs(c.comparison.deltaUsd))}, ${c.comparison.deltaPercent}%)`);
  out.push(`  Routing: ${c.routing.calls.length} calls, ${usd(c.routing.costUsd)}`);
  out.push(requestTotalLine(c));
  for (const k of c.routing.calls) out.push(`    ${k.purpose ?? 'routing'} ${k.modelId} ${n(k.inputTokens)}/${n(k.outputTokens)} tokens ${usd(k.costUsd)} ${k.latencyMs} ms${k.policyWeight != null ? ` weight ${k.policyWeight}` : ''} ${k.outcome}${k.routingMemory ? ` · ${routingMemoryText(k.routingMemory, k.cachedInputTokens)}` : ''}`);
  return out;
}
