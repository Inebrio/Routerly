import { describe, it, expect } from 'vitest';
import type { CallSummary } from '@routerly/shared';
import { callSummaryLines } from './call-summary.js';

const summary = (over: Partial<CallSummary['cost']> = {}): CallSummary => ({
  recordId: 'r1', callType: 'completion',
  request: { auto: false, model: 'big', messages: 4, tools: 0, inputTokens: 1000, cachedInputTokens: 600, cacheCreationInputTokens: null, estimate: { before: 900, afterOptimizers: 700, afterCompactor: null }, effort: 'high', stream: false },
  decision: { servedModel: 'cheap', changed: true, reason: 'policy', decisivePolicy: { type: 'cheapest', weight: 0.6, advantage: 0.36 }, attempts: 1, tier: 'low' },
  response: { outcome: 'success', outputTokens: 100, stopReason: 'end_turn', providerMs: 800, routingMs: null, modelId: 'cheap' },
  cost: { billing: 'pay_per_use', costUsd: 0.0012, comparison: { modelId: 'big', costUsd: 0.012, deltaUsd: 0.0108, deltaPercent: 90 }, routing: { calls: [], costUsd: 0 }, ...over },
});

describe('callSummaryLines', () => {
  it('words the four sections and labels estimates apart from the provider count', () => {
    const text = callSummaryLines(summary()).join('\n');
    expect(text).toMatch(/Request[\s\S]*Decision[\s\S]*Response[\s\S]*Cost/);
    expect(text).toContain('changed by the router');
    expect(text).toContain('reason: policy (cheapest');
    expect(text).toContain('Input tokens (provider): 1,000');
    expect(text).toContain('Estimate (Routerly): 900 before, 700 after optimizers');
    expect(text).toContain('Against big');
  });

  it('a subscription never shows $0 and a missing comparison says why', () => {
    const text = callSummaryLines(summary({ billing: 'subscription', costUsd: null, comparison: { gap: 'subscription' } })).join('\n');
    expect(text).toContain('Subscription: paid by quota');
    expect(text.split('\n').find((l) => l.includes('Subscription'))).not.toMatch(/USD/);
    expect(text).toContain('not available (subscription)');
  });

  it('the decision line says where the effort came from under fixed effort per task, and nothing when off (ROUT-1251)', () => {
    const on = summary();
    on.decision = { ...on.decision!, applied: { effort: 'high' }, effortReason: 'changed' };
    expect(callSummaryLines(on).join('\n')).toContain('Attempts 1, tier low, applied effort high, effort decided again: configuration changed');
    expect(callSummaryLines(summary()).join('\n')).not.toMatch(/effort (kept|decided|first|not remembered|reason)/);
  });

  it('a call refused before any model was called is not "served by" (ROUT-1089)', () => {
    const s = summary();
    s.decision = { servedModel: 'cheap', changed: false, reason: 'not_served', attempts: 0 };
    s.response = { ...s.response, outcome: 'error', error: 'provider_limit_paused' };
    const text = callSummaryLines(s).join('\n');
    expect(text).toContain('Not served: Routerly refused the call before calling any model (provider_limit_paused)');
    expect(text).not.toContain('Served by');
  });

  it('an own call points to its client request', () => {
    const own: CallSummary = { recordId: 'k', callType: 'routing', purpose: 'llm', parent: { traceId: 't', recordId: 'p' }, response: { outcome: 'success', outputTokens: 5, providerMs: 10, routingMs: null, modelId: 'small' }, cost: { billing: 'pay_per_use', costUsd: 0.001, routing: { calls: [], costUsd: null } } };
    expect(callSummaryLines(own).join('\n')).toContain('Belongs to the client request p');
  });
});
