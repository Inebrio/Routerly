import type { ModelConfig, TraceEntry } from '@routerly/shared';
import { calculateCost } from '../../lib/cost.js';
import { typesafeDecide } from './typesafe.js';
import type { DecisionOptions, DecisionQuestion, DecisionResult, SafeDecision } from './types.js';

export type { DecisionQuestion, DecisionAnswer, DecisionResult, DecisionOptions, SafeDecision } from './types.js';

type Decide = (model: ModelConfig, state: string, questions: Record<string, DecisionQuestion>, opts?: DecisionOptions) => Promise<DecisionResult>;

const VENDORS: Record<string, Decide> = { typesafe: typesafeDecide };

/** Ask a decision model. Throws on any failure; features must use decideSafe. */
export function decide(model: ModelConfig, state: string, questions: Record<string, DecisionQuestion>, opts?: DecisionOptions): Promise<DecisionResult> {
  const vendor = VENDORS[model.provider];
  if (!vendor) return Promise.reject(new Error(`Provider "${model.provider}" is not a decision provider`));
  return vendor(model, state, questions, opts);
}

/** Never throws: a decision-model problem must never fail the client request. */
export async function decideSafe(model: ModelConfig, state: string, questions: Record<string, DecisionQuestion>, opts?: DecisionOptions): Promise<SafeDecision> {
  const t0 = Date.now();
  try {
    return { ok: true, result: await decide(model, state, questions, opts) };
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return { ok: false, error: err instanceof Error ? err.message : String(err), latencyMs: Date.now() - t0, timedOut };
  }
}

/**
 * The one trace entry every feature emits for a decision call, so cost, latency and failure look the same
 * wherever a decision model is used. A failure is a normal entry (the request was served anyway).
 * `totalCostUsd` is the cost of its usage record: 0 on a failure, null when the price is not tracked.
 */
export function decisionTraceEntry(model: ModelConfig, outcome: SafeDecision): TraceEntry {
  if (outcome.ok) {
    const { inputTokens, outputTokens, latencyMs } = outcome.result;
    return { panel: 'router-response', message: 'decision:ok', details: { model: model.id, latencyMs, inputTokens, outputTokens, totalCostUsd: calculateCost(inputTokens, outputTokens, model) } };
  }
  return { panel: 'router-response', message: 'decision:error', details: { model: model.id, latencyMs: outcome.latencyMs, timedOut: outcome.timedOut, error: outcome.error, totalCostUsd: 0 } };
}
