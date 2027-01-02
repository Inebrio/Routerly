/**
 * The one answer of the proxy pipeline to a guardrail judge over its budget, on the request and on the JSON
 * response (RLY-739): the 429, what usage records and the trace entry.
 */
import type { TraceEntry } from '@routerly/shared';
import type { ProxyContext, ProxyResult } from '../reverse-proxy/context.js';
import { budgetLimitBlock, type ErrorProtocol } from '../../lib/protocol-errors.js';

export const JUDGE_BUDGET_MESSAGE = 'Usage limit exceeded by content-guardrail check.';

/**
 * `final` is false for an orchestrator candidate that is skipped for the next one: its entry explains the skip
 * and does not count as a block of the request.
 */
export function judgeBudgetAnswer(protocol: ErrorProtocol, target: 'request' | 'response', final: boolean): {
  result: ProxyResult;
  outcome: { outcome: 'blocked'; blockedBy: 'budget' };
  trace: TraceEntry;
} {
  return {
    result: budgetLimitBlock(protocol, JUDGE_BUDGET_MESSAGE),
    outcome: { outcome: 'blocked', blockedBy: 'budget' },
    trace: {
      panel: target,
      message: target === 'request' ? 'guardrail:triggered' : 'guardrail:response-triggered',
      details: { rule: 'budget', target, block: final, log: false, blockMessage: JUDGE_BUDGET_MESSAGE },
    },
  };
}

/** Puts the answer on a pipeline request. `judgeOverBudget` says the model is not the one over its limit. */
export function applyJudgeBudget(ctx: ProxyContext, target: 'request' | 'response', final: boolean): ProxyResult {
  const answer = judgeBudgetAnswer(ctx.protocol, target, final);
  ctx.blockedBy = answer.outcome.blockedBy; // recorded by usage.finalize (ROUT-532)
  ctx.judgeOverBudget = true;
  ctx.result = answer.result;
  ctx.emit?.(answer.trace);
  return answer.result;
}
