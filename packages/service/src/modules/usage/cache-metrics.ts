/**
 * Prompt-cache and quota measures over usage records (ROUT-1259): the one definition read by GET /api/usage
 * (`cacheQuota=1`), the CLI report, the MCP usage tools, the dashboard and the alerts. Computed when read, with
 * the current quota weights: changing a weight changes the history too, nothing is stored.
 */
import type { CacheQuotaMetrics, CacheQuotaSummary, EffectiveQuotaWeights, ModelInstance, UsageRecord } from '@routerly/shared';
import { hasCacheData, isCompletionCall, uncachedInputTokens } from '@routerly/shared';
import { effectiveQuotaWeights } from '../routing/quota-price.js';
import { classifyQuotaRecords, hourOf, type QuotaConfig } from './quota-consumption.js';

export interface CacheQuotaInput extends QuotaConfig {
  /** The records the usage filters kept: every measure is counted on them. */
  records: UsageRecord[];
  /** The same window before the model, token, outcome, status and type filters: routing calls and task sequences. */
  context: UsageRecord[];
  /** The records of the last 60 minutes under the same filters. */
  lastHour: UsageRecord[];
  /** Every record of the window on every router, or null when the caller does not see every router. */
  allInWindow: UsageRecord[] | null;
}

type Weighed = { r: UsageRecord; kind: 'weighted' | 'unweighted' | 'unknown' | 'unclassified'; tokens?: number; connectionId?: string };

const round = (n: number) => Math.round(n * 1e6) / 1e6;
const ratio = (a: number, b: number) => (b > 0 ? round(a / b) : null);
const modelKey = (r: UsageRecord) => r.modelId ?? (r as { model?: string }).model ?? 'unknown';
const isClientAnswer = (r: UsageRecord) => r.outcome === 'success' && isCompletionCall(r.callType);
const sum = (list: Weighed[]) => list.reduce((s, w) => s + (w.tokens ?? 0), 0);

/** Quota tokens of one call, or null when a component that carries tokens has no weight. */
function quotaTokensOf(r: UsageRecord, w: EffectiveQuotaWeights): number | null {
  const parts: [number, number | null][] = hasCacheData(r)
    ? [[uncachedInputTokens(r)!, w.input.value], [r.cachedInputTokens ?? 0, w.cacheRead.value], [r.cacheCreationInputTokens ?? 0, w.cacheWrite.value], [r.outputTokens ?? 0, w.output.value]]
    : [[r.inputTokens ?? 0, w.input.value], [r.outputTokens ?? 0, w.output.value]];
  let total = 0;
  for (const [tokens, weight] of parts) {
    if (tokens === 0) continue;
    if (weight === null) return null;
    total += tokens * weight;
  }
  return total;
}

export function cacheQuotaSummary(input: CacheQuotaInput): CacheQuotaSummary {
  const { records, context, lastHour, allInWindow } = input;
  const instances = new Map<string, ModelInstance>(input.instances.map(i => [i.id, i]));
  const connections = new Map(input.connections.map(c => [c.id, c]));
  const weights = new Map<string, EffectiveQuotaWeights>();

  const weigh = (list: UsageRecord[]): Weighed[] => {
    const { quota, unclassified } = classifyQuotaRecords(list, input);
    const out: Weighed[] = unclassified.map(r => ({ r, kind: 'unclassified' }));
    for (const r of quota) {
      if (r.tokensUnknown) { out.push({ r, kind: 'unknown' }); continue; }
      const instance = instances.get(modelKey(r))!;
      let w = weights.get(instance.id);
      if (!w) weights.set(instance.id, w = effectiveQuotaWeights(instance, connections.get(instance.connectionId)));
      const tokens = quotaTokensOf(r, w);
      out.push(tokens === null ? { r, kind: 'unweighted' } : { r, kind: 'weighted', tokens, connectionId: instance.connectionId });
    }
    return out;
  };
  const weighed = weigh(records);
  const weighedLastHour = weigh(lastHour).filter(w => w.kind === 'weighted');
  let connectionTotals: Map<string, number> | null = null;
  if (allInWindow) {
    connectionTotals = new Map();
    for (const w of weigh(allInWindow)) {
      if (w.kind === 'weighted') connectionTotals.set(w.connectionId!, (connectionTotals.get(w.connectionId!) ?? 0) + w.tokens!);
    }
  }

  // Task sequences and routing calls come from the context, so a model or type filter does not cut them.
  const sequences = new Map<string, UsageRecord[]>();
  for (const r of context) {
    if (!r.taskId || !isClientAnswer(r)) continue;
    const seq = sequences.get(r.taskId) ?? [];
    seq.push(r);
    sequences.set(r.taskId, seq);
  }
  for (const seq of sequences.values()) seq.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
  const routingByTrace = new Map<string, number>();
  const routingWithoutTrace: UsageRecord[] = [];
  for (const r of context) {
    if (r.callType !== 'routing') continue;
    if (r.traceId) routingByTrace.set(r.traceId, (routingByTrace.get(r.traceId) ?? 0) + 1);
    else routingWithoutTrace.push(r);
  }

  const metrics = (scope: 'total' | 'router' | 'model', id?: string): CacheQuotaMetrics => {
    const inGroup = (r: UsageRecord) => scope === 'total' || (scope === 'router' ? r.routerId === id : modelKey(r) === id);
    const client = records.filter(r => inGroup(r) && isClientAnswer(r));

    let read = 0, measuredInput = 0, callsWithoutCacheData = 0, requestsWithoutTrace = 0, callsWithoutTask = 0;
    // traceId -> cache writes of the request, undefined when no call of it reported writes.
    const requests = new Map<string, number | undefined>();
    const tasks = new Set<string>();
    for (const r of client) {
      if (!hasCacheData(r)) callsWithoutCacheData++;
      else if (!r.tokensUnknown) { read += r.cachedInputTokens ?? 0; measuredInput += r.inputTokens; }
      if (r.traceId) {
        const prev = requests.get(r.traceId);
        requests.set(r.traceId, r.cacheCreationInputTokens === undefined ? prev : (prev ?? 0) + r.cacheCreationInputTokens);
      } else requestsWithoutTrace++;
      if (r.taskId) tasks.add(r.taskId); else callsWithoutTask++;
    }
    const writes = [...requests.values()].filter((v): v is number => v !== undefined);

    // On a model, a switch counts when it lands on that model.
    let switches = 0;
    for (const task of tasks) {
      const seq = sequences.get(task) ?? [];
      for (let i = 1; i < seq.length; i++) {
        const to = modelKey(seq[i]!);
        if (to !== modelKey(seq[i - 1]!) && (scope !== 'model' || to === id)) switches++;
      }
    }
    let routingCalls = 0;
    for (const trace of requests.keys()) routingCalls += routingByTrace.get(trace) ?? 0;

    const mine = weighed.filter(w => inGroup(w.r));
    const weightedCalls = mine.filter(w => w.kind === 'weighted');
    const quotaTokens = weightedCalls.length ? round(sum(weightedCalls)) : null;
    const lastHourCalls = weighedLastHour.filter(w => inGroup(w.r));
    const byHour = new Map<string, number>();
    for (const w of weightedCalls) {
      const hour = hourOf(new Date(w.r.timestamp)).toISOString();
      byHour.set(hour, (byHour.get(hour) ?? 0) + w.tokens!);
    }
    let peak: { hour: string; tokens: number } | null = null;
    for (const [hour, tokens] of [...byHour].sort(([a], [b]) => a.localeCompare(b))) {
      if (!peak || tokens > peak.tokens) peak = { hour, tokens };
    }
    let quotaShare: number | null = null;
    if (connectionTotals && scope !== 'total' && quotaTokens !== null) {
      const used = new Set(weightedCalls.map(w => w.connectionId!));
      quotaShare = ratio(quotaTokens, [...used].reduce((s, c) => s + (connectionTotals.get(c) ?? 0), 0));
    }

    return {
      hitRate: ratio(read, measuredInput),
      callsWithoutCacheData,
      requests: requests.size,
      requestsWithoutTrace,
      cacheWriteTokensPerMessage: writes.length ? round(writes.reduce((s, v) => s + v, 0) / writes.length) : null,
      requestsWithCacheWrites: writes.length,
      tasks: tasks.size,
      callsWithoutTask,
      modelSwitchesPerTask: ratio(switches, tasks.size),
      routingCallsPerRequest: ratio(routingCalls, requests.size),
      // A routing call without a traceId has no request to join: it belongs to its router, never to a model.
      routingCallsWithoutTrace: scope === 'model' ? 0 : routingWithoutTrace.filter(inGroup).length,
      quotaCalls: mine.filter(w => w.kind !== 'unclassified').length,
      quotaTokens,
      quotaTokensLastHour: lastHourCalls.length ? round(sum(lastHourCalls)) : null,
      quotaTokensPeakHour: peak && { hour: peak.hour, tokens: round(peak.tokens) },
      quotaShare,
      unweightedCalls: mine.filter(w => w.kind === 'unweighted').length,
      unknownTokenCalls: mine.filter(w => w.kind === 'unknown').length,
      unclassifiedCalls: mine.filter(w => w.kind === 'unclassified').length,
    };
  };

  const byRouter: Record<string, CacheQuotaMetrics> = {};
  for (const id of new Set(records.map(r => r.routerId))) byRouter[id] = metrics('router', id);
  const byModel: Record<string, CacheQuotaMetrics> = {};
  for (const id of new Set(records.map(modelKey))) byModel[id] = metrics('model', id);
  return { total: metrics('total'), byRouter, byModel };
}
