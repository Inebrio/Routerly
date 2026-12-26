import { describe, it, expect, vi } from 'vitest';
import i18n from 'i18next';
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CacheSwitchStat, CallSummary } from '@routerly/shared';
import type { Router, UsageRecord } from '../api';
import { UsageRecordDetail } from './UsageRecordDetail';

vi.mock('./TraceLog', () => ({ TraceLog: () => <div data-testid="trace-log" /> }));

// ── Fixtures (ROUT-1298): the cases the call detail must tell apart ────────────────────────────────────────────────────
type Over = { [K in keyof CallSummary]?: CallSummary[K] | undefined };
const summary = (over: Over = {}): CallSummary => ({
  recordId: 'r1', traceId: 'tr-1', callType: 'completion',
  request: { model: 'gpt-5', auto: false, messages: 3, tools: 2, inputTokens: 1200, cachedInputTokens: 200, cacheCreationInputTokens: 0, estimate: { before: 1500, afterOptimizers: 1100, afterCompactor: null, partial: false }, effort: 'high', maxOutputTokens: 4096, stream: true },
  decision: { servedModel: 'gpt-5', changed: false, reason: 'single_candidate', attempts: 1 },
  response: { outcome: 'success', outputTokens: 80, toolCalls: 1, stopReason: 'tool_use', providerMs: 2030, totalMs: 5750, ttftMs: 410, tokensPerSec: 49.4, routingMs: 400, provider: 'openai', modelId: 'gpt-5' },
  cost: { billing: 'pay_per_use', costUsd: 0.0123, routing: { calls: [], costUsd: null }, requestTotalUsd: 0.0123, requestTotalExcludes: [], requestTotalCalls: 1 },
  ...over,
} as CallSummary);
const record = (over: Partial<UsageRecord> = {}, s: CallSummary | null = summary()): UsageRecord => ({
  id: 'r1', timestamp: '2026-12-08T10:00:00Z', routerId: 'rt1', modelId: 'gpt-5', inputTokens: 1200, outputTokens: 80, cachedInputTokens: 200, cacheCreationInputTokens: 0, cost: 0.0123, latencyMs: 2030, outcome: 'success',
  ...(s ? { summary: s } : {}), ...over,
});
const routers = [{ id: 'rt1', name: 'Main router', tokens: [] }] as unknown as Router[];
const routingCall = { recordId: 'x1', purpose: 'llm' as const, modelId: 'm-small', inputTokens: 100, outputTokens: 5, costUsd: 0.00005, latencyMs: 380, outcome: 'success', policyWeight: 1, cachedInputTokens: null };

const FIXTURES: Record<string, UsageRecord> = {
  'served-as-requested': record({}, summary({ cost: { billing: 'pay_per_use', costUsd: 0.0123, routing: { calls: [routingCall], costUsd: 0.00005 }, requestTotalUsd: 0.01235, requestTotalExcludes: [], requestTotalCalls: 2 } })),
  'model-changed': record({
    modelId: 'claude-x', cacheSwitch: { fromModel: 'gpt-5', contextTokens: 9000, rewrittenTokens: 8000, cost: 0.02, reason: 'model_change' },
  }, summary({
    decision: { servedModel: 'claude-x', changed: true, reason: 'policy', decisivePolicy: { type: 'cheapest', weight: 1, advantage: 1 }, attempts: 1 },
    cost: { billing: 'pay_per_use', costUsd: 0.04, cache: { readTokens: 100, savedUsd: 0.003 }, comparison: { modelId: 'gpt-5', costUsd: 0.06, deltaUsd: 0.02, deltaPercent: 33.3 }, routing: { calls: [], costUsd: null }, requestTotalUsd: 0.04, requestTotalExcludes: [], requestTotalCalls: 1 },
  })),
  'routing-record': record({ callType: 'routing', purpose: 'llm' }, summary({
    callType: 'routing', parent: { traceId: 'tr-1', recordId: 'p1' }, request: undefined, decision: undefined,
    response: { outcome: 'success', outputTokens: 5, providerMs: 380, totalMs: null, totalUnavailable: 'own_call', tokensPerSec: null, tokensPerSecUnavailable: 'not_streamed', ttftUnavailable: 'not_streamed', routingMs: null, modelId: 'm-small' },
  })),
  'error-before-provider': record({ outcome: 'error', errorMessage: 'provider_limit_paused', inputTokens: 0, outputTokens: 0 }, summary({
    decision: { servedModel: 'gpt-5', changed: false, reason: 'not_served', attempts: 0 },
    response: { outcome: 'error', error: 'provider_limit_paused', outputTokens: 0, providerMs: 0, totalMs: 40, tokensPerSec: null, tokensPerSecUnavailable: 'no_output', ttftUnavailable: 'no_output', routingMs: null, modelId: 'gpt-5' },
    cost: { billing: 'pay_per_use', costUsd: null, routing: { calls: [], costUsd: null }, requestTotalUsd: null, requestTotalExcludes: [], requestTotalCalls: 1 },
  })),
  'provider-error': record({ outcome: 'error', errorStatus: 429, errorMessage: 'rate limited upstream', outputTokens: 0, cost: undefined as never }, summary({
    response: { outcome: 'error', error: 'rate limited upstream', outputTokens: 0, providerMs: 600, totalMs: 900, tokensPerSec: null, tokensPerSecUnavailable: 'no_output', ttftUnavailable: 'no_output', routingMs: null, provider: 'openai', modelId: 'gpt-5' },
    cost: { billing: 'pay_per_use', costUsd: null, routing: { calls: [], costUsd: null }, requestTotalUsd: null, requestTotalExcludes: ['cost_unknown'], requestTotalCalls: 1 },
  })),
  'fallback-retry': record({
    trace: [{ panel: 'router', message: 'trace:recap', details: { errors: [{ model: 'gpt-5', error: 'upstream 500' }], durationMs: 5000 } }],
  }, summary({ decision: { servedModel: 'claude-x', changed: true, reason: 'fallback_after_error', attempts: 2 }, response: { outcome: 'success', outputTokens: 80, providerMs: 1500, totalMs: 6500, ttftMs: 300, tokensPerSec: 50, routingMs: null, modelId: 'claude-x' } })),
  'no-routing-calls': record({}, summary()),
  // The box case of the ROUT-1011 return: one AI routing call, no optimizer applied, a compactor that changed nothing.
  'one-routing-call': record({
    trace: [{ panel: 'router', message: 'trace:recap', details: { compactor: { outcome: 'noop', tokensBefore: 15, tokensAfter: 15, steps: 0, applied: 0 }, durationMs: 12000 } }],
  }, summary({
    request: { model: 'gpt-5', auto: false, messages: 1, tools: null, inputTokens: 15, cachedInputTokens: null, cacheCreationInputTokens: null, estimate: { before: 15, afterOptimizers: 15, afterCompactor: 15, partial: false }, stream: true },
    decision: { servedModel: 'gpt-5', changed: false, reason: 'policy', decisivePolicy: { type: 'llm', weight: 1, advantage: 1 }, attempts: 1 },
    response: { outcome: 'success', outputTokens: 283, providerMs: 3946, totalMs: 12200, ttftMs: 517, tokensPerSec: 82.5, routingMs: 8210, provider: 'openai', modelId: 'gpt-5' },
    cost: { billing: 'pay_per_use', costUsd: 0.0123, routing: { calls: [{ ...routingCall, latencyMs: 8210, costUsd: 0.000525 }], costUsd: 0.000525 }, requestTotalUsd: 0.012825, requestTotalExcludes: [], requestTotalCalls: 2 },
  })),
  'two-routing-calls': record({}, summary({
    response: { outcome: 'success', outputTokens: 80, providerMs: 2030, totalMs: 5750, ttftMs: 410, tokensPerSec: 49.4, routingMs: 760, provider: 'openai', modelId: 'gpt-5' },
    cost: { billing: 'pay_per_use', costUsd: 0.0123, routing: { calls: [routingCall, { ...routingCall, recordId: 'x2', purpose: 'call-config' as never }], costUsd: 0.0001 }, requestTotalUsd: 0.0124, requestTotalExcludes: [], requestTotalCalls: 3 },
  })),
  'subscription-no-stream': record({ billing: 'subscription', cost: undefined as never }, summary({
    response: { outcome: 'success', outputTokens: 120, providerMs: 3000, totalMs: 3400, tokensPerSec: null, tokensPerSecUnavailable: 'not_streamed', ttftUnavailable: 'not_streamed', routingMs: null, provider: 'anthropic-oauth', modelId: 'claude-x' },
    cost: { billing: 'subscription', costUsd: null, quota: [{ window: 'unified-5h', unit: 'percent', used: 42, limit: 100, readAt: '2026-12-08T10:00:00Z' } as never], routing: { calls: [routingCall], costUsd: 0.00005855 }, requestTotalUsd: 0.00005855, requestTotalExcludes: ['subscription'], requestTotalCalls: 2 },
  })),
  'subscription-no-routing': record({ billing: 'subscription', cost: undefined as never }, summary({
    response: { outcome: 'success', outputTokens: 120, providerMs: 3000, totalMs: 3100, tokensPerSec: null, tokensPerSecUnavailable: 'not_streamed', ttftUnavailable: 'not_streamed', routingMs: null, provider: 'anthropic-oauth', modelId: 'claude-x' },
    cost: { billing: 'subscription', costUsd: null, comparison: { gap: 'same_model' }, routing: { calls: [], costUsd: null }, requestTotalUsd: 0, requestTotalExcludes: ['subscription'], requestTotalCalls: 1 },
  })),
  'provider-error-recap': record({
    outcome: 'error', errorStatus: 429, errorMessage: 'rate limited upstream', outputTokens: 0, cost: undefined as never,
    trace: [{ panel: 'router', message: 'trace:recap', details: { errors: [{ model: 'gpt-5', error: 'rate limited upstream' }], durationMs: 900 } }],
  }, summary({
    response: { outcome: 'error', error: 'rate limited upstream', outputTokens: 0, providerMs: 600, totalMs: 900, tokensPerSec: null, tokensPerSecUnavailable: 'no_output', ttftUnavailable: 'no_output', routingMs: null, provider: 'openai', modelId: 'gpt-5' },
    cost: { billing: 'pay_per_use', costUsd: null, comparison: { gap: 'not_answered' }, routing: { calls: [], costUsd: null }, requestTotalUsd: null, requestTotalExcludes: ['cost_unknown'], requestTotalCalls: 1 },
  })),
  'web-provider-tokens-unknown': record({ tokensUnknown: true, inputTokens: 0, outputTokens: 0, cost: undefined as never }, summary({
    response: { outcome: 'success', outputTokens: null, providerMs: 3000, totalMs: 3100, tokensPerSec: null, tokensPerSecUnavailable: 'tokens_unknown', ttftUnavailable: 'not_streamed', routingMs: null, provider: 'openai-web', modelId: 'gpt-5' },
    cost: { billing: 'pay_per_use', costUsd: null, routing: { calls: [], costUsd: null }, requestTotalUsd: null, requestTotalExcludes: ['cost_unknown'], requestTotalCalls: 1 },
  })),
  'old-record': record({ cachedInputTokens: undefined as never, cacheCreationInputTokens: undefined as never }, summary({
    request: undefined, decision: undefined,
    response: { outcome: 'success', outputTokens: 80, providerMs: 2030, totalMs: null, totalUnavailable: 'no_trace', tokensPerSec: null, tokensPerSecUnavailable: 'not_recorded', ttftUnavailable: 'not_measured', routingMs: null, modelId: 'gpt-5' },
  })),
  'trace-expired': record({}, summary({ response: { outcome: 'success', outputTokens: 80, providerMs: 2030, totalMs: null, totalUnavailable: 'no_trace', ttftMs: 410, tokensPerSec: 40, routingMs: null, modelId: 'gpt-5' } })),
  'no-summary': record({}, null),
  'no-optimizations': record({}, summary({ request: { model: 'gpt-5', auto: false, messages: 1, tools: null, inputTokens: 10, cachedInputTokens: null, cacheCreationInputTokens: null, estimate: { before: null, afterOptimizers: null, afterCompactor: null, partial: null }, stream: false } })),
  'all-fields': record({
    tokenId: 'tk1', sessionId: 'sess-9', endUserId: 'user-7', tags: { team: 'a' }, auxiliary: 'title', guardrailTriggered: 'rule-x', blockedBy: 'rule-y', piiRedacted: ['EMAIL'], requestType: 'chat',
    compactor: { modelId: 'c-model', contextWindow: 128000, target: 100000, tokensBefore: 150000, tokensAfter: 90000, outcome: 'compacted', steps: [{ id: 'summarize', outcome: 'applied', tokensBefore: 150000, tokensAfter: 90000 }], summary: { modelId: 'sum-model', costUsd: 0.001, cached: false, inputTokens: 1, outputTokens: 1 }, promptCache: 'rewrite', cacheRewrite: true } as never,
    trace: [{ panel: 'router', message: 'trace:recap', details: { guardrails: { rules: 2, triggered: 1, skipped: 0 }, pii: { request: 1, response: 0 }, optimizers: { steps: 2, applied: 1 }, compactor: { checks: 2 }, overhead: { calls: 1, costUsd: 0.00005 }, errors: [{ model: 'gpt-4', error: 'timeout' }] } }],
  }, summary({
    decision: { servedModel: 'gpt-5', changed: false, reason: 'policy', decisivePolicy: { type: 'cheapest', weight: 1, advantage: 1 }, attempts: 2, tier: 'low', applied: { effort: 'low' }, skipped: [{ setting: 'verbosity', reason: 'unsupported' }] },
    cost: { billing: 'pay_per_use', costUsd: 0.02, optimizers: { savedTokens: 400, percent: 26, costSavedUsd: 0.001 }, compactor: { savedTokens: 60000, percent: 40, summaryCostUsd: 0.001 }, cache: { readTokens: 200, savedUsd: 0.002 }, comparison: { modelId: 'gpt-4o', costUsd: 0.03, deltaUsd: 0.01, deltaPercent: 33.3 }, routing: { calls: [routingCall], costUsd: 0.00005 }, requestTotalUsd: 0.0221, requestTotalExcludes: [], requestTotalCalls: 3 },
  })),
};

const show = (rec: UsageRecord) => render(<MemoryRouter><UsageRecordDetail record={rec} routers={routers} /></MemoryRouter>);
const EXCLUDED = '[data-metric-scope="routing-call"] [data-metric], [data-metric-scope="compactor-step"] [data-metric]';

describe('UsageRecordDetail (ROUT-1298): one quantity, once, with its label', () => {
  for (const [name, rec] of Object.entries(FIXTURES)) {
    describe(name, () => {
      it('shows each quantity at most once outside the table rows', () => {
        const { container } = show(rec);
        const counts = new Map<string, number>();
        container.querySelectorAll('[data-metric]').forEach(el => {
          if (el.closest('[data-metric-scope]')) return;
          const k = el.getAttribute('data-metric')!;
          counts.set(k, (counts.get(k) ?? 0) + 1);
        });
        expect([...counts].filter(([, c]) => c > 1)).toEqual([]);
        expect(container.querySelectorAll(EXCLUDED).length).toBe(0);
      });

      it('repeats no figure of a routing call row outside the table, and the time only in the header (ROUT-1011)', () => {
        const { container } = show(rec);
        const cells = new Set([...container.querySelectorAll('[data-metric-scope="routing-call"] td')].map(td => td.textContent!.trim()));
        const outside = [...container.querySelectorAll('[data-metric]')].filter(el => !el.closest('[data-metric-scope]')).map(el => el.textContent!.trim());
        expect(outside.filter(v => /\d/.test(v) && cells.has(v))).toEqual([]);
        expect(container.textContent).not.toContain(new Date(rec.timestamp).toISOString());
      });

      it('ties every figure to a non-empty label', () => {
        const { container } = show(rec);
        const orphans = [...container.querySelectorAll('[data-metric]')].filter(el => {
          const label = el.closest('[data-fact]')?.querySelector('[data-fact-label]')?.textContent;
          return !label || !label.trim();
        });
        expect(orphans.map(el => el.getAttribute('data-metric'))).toEqual([]);
      });

      it('never shows a dash or a bare zero for something it could not tell', () => {
        const { container } = show(rec);
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        const dashes: string[] = [];
        for (let n = walker.nextNode(); n; n = walker.nextNode()) if ((n.textContent ?? '').trim() === '—') dashes.push(n.parentElement?.outerHTML ?? '');
        expect(dashes).toEqual([]);
      });

      it('every label of a fact starts with a capital letter (sentence case)', () => {
        const { container } = show(rec);
        const lower = [...container.querySelectorAll('[data-fact-label]')].map(el => el.textContent ?? '').filter(l => /^\p{Ll}/u.test(l));
        expect(lower).toEqual([]);
      });

      it('the summary links to sections that exist', () => {
        const { container } = show(rec);
        const hrefs = [...within(screen.getByTestId('call-summary')).getAllByRole('link')].map(a => a.getAttribute('href')).filter(h => h?.startsWith('#'));
        expect(hrefs.length).toBeGreaterThan(0);
        for (const h of hrefs) expect(container.querySelector(h!)).toBeTruthy();
      });
    });
  }
});

describe('UsageRecordDetail (ROUT-1298): what each case says', () => {
  it('served-as-requested: the served model once, no badge, routing calls in the decision', () => {
    show(FIXTURES['served-as-requested']!);
    expect(screen.queryByTestId('summary-changed')).toBeNull();
    expect(within(screen.getByTestId('call-decision')).getByTestId('summary-routing-calls').textContent).toContain('m-small');
    expect(screen.getByTestId('call-provider').textContent).toContain('Provider latency');
    expect(screen.getByTestId('call-cost').textContent).not.toContain('Routing calls');
  });

  it('model-changed: a badge and the model change in the cost; comparison with the requested model', () => {
    show(FIXTURES['model-changed']!);
    expect(screen.getByTestId('summary-changed')).toBeTruthy();
    expect(within(screen.getByTestId('call-summary')).getByText('gpt-5')).toBeTruthy();
    expect(screen.getByTestId('cache-switch-block').textContent).toContain('Previous model');
    expect(screen.getByTestId('summary-comparison').textContent).toMatch(/estimate/);
    expect(screen.getByTestId('call-cost').textContent).toContain('Cache rewrite after a model change');
  });

  it('routing-record: points to the client request, no Request, Decision or Optimizations, total is on the request', () => {
    show(FIXTURES['routing-record']!);
    expect(screen.getByTestId('call-parent')).toBeTruthy();
    expect(screen.queryByTestId('call-request')).toBeNull();
    expect(screen.queryByTestId('call-decision')).toBeNull();
    expect(screen.queryByTestId('call-optimizations')).toBeNull();
    expect(screen.getByTestId('call-summary').textContent).toContain('not available: the total is on the client request');
    expect(screen.getByTestId('call-summary').textContent).toContain('Cost of this call');
    expect(screen.getByTestId('call-provider').textContent).toContain('not available: response not streamed');
  });

  it('error-before-provider: no provider call with the cause, no cost because no model was called', () => {
    show(FIXTURES['error-before-provider']!);
    expect(screen.getByTestId('call-decision').textContent).toContain('No model called: Provider limit: connection paused');
    expect(screen.getByTestId('call-provider').textContent).toContain('No provider call: Provider limit: connection paused');
    expect(screen.getByTestId('call-provider').querySelectorAll('[data-fact]').length).toBe(0);
    expect(screen.getByTestId('call-cost').textContent).toContain('no cost: model not called');
  });

  it('provider-error: HTTP status and message', () => {
    show(FIXTURES['provider-error']!);
    expect(screen.getByTestId('record-http-status').textContent).toBe('429');
    expect(screen.getByTestId('call-provider').textContent).toContain('rate limited upstream');
    expect(screen.getByTestId('call-cost').textContent).toContain('Partial: some costs are not known.');
  });

  it('fallback-retry: the attempts and what failed', () => {
    show(FIXTURES['fallback-retry']!);
    const d = screen.getByTestId('call-decision');
    expect(d.textContent).toContain('Attempts');
    expect(within(d).getByTestId('decision-errors').textContent).toContain('upstream 500');
  });

  it('one-routing-call: time and cost only in the table row; the compactor and estimate token count once', () => {
    show(FIXTURES['one-routing-call']!);
    const text = document.body.textContent!;
    expect(text.split('8.21s').length - 1).toBe(1);
    expect(text.split('$0.000525').length - 1).toBe(1);
    expect(screen.queryByTestId('opt-estimate')).toBeNull();
    const comp = screen.getByTestId('compactor-block').textContent!;
    expect(comp).not.toContain('→');
    expect(comp.split('15').length - 1).toBe(1);
  });

  it('two-routing-calls: the sum of time and cost, in the decision and in the cost', () => {
    show(FIXTURES['two-routing-calls']!);
    expect(within(screen.getByTestId('call-decision')).getByText('760ms')).toBeTruthy();
    expect(screen.getByTestId('call-provider').textContent).not.toContain('760ms');
    expect(screen.getByTestId('call-cost').textContent).toContain('(2)');
  });

  it('estimates: a step that changed nothing is not repeated', () => {
    show(record({}, summary({ request: { model: 'gpt-5', auto: false, messages: 1, tools: null, inputTokens: 10, cachedInputTokens: null, cacheCreationInputTokens: null, estimate: { before: 1500, afterOptimizers: 1500, afterCompactor: 900, partial: false }, stream: false } })));
    const est = screen.getByTestId('opt-estimate').textContent!;
    expect(est.split('1,500').length - 1).toBe(1);
    expect(est).toContain('900');
  });

  it('no-routing-calls: says so, no table', () => {
    show(FIXTURES['no-routing-calls']!);
    expect(screen.queryByTestId('summary-routing-calls')).toBeNull();
    expect(screen.getByTestId('call-decision').textContent).toContain('No routing calls: the model was chosen without asking a model.');
  });

  it('subscription-no-stream: "Subscription" with the quota, no $0, the reason for the speed', () => {
    show(FIXTURES['subscription-no-stream']!);
    const cost = screen.getByTestId('call-cost').textContent!;
    expect(cost).toContain('Included in the subscription');
    expect(cost).toContain('42%');
    expect(cost).toContain('The total leaves out the subscription quota used.');
    expect(screen.getByTestId('call-provider').textContent).toContain('not available: response not streamed');
    expect(document.body.textContent).not.toContain('$0 ');
    expect(document.body.textContent).not.toMatch(/\$0(?![.\d])/);
  });

  it('subscription-no-stream: the request total is the routing dollars plus the subscription quota', () => {
    show(FIXTURES['subscription-no-stream']!);
    expect(screen.getByTestId('call-summary').textContent).toContain('$0.0000586 + subscription');
  });

  it('subscription without routing: the request total says "Subscription", never $0', () => {
    show(FIXTURES['subscription-no-routing']!);
    const total = screen.getByTestId('call-summary').querySelector('[data-metric="cost.requestTotal"]')!.textContent;
    expect(total).toBe('Included in the subscription');
    expect(document.body.textContent).not.toMatch(/\$0(?![.\d])/);
  });

  it('the tier reads as a phrase: level and who chose it', () => {
    show({ ...FIXTURES['all-fields']!, callConfig: { source: 'router' } as never });
    expect(screen.getByTestId('call-decision').textContent).toContain('Tier low (chosen by the router)');
  });

  it('a call that failed on its only attempt shows the error once, in the provider call', () => {
    show(FIXTURES['provider-error-recap']!);
    expect(screen.queryByTestId('decision-errors')).toBeNull();
    expect(document.body.textContent!.split('rate limited upstream').length - 1).toBe(1);
  });

  it('a request refused before any provider call shows no HTTP status, tokens or timings in the provider call', () => {
    show({ ...FIXTURES['error-before-provider']!, errorStatus: 429 });
    const p = screen.getByTestId('call-provider');
    expect(screen.queryByTestId('record-http-status')).toBeNull();
    expect(p.querySelectorAll('[data-fact]').length).toBe(0);
    expect(p.textContent).toContain('No provider call');
  });

  it('subscription without a quota reading says the provider reported none', () => {
    const rec = FIXTURES['subscription-no-stream']!;
    show({ ...rec, summary: { ...rec.summary!, cost: { ...rec.summary!.cost, quota: undefined } as never } });
    expect(screen.getByTestId('call-cost').textContent).toContain('quota not reported by the provider');
  });

  it('web-provider-tokens-unknown: tokens, speed and cost say why they are not there', () => {
    show(FIXTURES['web-provider-tokens-unknown']!);
    const p = screen.getByTestId('call-provider').textContent!;
    expect(p).toContain('not available: the provider reported no tokens');
    expect(screen.getByTestId('call-cost').textContent).toContain('not available: the provider reported no tokens');
  });

  it('old-record: "not recorded" for the request and the decision, no session, user or tags', () => {
    show(FIXTURES['old-record']!);
    expect(screen.getByTestId('call-request').textContent).toContain('not recorded');
    expect(screen.getByTestId('call-decision').textContent).toContain('not recorded');
    expect(screen.getByTestId('call-summary').textContent).toContain('not available: trace not recorded');
    const tech = screen.getByTestId('call-details').textContent!;
    for (const l of ['Session ID', 'End user', 'Tags', 'Accessory request']) expect(tech).not.toContain(l);
    expect(screen.getByTestId('call-provider').textContent).toContain('not reported by the provider');
  });

  it('no summary at all: the sections come from the record', () => {
    show(FIXTURES['no-summary']!);
    expect(screen.getByTestId('call-summary').textContent).toContain('gpt-5');
    expect(screen.getByTestId('call-request').textContent).toContain('not recorded');
    expect(screen.getByTestId('call-provider').textContent).toContain('not available: not recorded');
  });

  it('a request without any optimization says so in one line and shows no empty block', () => {
    show(FIXTURES['no-optimizations']!);
    const o = screen.getByTestId('call-optimizations');
    expect(o.textContent).toContain('No optimization on this request.');
    expect(o.querySelectorAll('[data-fact]').length).toBe(0);
    expect(screen.queryByTestId('compactor-block')).toBeNull();
  });

  it('the compactor model is named only when it differs from the model that answered (ROUT-1011)', () => {
    const recap = (modelId: string) => [{ panel: 'router', message: 'trace:recap', details: { compactor: { outcome: 'within', modelId, tokensBefore: 11, tokensAfter: 11, steps: 0, applied: 0 } } }];
    show(record({ trace: recap('gpt-5') }));
    expect(within(screen.getByTestId('compactor-block')).queryByText('gpt-5')).toBeNull();
    show(record({ compactor: { modelId: 'gpt-5', contextWindow: 128000, target: 100000, tokensBefore: 11, tokensAfter: 11, outcome: 'within', steps: [] } as never }));
    expect(within(screen.getAllByTestId('compactor-block').slice(-1)[0]!).queryByText('gpt-5')).toBeNull();
    show(record({ trace: recap('claude-x') }));
    expect(within(screen.getAllByTestId('compactor-block').slice(-1)[0]!).getByText('claude-x')).toBeTruthy();
  });

  it('a value the client did not send is not shown: no effort label without effort', () => {
    show(FIXTURES['no-optimizations']!);
    expect(screen.getByTestId('call-request').textContent).not.toContain('Effort');
  });

  it('a call that did not switch model has no cache rewrite', () => {
    show(FIXTURES['served-as-requested']!);
    expect(screen.queryByTestId('cache-switch-block')).toBeNull();
    expect(screen.getByTestId('call-cost').textContent).not.toContain('Cache rewrite');
  });

  it('all-fields: every field of the old details, counters, compactor and model change has its place', () => {
    show(FIXTURES['all-fields']!);
    const page = document.body.textContent!;
    const o = screen.getByTestId('call-optimizations').textContent!;
    for (const l of ['Guardrail triggered', 'Blocked by', 'PII redacted', 'Rules', 'Steps', 'Compactor', 'Context window', 'Cache rewrite', 'Summary model', 'Routerly estimate before optimizers', 'Optimizers saved (estimate)', 'Compactor saved (estimate)']) expect(o).toContain(l);
    expect(screen.getByTestId('call-decision').textContent).toContain('gpt-4: timeout');
    expect(screen.getByTestId('call-decision').textContent).toContain('Verbosity: not supported by the model');
    const tech = screen.getByTestId('call-details').textContent!;
    for (const l of ['Record ID', 'Trace ID', 'Router', 'Main router', 'Call type', 'Request type', 'Accessory request', 'Session ID', 'sess-9', 'End user', 'user-7', 'Tags', 'team: a']) expect(tech).toContain(l);
    for (const l of ['Compactor summary cost', 'Optimizers saved in cost (estimate)', 'Cache saved (estimate)']) expect(screen.getByTestId('call-cost').textContent).toContain(l);
    // "Total tokens" is the sum of two figures already shown: the one field not carried over.
    expect(page).not.toContain('Total tokens');
  });
});

// ROUT-1266: when the inertia hold was released before this call, the cost section's model change block says why.
describe('UsageRecordDetail — cache affinity release (ROUT-1266)', () => {
  const withSwitch = (pinReleased?: CacheSwitchStat['pinReleased']): UsageRecord => record({
    cacheSwitch: { fromModel: 'model-a', contextTokens: 1200, rewrittenTokens: 300, cost: 0.0009, reason: 'model_change', ...(pinReleased ? { pinReleased } : {}) },
  });
  const field = (label: string) => within(screen.getByTestId('cache-switch-block')).getByText(label).closest('[data-fact]')?.lastElementChild?.textContent;
  const reasons: [string, string][] = [
    ['limit', 'Limit reached'],
    ['privacy', 'Privacy'],
    ['resilience', 'Provider cooling down or failing'],
    ['excluded_by_policy', 'Excluded by policy'],
    ['model_unavailable', 'Model no longer available'],
    ['client_model', 'Client asked for another model'],
    ['demoted', 'Demoted by policies'],
    ['upstream_failed', 'Held model failed'],
  ];
  it.each(reasons)('reason %s shows its translated text under "Hold released"', (reason, text) => {
    show(withSwitch(reason as CacheSwitchStat['pinReleased']));
    expect(field('Hold released')).toBe(text);
  });

  it('a call without a released hold shows no "Hold released" field', () => {
    show(withSwitch());
    expect(screen.queryByText('Hold released')).toBeNull();
    expect(screen.getByTestId('cache-switch-block')).toBeTruthy();
  });

  it('an unknown reason says n/a, never the raw key', () => {
    show(withSwitch('some_future_reason' as CacheSwitchStat['pinReleased']));
    expect(field('Hold released')).toBe('n/a');
    expect(screen.queryByText('some_future_reason')).toBeNull();
  });
});

// ── Experiment section (ROUT-1305) ─────────────────────────────────────────────────────────────────────────────────────
describe('UsageRecordDetail (ROUT-1305): the experiment section', () => {
  const exp = (e: Record<string, unknown> = {}) => record({ experimentId: 'ex1', tokenId: 'xt1' }, summary({
    experiment: { id: 'ex1', name: 'Prompt test', variantId: 'v1', variantName: 'Cheap', routerId: 'rt1', pick: 'weighted_draw', ...e } as never,
  }));
  const fact = (id: string, label: string) => [...screen.getByTestId(id).querySelectorAll('[data-fact]')].find(f => f.querySelector('[data-fact-label]')?.textContent === label)?.textContent;

  it('a call without an experiment has no section', () => {
    show(FIXTURES['served-as-requested']!);
    expect(screen.queryByTestId('call-experiment')).toBeNull();
  });

  it('shows experiment, variant, router, pick and model, before the router decision', () => {
    show(exp());
    const sec = screen.getByTestId('call-experiment');
    expect(sec.compareDocumentPosition(screen.getByTestId('call-decision')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sec.querySelector('a[href="/dashboard/routers/experiments/ex1"]')?.textContent).toBe('Prompt test');
    expect(fact('call-experiment', 'Variant')).toContain('Cheap');
    expect(sec.querySelector('a[href="/dashboard/routers/rt1"]')?.textContent).toBe('Main router');
    expect(fact('call-experiment', 'Reason')).toContain('Drawn by weight');
    expect(sec.querySelector('a[href="#call-decision"]')?.textContent).toBe('gpt-5');
  });

  it('a user without experiments:read sees no name and an explanation, not a failed request', () => {
    show(exp({ name: undefined, variantName: undefined }));
    expect(screen.getByTestId('call-experiment').querySelectorAll('[data-unavailable="no_permission"]').length).toBe(2);
    expect(screen.getByTestId('call-experiment').querySelector('a[href^="/dashboard/routers/experiments"]')).toBeNull();
  });

  it('a deleted experiment says so in words, its id only in the title, with no link (ROUT-1022)', () => {
    show(exp({ name: undefined, deleted: true, variantName: undefined }));
    expect(fact('call-experiment', 'Experiment')).toContain('Experiment deleted');
    expect(fact('call-experiment', 'Experiment')).not.toContain('ex1');
    expect(screen.getByTestId('call-experiment').querySelector('[title="ex1"]')).not.toBeNull();
    expect(screen.getByTestId('call-experiment').querySelector('a[href^="/dashboard/routers/experiments"]')).toBeNull();
  });

  it('a variant that was not recorded and a record without the pick say so', () => {
    show(exp({ variantId: undefined, variantName: undefined, pick: undefined }));
    expect(fact('call-experiment', 'Variant')).toContain('not recorded');
    expect(fact('call-experiment', 'Reason')).toContain('not recorded');
  });

  it('in Italian the unrecorded variant agrees in gender (non registrata)', async () => {
    await i18n.changeLanguage('it');
    try {
      show(exp({ variantId: undefined, variantName: undefined }));
      expect(fact('call-experiment', 'Variante')).toContain('non registrata');
    } finally { await i18n.changeLanguage('en'); }
  });

  it('a deleted variant says so in words, its id only in the title (ROUT-1022)', () => {
    show(exp({ variantName: undefined, variantDeleted: true }));
    expect(fact('call-experiment', 'Variant')).toContain('variant deleted');
    expect(fact('call-experiment', 'Variant')).not.toContain('v1');
    expect(screen.getByTestId('call-experiment').querySelector('[title="v1"]')).not.toBeNull();
  });

  it('an unknown pick code reads as the code, never the raw key', () => {
    show(exp({ pick: 'future_pick' as never }));
    expect(fact('call-experiment', 'Reason')).toContain('future_pick');
    expect(screen.getByTestId('call-experiment').textContent).not.toContain('usage.detail');
  });

  it('technical data names the experiment token with the experiments list, the id without it', () => {
    const experiments = [{ id: 'ex1', name: 'Prompt test', variants: [], tokens: [{ id: 'xt1', tokenSnippet: 'sk-rt-x', labels: ['Exp token'] }] }] as never;
    const { unmount } = render(<MemoryRouter><UsageRecordDetail record={exp()} routers={routers} experiments={experiments} /></MemoryRouter>);
    expect(within(screen.getByTestId('call-details')).getByText(/Exp token/)).toBeTruthy();
    unmount();
    show(exp());
    expect(screen.getByTestId('call-details').textContent).toContain('xt1');
  });
});

// ROUT-1336: the model's reasoning, apart from the answer, always in view; only when the call reasoned.
describe('UsageRecordDetail — Reasoning section (ROUT-1336)', () => {
  const thinking = (text: string, modelId = 'gpt-5') => ({ panel: 'router', message: 'model:thinking', details: { modelId }, content: { text } });
  const withTokens = (n: number) => summary({ response: { ...summary().response, reasoningTokens: n } });

  it('shows the text kept in the trace, always open, with no accordion', () => {
    show(record({ trace: [thinking('First compare A and B.')] as never }, withTokens(40)));
    const sec = screen.getByTestId('call-reasoning');
    expect(sec.textContent).toContain('First compare A and B.');
    expect(sec.querySelector('details')).toBeNull();
    expect(sec.textContent).not.toContain('usage.detail');
  });

  it('names the model of each block when a fallback made several', () => {
    show(record({ trace: [thinking('one', 'm-a'), thinking('two', 'm-b')] as never }));
    const texts = screen.getAllByTestId('call-reasoning-text').map(e => e.textContent);
    expect(texts[0]).toContain('m-a'); expect(texts[1]).toContain('m-b');
  });

  it('reasoning tokens but no text: says why, with the count', () => {
    show(record({ trace: [] as never }, withTokens(1234)));
    const sec = screen.getByTestId('call-reasoning');
    expect(sec.textContent).toMatch(/1234/);
    expect(sec.textContent).toMatch(/does not record contents/);
  });

  it('no reasoning, no tokens: no section', () => {
    show(record({ trace: [thinking('')] as never }));
    expect(screen.queryByTestId('call-reasoning')).toBeNull();
  });
});

// ROUT-1331: reasoning tokens and the two times to first token, in the provider call.
describe('UsageRecordDetail — reasoning timings (ROUT-1331)', () => {
  const resp = (over: Partial<CallSummary['response']>) => record({}, summary({ response: { ...summary().response, ...over } }));
  const field = (label: string) => within(screen.getByTestId('call-provider')).getByText(label).closest('[data-fact]')?.textContent ?? '';

  it('with reasoning: estimated tokens, both times and the reasoning time', () => {
    show(resp({ reasoningTokens: 40, reasoningTokensSource: 'estimate', answerTtftMs: 1410, reasoningMs: 1000 }));
    expect(field('Reasoning tokens')).toContain('40');
    expect(within(screen.getByTestId('call-provider')).getByRole('img', { name: /^Estimate:/ })).toBeTruthy();
    expect(field('First token')).toContain('410ms');
    expect(field('First answer token')).toContain('1.41s');
    expect(field('Reasoning time')).toContain('1.00s');
  });

  it('without reasoning: 0 tokens, equal times, 0ms; a provider count says no estimate', () => {
    show(resp({ reasoningTokens: 0, reasoningTokensSource: 'provider', answerTtftMs: 410, reasoningMs: 0 }));
    expect(field('Reasoning tokens')).toContain('0');
    expect(within(screen.getByTestId('call-provider')).queryByRole('img', { name: /^Estimate:/ })).toBeNull();
    expect(field('First answer token')).toContain('410ms');
    expect(field('Reasoning time')).toContain('0ms');
  });

  it('an old record says not available, never 0', () => {
    show(resp({ answerTtftUnavailable: 'not_measured', reasoningMsUnavailable: 'not_measured' }));
    for (const l of ['Reasoning tokens', 'First answer token', 'Reasoning time']) expect(field(l)).toContain('not available');
  });

  it('says why when only reasoning arrived or the provider hid it', () => {
    show(resp({ answerTtftUnavailable: 'no_answer', reasoningMsUnavailable: 'hidden' }));
    expect(field('First answer token')).toContain('only reasoning arrived');
    expect(field('Reasoning time')).toContain('does not stream its reasoning');
  });

  it('a call that never reached the provider has none of these rows', () => {
    show(FIXTURES['error-before-provider']!);
    expect(screen.queryByText('First answer token')).toBeNull();
    expect(screen.queryByText('Reasoning tokens')).toBeNull();
  });
});

describe('UsageRecordDetail: routing memory line (ROUT-1301)', () => {
  const withCall = (call: Record<string, unknown>) => record({}, summary({
    cost: { billing: 'pay_per_use', costUsd: 0.0123, routing: { calls: [{ ...routingCall, ...call }], costUsd: 0.00005 }, requestTotalUsd: 0.01235, requestTotalExcludes: [], requestTotalCalls: 2 },
  }));
  const line = () => screen.queryByTestId('summary-routing-memory')?.textContent ?? null;

  it.each([
    ['new', { turn: 1, loggedTurns: 0, state: 'new' }, 'Routing memory: turn 1, new session, 0 logged turns'],
    ['continued', { turn: 2, loggedTurns: 1, state: 'continued' }, 'Routing memory: turn 2, session continued, 1 logged turn'],
    ['compacted', { turn: 5, loggedTurns: 2, state: 'compacted' }, 'Routing memory: turn 5, register compacted, 2 logged turns'],
    ['no_identity', { turn: 0, loggedTurns: 0, state: 'no_identity' }, 'Routing memory: no session identity, no register'],
  ])('%s: one sentence under the routing calls, no 0 turn for no_identity', (_s, routingMemory, text) => {
    show(withCall({ routingMemory }));
    expect(line()).toBe(text);
  });

  it('cites the tokens read from cache only when the provider reported some; never "0 tokens"', () => {
    const m = { turn: 3, loggedTurns: 2, state: 'continued' };
    show(withCall({ routingMemory: m, cachedInputTokens: 1200 }));
    expect(line()).toBe('Routing memory: turn 3, session continued, 2 logged turns, 1,200 tokens read from cache');
    cleanup();
    show(withCall({ routingMemory: m, cachedInputTokens: 0 }));
    expect(line()).not.toContain('cache');
    cleanup();
    show(withCall({ routingMemory: m, cachedInputTokens: null }));
    expect(line()).not.toContain('cache');
  });

  it('no field, no line; several calls name the model of each', () => {
    show(withCall({}));
    expect(line()).toBeNull();
    cleanup();
    show(record({}, summary({ cost: { billing: 'pay_per_use', costUsd: 0.01, routing: { calls: [
      { ...routingCall, recordId: 'a', modelId: 'main-model', routingMemory: { turn: 2, loggedTurns: 1, state: 'continued' } },
      { ...routingCall, recordId: 'b', modelId: 'reserve-model', routingMemory: { turn: 2, loggedTurns: 1, state: 'continued' } },
    ], costUsd: 0.0001 }, requestTotalUsd: 0.01, requestTotalExcludes: [], requestTotalCalls: 3 } })));
    expect(line()).toContain('main-model: Routing memory');
    expect(line()).toContain('reserve-model: Routing memory');
  });

  it('a routing call page says it in its own section, and says nothing without the field', () => {
    show({ ...FIXTURES['routing-record']!, routingMemory: { turn: 4, loggedTurns: 3, state: 'compacted' }, cachedInputTokens: 900 });
    expect(screen.getByTestId('record-routing-memory').textContent).toBe('Routing memory: turn 4, register compacted, 3 logged turns, 900 tokens read from cache');
    cleanup();
    show(FIXTURES['routing-record']!);
    expect(screen.queryByTestId('record-routing-memory')).toBeNull();
  });
});

describe('UsageRecordDetail (RLY-636): a request refused on a forwarded path', () => {
  it.each([
    ['security_unreadable_format', 'Security checks: unreadable format'],
    ['pii_reversible_unsupported', 'Security checks: reversible PII redaction not available'],
    ['content_filter', 'Content filter'],
  ])('names %s in words', (code, words) => {
    show(record({ blockedBy: code, outcome: 'error' }));
    expect(screen.getByTestId('opt-guardrails').textContent).toContain(words);
    expect(screen.getByTestId('opt-guardrails').textContent).not.toContain(code);
  });
});
