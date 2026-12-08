import type { CallSummary } from '@routerly/shared';
import { fmtUsd } from './fmt.js';
import { effortReasonText, skipReasonText } from './call-config.js';

const n = (v: number | null | undefined): string => (v == null ? 'n/a' : v.toLocaleString());
const usd = (v: number | null | undefined): string => (v == null ? 'unknown' : `${fmtUsd(v, 6)} USD`);

/** Lines of `routerly report call`: the service's CallSummary worded for the terminal (the service sends codes and numbers). */
export function callSummaryLines(s: CallSummary): string[] {
  const out: string[] = [];
  if (!s.request || !s.decision) {
    out.push(`${s.callType} call${s.purpose ? ` (${s.purpose})` : ''}: ${s.response.modelId}, ${s.response.outcome}`);
    out.push(`  Tokens out ${n(s.response.outputTokens)}, ${s.response.providerMs} ms, cost ${s.cost.billing === 'subscription' ? 'subscription (quota)' : usd(s.cost.costUsd)}`);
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
  if (e.before != null) out.push(`  Estimate (Routerly): ${n(e.before)} before${e.afterOptimizers != null ? `, ${n(e.afterOptimizers)} after optimizers` : ''}${e.afterCompactor != null ? `, ${n(e.afterCompactor)} after compactor` : ''}`);
  const asked = [q.effort && `effort ${q.effort}`, q.verbosity && `verbosity ${q.verbosity}`, q.maxOutputTokens != null && `max output ${q.maxOutputTokens}`, q.thinking && `thinking ${q.thinking}`].filter(Boolean);
  out.push(`  Settings asked: ${asked.length > 0 ? asked.join(', ') : 'none'}`);
  out.push('Decision');
  if (d.reason === 'not_served') out.push(`  Not served: Routerly refused the call before calling any model${s.response.error ? ` (${s.response.error})` : ''}`);
  else out.push(`  Served by ${d.servedModel}${d.changed === true ? ' (changed by the router)' : d.changed === false ? '' : ' (change unknown)'}; reason: ${d.reason}${d.decisivePolicy ? ` (${d.decisivePolicy.type}, weight ${d.decisivePolicy.weight}, advantage ${d.decisivePolicy.advantage})` : ''}${d.tie ? `, tie between ${d.tie.models.join(', ')}` : ''}`);
  out.push(`  Attempts ${d.attempts}${d.tier ? `, tier ${d.tier}` : ''}${d.applied ? `, applied ${Object.entries(d.applied).map(([k, v]) => `${k} ${v}`).join(', ')}` : ''}${d.skipped ? `, skipped ${d.skipped.map((x) => `${x.setting} (${skipReasonText(x.reason)})`).join(', ')}` : ''}${d.effortReason ? `, effort ${effortReasonText(d.effortReason)}` : ''}`);
  out.push('Response');
  out.push(`  ${r.outcome}${r.error ? `: ${r.error}` : ''}; ${n(r.outputTokens)} tokens out${r.stopReason ? `, stop ${r.stopReason}` : ''}${r.toolCalls != null ? `, ${r.toolCalls} tool calls` : ''}`);
  out.push(`  Provider ${r.providerMs} ms${r.ttftMs != null ? `, first token ${r.ttftMs} ms` : ''}${r.routingMs != null ? `, routing ${r.routingMs} ms (sum of its calls)` : ''}`);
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
  for (const k of c.routing.calls) out.push(`    ${k.purpose ?? 'routing'} ${k.modelId} ${n(k.inputTokens)}/${n(k.outputTokens)} tokens ${usd(k.costUsd)} ${k.latencyMs} ms${k.policyWeight != null ? ` weight ${k.policyWeight}` : ''} ${k.outcome}`);
  return out;
}
