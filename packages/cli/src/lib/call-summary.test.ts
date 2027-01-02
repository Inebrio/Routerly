import { describe, it, expect } from 'vitest';
import type { CallSummary } from '@routerly/shared';
import { callSummaryLines } from './call-summary.js';

const summary = (over: Partial<CallSummary['cost']> = {}): CallSummary => ({
  recordId: 'r1', callType: 'completion',
  request: { auto: false, model: 'big', messages: 4, tools: 0, inputTokens: 1000, cachedInputTokens: 600, cacheCreationInputTokens: null, estimate: { before: 900, afterOptimizers: 700, afterCompactor: null, partial: false }, effort: 'high', stream: false },
  decision: { servedModel: 'cheap', changed: true, reason: 'policy', decisivePolicy: { type: 'cheapest', weight: 0.6, advantage: 0.36 }, attempts: 1, tier: 'low' },
  response: { outcome: 'success', outputTokens: 100, stopReason: 'end_turn', providerMs: 800, totalMs: 1200, ttftUnavailable: 'not_streamed', tokensPerSec: null, tokensPerSecUnavailable: 'not_streamed', routingMs: null, modelId: 'cheap' },
  cost: { billing: 'pay_per_use', costUsd: 0.0012, comparison: { modelId: 'big', costUsd: 0.012, deltaUsd: 0.0108, deltaPercent: 90 }, routing: { calls: [], costUsd: 0 }, requestTotalUsd: 0.0012, requestTotalExcludes: [], requestTotalCalls: 1, ...over },
});

describe('callSummaryLines', () => {
  it('says the decision policy did not decide, with the reason in words (ROUT-996)', () => {
    const line = (reason: string) => {
      const s = summary();
      s.decision = { ...s.decision!, abstained: { policy: 'decision', reason } };
      const lines = callSummaryLines(s);
      return lines[lines.findIndex((l) => l.includes('Served by')) + 1];
    };
    expect(line('uncertain')).toBe('  Decision policy: not decided (confidence below the threshold)');
    expect(line('unavailable')).toBe('  Decision policy: not decided (decision model not reachable or too slow)');
    expect(line('skipped')).toBe('  Decision policy: not decided (does not apply to this request)');
    expect(line('no_intent')).toBe('  Decision policy: not decided (the request fits no intent)');
    expect(line('no_candidate')).toBe('  Decision policy: not decided (no candidate of the intent is active)');
    expect(line('new_code')).toBe('  Decision policy: not decided (new_code)');
    expect(callSummaryLines(summary()).join('\n')).not.toContain('not decided');
  });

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

  it('the response says whether the earlier reasoning was sent back or removed (ROUT-1046)', () => {
    expect(callSummaryLines(summary()).join('\n')).not.toContain('Reasoning');
    const s = summary();
    s.response = { ...s.response, reasoningPassback: { source: 'gateway', turns: 1 } };
    expect(callSummaryLines(s)).toContain("  Reasoning sent back: 1 earlier turn, from the gateway's memory");
    s.response = { ...summary().response, reasoningRemoved: { reason: 'upstream_refused' } };
    expect(callSummaryLines(s)).toContain('  Reasoning removed: the provider refused the request with it, retried once without it');
  });

  it('a call refused before any model was called is not "served by" (ROUT-1089)', () => {
    const s = summary();
    s.decision = { servedModel: 'cheap', changed: false, reason: 'not_served', attempts: 0 };
    s.response = { ...s.response, outcome: 'error', error: 'provider_limit_paused' };
    const text = callSummaryLines(s).join('\n');
    expect(text).toContain('Not served: Routerly refused the call before calling any model (provider_limit_paused)');
    expect(text).not.toContain('Served by');
  });

  it('an experiment call has an Experiment section before Decision, with the variant, its router and the pick in words (ROUT-1304)', () => {
    const s = summary();
    s.experiment = { id: 'e1', name: 'Prompt A vs B', variantId: 'v-a', variantName: 'Arm A', routerId: 'rt-a', pick: 'sticky_kept' };
    const text = callSummaryLines(s).join('\n');
    expect(text).toMatch(/Experiment\n  Prompt A vs B: variant Arm A, router rt-a\n  Variant chosen: sticky, the caller keeps the variant it had\nDecision/);
    expect(callSummaryLines(summary()).join('\n')).not.toContain('Experiment');
    expect(callSummaryLines(s, new Map([['rt-a', 'Router A']])).join('\n')).toContain('  Prompt A vs B: variant Arm A, router Router A');
    s.experiment = { id: 'e1', name: 'Prompt A vs B', variantId: 'v-b', variantName: 'Router B', routerId: 'rt-b', pick: 'round_robin' };
    expect(callSummaryLines(s, new Map([['rt-b', 'Router B']])).join('\n')).toContain('  Prompt A vs B: variant Router B\n');
  });

  it('words every pick, and says when it was not recorded (ROUT-1304)', () => {
    const words = { only_variant: 'the only usable variant', round_robin: 'round robin, its turn', weighted_draw: 'drawn by weight',
      sticky_kept: 'sticky, the caller keeps the variant it had', sticky_first_draw: 'sticky, first call of the caller: drawn by weight and remembered',
      sticky_no_key: 'sticky, but the request carried nothing to recognise the caller: drawn by weight' } as const;
    for (const [pick, text] of Object.entries(words)) {
      const s = summary();
      s.experiment = { id: 'e1', variantId: 'v-a', routerId: 'rt', pick: pick as keyof typeof words };
      expect(callSummaryLines(s).join('\n')).toContain(`Variant chosen: ${text}`);
    }
    const old = summary();
    old.experiment = { id: 'e1', variantId: 'v-a', routerId: 'rt' };
    expect(callSummaryLines(old).join('\n')).toContain('Variant chosen: not recorded (call made before the reason was recorded)');
  });

  it('ids without names, deleted experiment and variant, variant not recorded (ROUT-1304)', () => {
    const s = summary();
    s.experiment = { id: 'e1', deleted: true, variantId: 'v-x', variantDeleted: true, routerId: 'rt' };
    expect(callSummaryLines(s).join('\n')).toContain('  e1 (deleted): variant v-x (deleted), router rt');
    s.experiment = { id: 'e1', routerId: 'rt' };
    expect(callSummaryLines(s).join('\n')).toContain('  e1: variant not recorded, router rt');
  });

  it('a routing call row says where the routing memory stood and what the cache read; nothing without the field (ROUT-1301)', () => {
    const call = { recordId: 'a', purpose: 'llm' as const, modelId: 'haiku', inputTokens: 10, outputTokens: 2, costUsd: 0.001, latencyMs: 5, outcome: 'success', policyWeight: null, cachedInputTokens: null };
    const s = summary();
    s.cost.routing = { costUsd: 0.002, calls: [
      { ...call, routingMemory: { turn: 3, loggedTurns: 2, state: 'continued' }, cachedInputTokens: 1200 },
      { ...call, recordId: 'b', routingMemory: { turn: 0, loggedTurns: 0, state: 'no_identity' } },
      { ...call, recordId: 'c' },
    ] };
    const rows = callSummaryLines(s).filter((l) => l.startsWith('    llm'));
    expect(rows[0]).toContain('memory turn 3 (2 logged, continued), 1,200 tokens read from cache');
    expect(rows[1]).toContain('memory no identity');
    expect(rows[1]).not.toContain('read from cache');
    expect(rows[2]).not.toContain('memory');
  });

  it('an own call points to its client request', () => {
    const own: CallSummary = { recordId: 'k', callType: 'routing', purpose: 'llm', parent: { traceId: 't', recordId: 'p' }, response: { outcome: 'success', outputTokens: 5, providerMs: 10, totalMs: null, totalUnavailable: 'own_call', ttftUnavailable: 'not_streamed', tokensPerSec: null, tokensPerSecUnavailable: 'not_streamed', routingMs: null, modelId: 'small' }, cost: { billing: 'pay_per_use', costUsd: 0.001, routing: { calls: [], costUsd: null }, requestTotalUsd: 0.001, requestTotalExcludes: [], requestTotalCalls: 1 } };
    expect(callSummaryLines(own).join('\n')).toContain('Belongs to the client request p');
  });

  describe('reasoning tokens and first answer token (ROUT-1331)', () => {
    const lines = (over: Partial<CallSummary['response']>) => {
      const s = summary();
      s.response = { ...s.response, ttftMs: 100, ...over };
      delete s.response.ttftUnavailable;
      return callSummaryLines(s).join('\n');
    };

    it('prints tokens with their source and both times', () => {
      const text = lines({ outputTokens: 80, reasoningTokens: 40, reasoningTokensSource: 'estimate', answerTtftMs: 900, reasoningMs: 800 });
      expect(text).toContain('80 tokens out (reasoning 40, estimate)');
      expect(text).toContain('first token 100 ms, first answer token 900 ms, reasoning 800 ms');
    });

    it('a record without the figures says why, never 0', () => {
      const text = lines({ answerTtftUnavailable: 'not_measured', reasoningMsUnavailable: 'not_measured' });
      expect(text).toContain('(reasoning n/a)');
      expect(text).toContain('first answer token not measured by this lane, reasoning not measured by this lane');
    });

    it('words only-reasoning and hidden reasoning', () => {
      const text = lines({ answerTtftUnavailable: 'no_answer', reasoningMsUnavailable: 'hidden' });
      expect(text).toContain('first answer token only reasoning arrived, reasoning not streamed by the provider');
    });

    it('a service that sends none of them adds nothing', () => {
      expect(lines({})).not.toMatch(/reasoning|answer token/);
    });
  });

  describe('total latency, first token, generation speed and request total (ROUT-1297)', () => {
    const responseLine = (s: CallSummary) => callSummaryLines(s).find((l) => l.includes('provider ') && l.includes('ms'))!;

    it('streamed: every value with its label', () => {
      const s = summary();
      s.response = { ...s.response, totalMs: 5200, providerMs: 4000, ttftMs: 1000, tokensPerSec: 64, routingMs: 300 };
      delete s.response.ttftUnavailable; delete s.response.tokensPerSecUnavailable;
      expect(responseLine(s)).toBe('  Total 5200 ms, provider 4000 ms, first token 1000 ms, generation 64 tok/s, routing 300 ms (sum of its calls)');
    });

    it('not streamed (case of 02/12): reasons in words, never a number', () => {
      expect(responseLine(summary())).toBe('  Total 1200 ms, provider 800 ms, first token not streamed, generation not available: not streamed');
    });

    it.each([
      ['tokens_unknown', 'tokens not reported by the provider'],
      ['no_output', 'no output'],
      ['not_measured', 'first token not measured by this lane'],
      ['single_chunk', 'the answer arrived in a single chunk'],
      ['not_recorded', 'not recorded (call written before 0.6.2)'],
    ] as const)('speed reason %s', (code, words) => {
      const s = summary();
      s.response = { ...s.response, tokensPerSecUnavailable: code };
      expect(responseLine(s)).toContain(`generation not available: ${words}`);
    });

    it('no trace: the total says why', () => {
      const s = summary();
      s.response = { ...s.response, totalMs: null, totalUnavailable: 'no_trace', ttftUnavailable: 'not_measured' };
      expect(responseLine(s)).toContain('Total not available: trace not recorded, provider 800 ms, first token not measured by this lane');
    });

    it('a partial estimate is labelled', () => {
      const s = summary();
      s.request = { ...s.request!, estimate: { ...s.request!.estimate, partial: true } };
      expect(callSummaryLines(s).join('\n')).toContain('Estimate (Routerly): 900 before, 700 after optimizers (partial: images, documents or redacted thinking not counted)');
    });

    it('request total: subscription quota and unknown costs are said, never folded into the sum', () => {
      const text = callSummaryLines(summary({ billing: 'subscription', costUsd: null, requestTotalUsd: 0.00005855, requestTotalExcludes: ['subscription', 'cost_unknown'], requestTotalCalls: 4 })).join('\n');
      expect(text).toContain('Request total $0.000059 USD over 4 calls (plus subscription quota) (partial: some costs unknown)');
      expect(callSummaryLines(summary({ requestTotalUsd: null, requestTotalExcludes: ['cost_unknown'], requestTotalCalls: 2 })).join('\n')).toContain('Request total n/a over 2 calls');
    });

    it('an unknown call cost reads n/a, never unknown USD (RLY-775)', () => {
      const text = callSummaryLines(summary({ costUsd: null })).join('\n');
      expect(text).toContain('Cost\n  n/a');
      expect(text).not.toContain('unknown USD');
    });

    it("an own call says the total latency is on the client request", () => {
      const own: CallSummary = { recordId: 'k', callType: 'routing', purpose: 'llm', parent: { traceId: 't', recordId: 'p' }, response: { outcome: 'success', outputTokens: 5, providerMs: 10, totalMs: null, totalUnavailable: 'own_call', ttftUnavailable: 'not_streamed', tokensPerSec: null, tokensPerSecUnavailable: 'not_streamed', routingMs: null, modelId: 'small' }, cost: { billing: 'pay_per_use', costUsd: 0.001, routing: { calls: [], costUsd: null }, requestTotalUsd: 0.001, requestTotalExcludes: [], requestTotalCalls: 1 } };
      expect(callSummaryLines(own).join('\n')).toContain("Total not available: Routerly's own call, the total is on the client request, provider 10 ms");
    });
  });
});
