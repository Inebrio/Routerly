import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CallSummary } from '@routerly/shared';
import { CallSummaryCard } from './CallSummaryCard';

type Over = { [K in keyof CallSummary]?: CallSummary[K] | undefined };
const base = (over: Over = {}): CallSummary => ({
  recordId: 'r1', callType: 'completion',
  request: { model: 'gpt-4o', auto: false, messages: 3, tools: 2, inputTokens: 1200, cachedInputTokens: 200, cacheCreationInputTokens: null, estimate: { before: 1500, afterOptimizers: 1100, afterCompactor: null, partial: false }, effort: 'high', maxOutputTokens: 4096, stream: true },
  decision: { servedModel: 'gpt-4o', changed: false, reason: 'single_candidate', attempts: 1 },
  response: { outcome: 'success', outputTokens: 80, toolCalls: 1, stopReason: 'tool_use', providerMs: 3000, totalMs: 5750, tokensPerSec: null, routingMs: 500, modelId: 'gpt-4o' },
  cost: { billing: 'pay_per_use', costUsd: 0.0123, routing: { calls: [], costUsd: null }, requestTotalUsd: 0.0123, requestTotalExcludes: [], requestTotalCalls: 1 },
  ...over,
} as CallSummary);
const show = (s: CallSummary) => render(<MemoryRouter><CallSummaryCard summary={s} /></MemoryRouter>);
const text = () => screen.getByTestId('call-summary').textContent ?? '';

describe('CallSummaryCard (ROUT-1104, ROUT-1298)', () => {
  it('four labelled facts: model, outcome, total latency, request total', () => {
    show(base());
    const t = text();
    expect(t).toContain('Model');
    expect(t).toContain('gpt-4o');
    expect(t).toContain('Success');
    expect(t).toContain('Total latency');
    expect(t).toContain('5.75s');
    expect(t).toContain('Request total');
    expect(t).toContain('$0.0123');
    expect(screen.queryByTestId('summary-changed')).toBeNull();
  });

  it('the labels link to the sections that break the figures down', () => {
    show(base());
    const hrefs = within(screen.getByTestId('call-summary')).getAllByRole('link').map(a => a.getAttribute('href'));
    expect(hrefs).toEqual(['#call-decision', '#call-provider', '#call-provider', '#call-cost']);
  });

  it('the total latency and the request total explain how they are measured, in an info icon', () => {
    show(base());
    const hints = within(screen.getByTestId('call-summary')).getAllByRole('img').map(i => i.getAttribute('aria-label'));
    expect(hints).toHaveLength(2);
    expect(hints[0]).toContain('arrival of the request');
  });

  it('asked → served with a warning in words when the served model differs', () => {
    show(base({ decision: { servedModel: 'claude-x', changed: true, reason: 'policy', attempts: 1 } }));
    expect(screen.getByTestId('summary-changed').textContent).toContain('Different from the requested model');
    expect(text()).toContain('gpt-4o');
    expect(text()).toContain('claude-x');
  });

  it('no model requested: "chosen by the router" and the served model', () => {
    show(base({ request: { ...base().request!, model: undefined as never }, decision: { servedModel: 'claude-x', changed: 'unknown', reason: 'policy', attempts: 1 } }));
    expect(text()).toContain('chosen by the router');
    expect(screen.queryByTestId('summary-changed')).toBeNull();
  });

  it('a call refused before any model was called says so, never a served model', () => {
    show(base({
      decision: { servedModel: 'gpt-4o', changed: false, reason: 'not_served', attempts: 0 },
      response: { outcome: 'error', error: 'provider_limit_paused', outputTokens: 0, providerMs: 0, totalMs: 40, tokensPerSec: null, routingMs: null, modelId: 'gpt-4o' },
    }));
    expect(text()).toContain('no model called');
  });

  it('total latency that cannot be told says why', () => {
    show(base({ response: { ...base().response, totalMs: null, totalUnavailable: 'no_trace' } }));
    expect(text()).toContain('not available: trace not recorded');
  });

  it('subscription: "Subscription", never $0', () => {
    show(base({ cost: { billing: 'subscription', costUsd: null, routing: { calls: [], costUsd: null }, requestTotalUsd: null, requestTotalExcludes: ['subscription'], requestTotalCalls: 1 } }));
    expect(text()).toContain('Included in the subscription');
    expect(text()).not.toContain('$0');
  });

  it('subscription without routing: the service total is 0, the card says "Subscription", never $0 (ROUT-1298)', () => {
    show(base({ cost: { billing: 'subscription', costUsd: null, routing: { calls: [], costUsd: null }, requestTotalUsd: 0, requestTotalExcludes: ['subscription'], requestTotalCalls: 1 } }));
    expect(text()).toContain('Included in the subscription');
    expect(text()).not.toContain('$0');
  });

  it('subscription with paid routing: the dollars plus the subscription quota (ROUT-1298)', () => {
    show(base({ cost: { billing: 'subscription', costUsd: null, routing: { calls: [], costUsd: 0.00005855 }, requestTotalUsd: 0.00005855, requestTotalExcludes: ['subscription'], requestTotalCalls: 2 } }));
    expect(text()).toContain('$0.0000586 + subscription');
  });

  it('unknown cost is said, not 0', () => {
    show(base({ cost: { billing: 'pay_per_use', costUsd: null, routing: { calls: [], costUsd: null }, requestTotalUsd: null, requestTotalExcludes: ['cost_unknown'], requestTotalCalls: 1 } }));
    expect(text()).toContain('not known');
  });

  it('own calls link to their request and show the cost of this call', () => {
    show(base({ callType: 'routing', parent: { traceId: 't1', recordId: 'p1' }, request: undefined, decision: undefined, response: { ...base().response, totalMs: null, totalUnavailable: 'own_call' } }));
    expect(text()).toContain('Cost of this call');
    expect(text()).toContain('not available: the total is on the client request');
    expect(within(screen.getByTestId('call-summary')).getByText('Open the request').getAttribute('href')).toBe('/dashboard/usage/p1');
  });
});
