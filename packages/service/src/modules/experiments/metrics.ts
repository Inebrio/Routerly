import type {
  ExperimentConfig,
  ExperimentMetrics,
  ExperimentVariantMetrics,
  RouterConfig,
  UsageRecord,
} from '@routerly/shared';
import { DEFAULT_MIN_SAMPLES_PER_VARIANT, isCompletionCall, streamedTtftMs } from '@routerly/shared';
import { subscriptionFields } from '../usage/timeline.js';

/** 95th percentile of a list, 0 when empty. Same nearest-rank method the usage route uses. */
function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[Math.max(0, idx)] ?? 0;
}

function avg(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((s, n) => s + n, 0) / values.length;
}

/** A record the comparison counts: the client's own chat/completion calls, never
 * the gateway overhead (routing, guardrail, judge, compaction, rewrite) nor the
 * non-chat request types (embeddings, rerank, images, audio). */
function entersComparison(r: UsageRecord): boolean {
  if (!isCompletionCall(r.callType)) return false;
  return r.requestType === undefined || r.requestType === 'chat' || r.requestType === 'completion';
}

/** A record of this experiment: tagged with its id, or made with one of its own
 * tokens even when the record carries no experimentId. */
function belongsToExperiment(r: UsageRecord, experiment: ExperimentConfig): boolean {
  if (r.experimentId === experiment.id) return true;
  return r.experimentId === undefined
    && r.tokenId !== undefined
    && experiment.tokens.some(t => t.id === r.tokenId);
}

/**
 * Reads the experiment's arms out of the usage log.
 *
 * Pure: it takes the records rather than loading them, so the route decides the
 * window and the tests stay honest. Only calls the experiment itself routed are
 * counted, and only the client's own calls: the router's own decisions, the
 * guardrail passes and the judge's verdicts are gateway overhead and would make
 * the cheap variant look expensive for no reason the operator can act on.
 * Everything else that belongs to the experiment is reported as uncountedRecords
 * so the operator can see what the comparison leaves out.
 */
export function computeExperimentMetrics(
  experiment: ExperimentConfig,
  records: UsageRecord[],
  routers: RouterConfig[] = [],
): ExperimentMetrics {
  const minSamples = experiment.minSamplesPerVariant ?? DEFAULT_MIN_SAMPLES_PER_VARIANT;
  const counted = (r: UsageRecord) => r.experimentId === experiment.id && entersComparison(r);
  const mine = records.filter(counted);
  const uncountedRecords = records.filter(r => belongsToExperiment(r, experiment) && !counted(r)).length;

  const variants: ExperimentVariantMetrics[] = experiment.variants.map(variant => {
    const rows = mine.filter(r => r.experimentVariantId === variant.id);
    const errors = rows.filter(r => r.outcome !== 'success' && r.outcome !== 'blocked').length;
    const cost = rows.reduce((s, r) => s + (r.cost ?? 0), 0);
    const latencies = rows.map(r => r.latencyMs).filter((n): n is number => typeof n === 'number');
    const ttfts = rows.map(streamedTtftMs).filter((n): n is number => typeof n === 'number');
    const answerTtfts = rows.map(r => r.answerTtftMs).filter((n): n is number => typeof n === 'number');
    // The judge keeps a running tally on the experiment, not a score per usage
    // record, so this pair is lifetime while everything else follows the window.
    const tally = experiment.judgeScores?.[variant.id];
    const name = variant.name ?? routers.find(p => p.id === variant.routerId)?.name;

    return {
      variantId: variant.id,
      routerId: variant.routerId,
      ...(name !== undefined ? { name } : {}),
      calls: rows.length,
      errors,
      errorRate: rows.length > 0 ? errors / rows.length : 0,
      cost,
      avgCostPerCall: rows.length > 0 ? cost / rows.length : 0,
      ...subscriptionFields(rows),
      inputTokens: rows.reduce((s, r) => s + r.inputTokens, 0),
      outputTokens: rows.reduce((s, r) => s + r.outputTokens, 0),
      avgLatencyMs: avg(latencies),
      p95LatencyMs: p95(latencies),
      ...(ttfts.length > 0 ? { avgTtftMs: avg(ttfts) } : {}),
      ...(answerTtfts.length > 0 ? { avgAnswerTtftMs: avg(answerTtfts) } : {}),
      judgedCalls: tally?.count ?? 0,
      ...(tally && tally.count > 0 ? { avgScore: tally.totalScore / tally.count } : {}),
      enoughSamples: rows.length >= minSamples,
    };
  });

  return {
    experimentId: experiment.id,
    minSamplesPerVariant: minSamples,
    totalCalls: mine.length,
    uncountedRecords,
    ...subscriptionFields(mine),
    variants,
    // An experiment with no variants is never ready: there is nothing to compare.
    ready: variants.length > 0 && variants.every(v => v.enoughSamples),
  };
}

/** Thrown when a window bound is present but not a valid date; the route answers 400. */
export class InvalidWindowError extends Error {
  constructor(readonly bound: 'from' | 'to', readonly value: string) {
    super(`Invalid '${bound}' bound: ${value}`);
  }
}

/**
 * Narrows usage records to a from/to window, the semantics the metrics routes
 * share: an absent or empty bound means no limit, a date-only bound (`YYYY-MM-DD`)
 * covers the whole day, an invalid bound is an error rather than an empty window.
 */
export function filterByWindow(records: UsageRecord[], from?: string, to?: string): UsageRecord[] {
  let since: Date | null = null;
  let until: Date | null = null;
  if (from) {
    since = new Date(from);
    if (Number.isNaN(since.getTime())) throw new InvalidWindowError('from', from);
    if (from.length <= 10) since.setHours(0, 0, 0, 0);
  }
  if (to) {
    until = new Date(to);
    if (Number.isNaN(until.getTime())) throw new InvalidWindowError('to', to);
    if (to.length <= 10) until.setHours(23, 59, 59, 999);
  }
  if (!since && !until) return records;
  return records.filter(r => {
    const ts = new Date(r.timestamp);
    return (!since || ts >= since) && (!until || ts <= until);
  });
}
