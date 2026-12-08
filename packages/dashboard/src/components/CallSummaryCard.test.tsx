import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CallSummary, RoutingPurpose } from '@routerly/shared';
import { CallSummaryCard } from './CallSummaryCard';
import type { UsageRecord } from '../api';

const base = (over: Partial<CallSummary> = {}): CallSummary => ({
  recordId: 'r1', callType: 'completion',
  request: { model: 'gpt-4o', auto: false, messages: 3, tools: 2, inputTokens: 1200, cachedInputTokens: 200, cacheCreationInputTokens: null, estimate: { before: 1500, afterOptimizers: 1100, afterCompactor: null, partial: false }, effort: 'high', maxOutputTokens: 4096, stream: true },
  decision: { servedModel: 'gpt-4o', changed: false, reason: 'single_candidate', attempts: 1 },
  response: { outcome: 'success', outputTokens: 80, toolCalls: 1, stopReason: 'tool_use', providerMs: 3000, totalMs: null, tokensPerSec: null, routingMs: 500, modelId: 'gpt-4o' },
  cost: { billing: 'pay_per_use', costUsd: 0.0123, routing: { calls: [], costUsd: null }, requestTotalUsd: null, requestTotalExcludes: [], requestTotalCalls: 1 },
  ...over,
});
const record = (summary?: CallSummary): UsageRecord => ({ id: 'r1', timestamp: '2026-01-01T00:00:00Z', routerId: 'p', modelId: 'gpt-4o', inputTokens: 1, outputTokens: 1, cost: 0, latencyMs: 1, outcome: 'success', ...(summary ? { summary } : {}) });
const show = (s?: CallSummary) => render(<MemoryRouter><CallSummaryCard record={record(s)} /></MemoryRouter>);

describe('CallSummaryCard (ROUT-1104)', () => {
  it('a call refused before any model was called says no model was called and why, in words (ROUT-1089)', () => {
    show(base({
      decision: { servedModel: 'gpt-4o', changed: false, reason: 'not_served', attempts: 0 },
      response: { outcome: 'error', error: 'provider_limit_paused', outputTokens: 0, providerMs: 0, totalMs: null, tokensPerSec: null, routingMs: null, modelId: 'gpt-4o' },
    }));
    const decision = screen.getByTestId('summary-decision').textContent ?? '';
    expect(decision).toContain('No model called: Provider limit: connection paused');
    expect(decision).not.toContain('gpt-4o');
    expect(screen.getByTestId('summary-response').textContent).toContain('Provider limit: connection paused');
    expect(screen.getByTestId('summary-response').textContent).not.toContain('provider_limit_paused');
  });

  it('renders nothing without a summary', () => {
    const { container } = show();
    expect(container.firstChild).toBeNull();
  });

  it('answers the four questions, estimates labelled', () => {
    show(base());
    expect(within(screen.getByTestId('summary-request')).getByText('gpt-4o')).toBeTruthy();
    expect(screen.getByTestId('summary-request').textContent).toContain('Routerly estimate before optimizers');
    expect(screen.getByTestId('summary-decision').textContent).toContain('the only model that could answer');
    expect(screen.getByTestId('summary-response').textContent).toContain('Success');
    expect(screen.getByTestId('summary-response').textContent).toContain('Called tools');
    expect(screen.getByTestId('summary-cost').textContent).toContain('$0.0123');
    expect(screen.queryByTestId('summary-changed')).toBeNull();
  });

  it('warns in words when the served model differs from the requested one', () => {
    show(base({ decision: { servedModel: 'claude-x', changed: true, reason: 'policy', decisivePolicy: { type: 'cheapest', weight: 1, advantage: 1 }, attempts: 2 } }));
    expect(screen.getByTestId('summary-changed').textContent).toContain('gpt-4o');
    expect(screen.getByTestId('summary-decision').textContent).toContain('decided by the');
  });

  it('a call kept on its model by cache affinity says so, not "model selector"', () => {
    show(base({ decision: { servedModel: 'gpt-4o', changed: false, reason: 'cache_affinity', attempts: 1 } }));
    const text = screen.getByTestId('summary-decision').textContent ?? '';
    expect(text).toContain('the conversation stays on this model (cache affinity)');
    expect(text).not.toContain('model selector');
  });

  it('old record: "not recorded", never invented values', () => {
    const { request: _r, decision: _d, ...rest } = base();
    show(rest as CallSummary);
    expect(screen.getByTestId('summary-request').textContent).toContain('not recorded');
    expect(screen.getByTestId('summary-decision').textContent).toContain('not recorded');
  });

  it('subscription: paid by quota, with the quota level, no $0', () => {
    show(base({ cost: { billing: 'subscription', costUsd: null, quota: [{ window: 'unified-5h', unit: 'percent', used: 23, limit: 100, readAt: '2026-01-01T00:00:00Z' } as never], routing: { calls: [], costUsd: null }, requestTotalUsd: null, requestTotalExcludes: [], requestTotalCalls: 1 } }));
    const c = screen.getByTestId('summary-cost').textContent!;
    expect(c).toContain('paid by quota');
    expect(c).toContain('23%');
    expect(c).not.toContain('$0');
  });

  it('error: shows the message; unknown cost is said, not 0', () => {
    show(base({ response: { outcome: 'error', error: 'upstream 500', outputTokens: null, providerMs: 10, totalMs: null, tokensPerSec: null, routingMs: null, modelId: 'gpt-4o' }, cost: { billing: 'pay_per_use', costUsd: null, routing: { calls: [], costUsd: null }, requestTotalUsd: null, requestTotalExcludes: [], requestTotalCalls: 1 } }));
    expect(screen.getByTestId('summary-response').textContent).toContain('upstream 500');
    expect(screen.getByTestId('summary-cost').textContent).toContain('Cost not available');
  });

  it('routing calls are a table that is always visible', () => {
    show(base({ cost: { billing: 'pay_per_use', costUsd: 0.01, routing: { costUsd: 0.001, calls: [{ recordId: 'x1', purpose: 'llm', modelId: 'm-small', inputTokens: 10, outputTokens: 2, costUsd: 0.001, latencyMs: 300, outcome: 'success', policyWeight: 1 }] }, requestTotalUsd: null, requestTotalExcludes: [], requestTotalCalls: 1 } }));
    expect(within(screen.getByTestId('summary-routing-calls')).getByText('m-small')).toBeTruthy();
  });

  it('every routing purpose is named in words, call configuration and ranking included (ROUT-1000)', () => {
    const call = (recordId: string, purpose: RoutingPurpose) => ({ recordId, purpose, modelId: 'm-small', inputTokens: 10, outputTokens: 2, costUsd: 0.001, latencyMs: 300, outcome: 'success', policyWeight: null });
    show(base({ cost: { billing: 'pay_per_use', costUsd: 0.01, routing: { costUsd: 0.002, calls: [call('x1', 'call-config'), call('x2', 'ranking')] }, requestTotalUsd: null, requestTotalExcludes: [], requestTotalCalls: 1 } }));
    const table = screen.getByTestId('summary-routing-calls');
    expect(within(table).getByText('Call configuration')).toBeTruthy();
    expect(within(table).getByText('Decision-model ranking')).toBeTruthy();
  });

  it('comparison with the requested model is an estimate; a gap is explained', () => {
    const { unmount } = show(base({ cost: { billing: 'pay_per_use', costUsd: 0.01, comparison: { modelId: 'gpt-4o', costUsd: 0.02, deltaUsd: 0.01, deltaPercent: 50 }, routing: { calls: [], costUsd: null }, requestTotalUsd: null, requestTotalExcludes: [], requestTotalCalls: 1 } }));
    expect(screen.getByTestId('summary-comparison').textContent).toMatch(/estimate/);
    expect(screen.getByTestId('summary-comparison').textContent).toMatch(/less/);
    unmount();
    const dearer = show(base({ cost: { billing: 'pay_per_use', costUsd: 0.02, comparison: { modelId: 'gpt-4o-mini', costUsd: 0.01, deltaUsd: -0.01, deltaPercent: -100 }, routing: { calls: [], costUsd: null }, requestTotalUsd: null, requestTotalExcludes: [], requestTotalCalls: 1 } }));
    expect(screen.getByTestId('summary-comparison').textContent).toMatch(/more/);
    dearer.unmount();
    show(base({ cost: { billing: 'pay_per_use', costUsd: 0.01, comparison: { gap: 'same_model' }, routing: { calls: [], costUsd: null }, requestTotalUsd: null, requestTotalExcludes: [], requestTotalCalls: 1 } }));
    expect(screen.getByTestId('summary-cost').textContent).toContain('requested model served the call');
  });

  it('the decision says where the effort came from under fixed effort per task, and nothing when off (ROUT-1251)', () => {
    const d = (extra: object) => ({ decision: { servedModel: 'gpt-4o', changed: false as const, reason: 'single_candidate' as const, attempts: 1, tier: 'medium', ...extra } });
    const { unmount } = show(base(d({ applied: { effort: 'medium' }, effortReason: 'first_round' })));
    expect(screen.getByTestId('summary-decision').textContent).toContain('Effort medium · set by the first step of the task');
    unmount();
    const unknown = show(base(d({ effortReason: 'from_the_future' })));
    expect(screen.getByTestId('summary-decision').textContent).toContain('— · reason not recognized');
    expect(screen.getByTestId('summary-decision').textContent).not.toContain('from_the_future');
    unknown.unmount();
    show(base(d({ applied: { effort: 'medium' } })));
    expect(screen.getByTestId('summary-decision').textContent).not.toMatch(/· (first step|kept from|reason not)/);
  });

  it('own calls link to their request instead of request and decision', () => {
    show(base({ callType: 'routing', parent: { traceId: 't1', recordId: 'p1' } }));
    expect(screen.getByTestId('summary-parent')).toBeTruthy();
    expect(screen.queryByTestId('summary-request')).toBeNull();
  });
});
