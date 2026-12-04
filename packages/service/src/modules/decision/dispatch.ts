import { isDecisionModel, type ModelConfig, type TraceEntry } from '@routerly/shared';
import { calculateCost } from '../../lib/cost.js';
import { chatDecide } from './chat.js';
import { typesafeDecide } from './typesafe.js';
import type { DecisionOptions, DecisionQuestion, DecisionResult, SafeDecision } from './types.js';

export type { DecisionQuestion, DecisionAnswer, DecisionResult, DecisionOptions, SafeDecision } from './types.js';

type Decide = (model: ModelConfig, state: string, questions: Record<string, DecisionQuestion>, opts?: DecisionOptions) => Promise<DecisionResult>;

/** Decision providers with their own protocol. Any other model is a decision model only when its operator declared it (ROUT-1105): chat. */
const VENDORS: Record<string, Decide> = { typesafe: typesafeDecide };

/** Ask a decision model. Throws on any failure; features must use decideSafe. */
export function decide(model: ModelConfig, state: string, questions: Record<string, DecisionQuestion>, opts?: DecisionOptions): Promise<DecisionResult> {
  const vendor = VENDORS[model.provider] ?? (isDecisionModel(model) ? chatDecide : undefined);
  if (!vendor) return Promise.reject(new Error(`Model "${model.id}" is not a decision model`));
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

/** A network failure of the decision service ("fetch failed", ECONNREFUSED...), told apart from an error the service answered with. */
const NETWORK_ERROR = /fetch failed|failed to fetch|econn|enotfound|eai_again|etimedout|socket|network/i;

/** The code of a failed decision call, for the operator's screen: the raw error stays in `error`. */
export function decisionErrorCode(outcome: Extract<SafeDecision, { ok: false }>): 'timeout' | 'unreachable' | 'upstream_error' {
  return outcome.timedOut ? 'timeout' : NETWORK_ERROR.test(outcome.error) ? 'unreachable' : 'upstream_error';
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
  return { panel: 'router-response', message: 'decision:error', details: { model: model.id, latencyMs: outcome.latencyMs, timedOut: outcome.timedOut, code: decisionErrorCode(outcome), error: outcome.error, totalCostUsd: 0 } };
}
