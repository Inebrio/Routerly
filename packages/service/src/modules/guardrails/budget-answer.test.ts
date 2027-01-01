import { describe, it, expect, vi } from 'vitest'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { applyJudgeBudget, judgeBudgetAnswer, JUDGE_BUDGET_MESSAGE } from './budget-answer.js'

const bodies = {
  openai: { error: { message: JUDGE_BUDGET_MESSAGE, type: 'insufficient_quota' } },
  anthropic: { type: 'error', error: { type: 'rate_limit_error', message: JUDGE_BUDGET_MESSAGE } },
}

describe('judge over budget', () => {
  it.each(['openai', 'anthropic'] as const)('%s: 429 in the protocol shape and a blocked/budget outcome, for both phases', (protocol) => {
    for (const target of ['request', 'response'] as const) {
      const answer = judgeBudgetAnswer(protocol, target, true)
      expect(answer.result).toEqual({ kind: 'block', status: 429, body: bodies[protocol] })
      expect(answer.outcome).toEqual({ outcome: 'blocked', blockedBy: 'budget' })
      expect(answer.trace).toEqual({
        panel: target,
        message: target === 'request' ? 'guardrail:triggered' : 'guardrail:response-triggered',
        details: { rule: 'budget', target, block: true, log: false, blockMessage: JUDGE_BUDGET_MESSAGE },
      })
    }
  })

  it('a skipped orchestrator candidate is traced as not blocking', () => {
    expect(judgeBudgetAnswer('openai', 'request', false).trace.details).toMatchObject({ block: false })
  })

  it('applied to the request: sets the result and the marks usage and the tool loop read, and traces it', () => {
    const emit = vi.fn()
    const ctx = { protocol: 'openai', emit } as unknown as ProxyContext
    const result = applyJudgeBudget(ctx, 'response', true)
    expect(ctx.result).toBe(result)
    expect(ctx.blockedBy).toBe('budget')
    expect(ctx.judgeOverBudget).toBe(true)
    expect(emit).toHaveBeenCalledWith(judgeBudgetAnswer('openai', 'response', true).trace)
  })
})
