import { describe, it, expect } from 'vitest';
import type { ExperimentConfig, ModelConfig, TraceEntry, UsageRecord } from '@routerly/shared';
import { buildCallSummary } from './call-summary.js';

const priced = (id: string, input: number, output: number): ModelConfig => ({ id, provider: 'openai', cost: { inputPerMillion: input, outputPerMillion: output } } as unknown as ModelConfig);
const models = [priced('cheap', 1, 2), priced('big', 10, 20), { id: 'free', provider: 'openai' } as unknown as ModelConfig];
const te = (message: string, details: Record<string, unknown>, panel = 'router-response'): TraceEntry => ({ panel, message, details });
const rec = (over: Partial<UsageRecord> = {}): UsageRecord => ({
  id: 'r1', timestamp: '2026-12-06T10:00:00.000Z', routerId: 'rt', modelId: 'cheap', inputTokens: 1000, outputTokens: 100, cost: 0.0012,
  latencyMs: 800, outcome: 'success', callType: 'completion', traceId: 't1', ...over,
});
/** A record written without a traceId (old records, the native lane without a trace). */
const untraced = (over: Partial<UsageRecord> = {}): UsageRecord => { const r = rec(over); delete r.traceId; return r; };
const received = te('request:received', { messageCount: 4, toolCount: 0, stream: false, estimatedInputTokens: 900, effort: 'high', maxOutputTokens: 2000 }, 'request');
const intake = (resolvedModels?: string[]) => te('router:intake', { model: 'big', messageCount: 4, ...(resolvedModels ? { resolvedModels } : {}) }, 'router-request');
const attempt = (modelId: string) => te('model:request', { modelId, provider: 'openai' }, 'request');
const recap = (policies: unknown[], extra: Record<string, unknown> = {}) => te('router:recap', { rankingAlgorithm: 'default', policies, final: [], ...extra });

describe('buildCallSummary', () => {
  it('says what happened to the earlier reasoning for the model that answered, not for a failed candidate (ROUT-1046)', () => {
    const passback = (modelId: string, turns: number) => te('compat:reasoning-passback', { modelId, source: 'gateway', turns }, 'request');
    const removed = te('compat:reasoning-removed', { modelId: 'cheap', reason: 'upstream_refused' }, 'request');
    const summary = (trace: TraceEntry[]) => buildCallSummary(rec({ trace }), [], models).response;
    expect(summary([received, passback('cheap', 2)]).reasoningPassback).toEqual({ source: 'gateway', turns: 2 });
    expect(summary([received, passback('big', 2), removed])).toMatchObject({ reasoningRemoved: { reason: 'upstream_refused' } });
    expect(summary([received, passback('big', 2), removed]).reasoningPassback).toBeUndefined();
    // Sent and then refused: only the removal is true.
    expect(summary([received, passback('cheap', 2), removed]).reasoningPassback).toBeUndefined();
    expect(summary([received])).not.toHaveProperty('reasoningPassback');
    expect(summary([received])).not.toHaveProperty('reasoningRemoved');
  });

  it('a call served as asked: not changed, no comparison, no savings', () => {
    const s = buildCallSummary(rec({ modelId: 'big', cost: 0.01, trace: [received, intake(['big']), attempt('big'), te('router:result', { note: 'client_model_required' })] }), [], models);
    expect(s.decision).toMatchObject({ servedModel: 'big', changed: false, reason: 'client_model_required', attempts: 1 });
    expect(s.request).toMatchObject({ auto: false, model: 'big', messages: 4, tools: 0, stream: false, effort: 'high', maxOutputTokens: 2000 });
    expect(s.request?.estimate).toEqual({ before: 900, afterOptimizers: null, afterCompactor: null, partial: null });
    expect(s.cost.comparison).toEqual({ gap: 'same_model' });
    expect(s.cost.optimizers).toBeUndefined();
  });

  it('a model named by the client that the router does not serve counts as changed (ignored), the virtual model does not', () => {
    const ignored = buildCallSummary(rec({ modelId: 'small', trace: [received, intake([]), attempt('small'), te('router:result', { note: 'single_candidate' })] }), [], models);
    expect(ignored.decision).toMatchObject({ changed: true });
    const ada = te('router:intake', { model: 'routerly/ada', messageCount: 4, resolvedModels: [] }, 'router-request');
    expect(buildCallSummary(rec({ modelId: 'small', trace: [received, ada, attempt('small')] }), [], models).decision).toMatchObject({ changed: false });
  });

  it('a model changed by the router: decisive policy from the weighted advantage, comparison equal to computeSavings', () => {
    const trace = [received, intake(['big']), attempt('cheap'), recap([
      { type: 'cheapest', weight: 0.6, scores: [{ model: 'cheap', point: 0.9 }, { model: 'big', point: 0.3 }] },
      { type: 'health', weight: 0.4, scores: [{ model: 'cheap', point: 0.5 }, { model: 'big', point: 0.5 }] },
    ])];
    const s = buildCallSummary(rec({ trace }), [], models);
    expect(s.decision).toMatchObject({ changed: true, reason: 'policy', decisivePolicy: { type: 'cheapest', weight: 0.6, advantage: 0.36 } });
    // 1000 in + 100 out repriced on big: 0.01 + 0.002 = 0.012, against 0.0012 paid.
    expect(s.cost.comparison).toEqual({ modelId: 'big', costUsd: 0.012, deltaUsd: 0.0108, deltaPercent: 90 });
  });

  it('reason codes: exception, tool loop, single candidate, fallback, tie, ranking decision, orchestrator, none recorded', () => {
    const reason = (r: Partial<UsageRecord>, trace: TraceEntry[] = []) => buildCallSummary(rec({ ...r, trace }), [], models).decision?.reason;
    expect(reason({ routedBy: 'exception' }, [intake()])).toBe('exception');
    expect(reason({}, [te('router:result', { note: 'tool_loop_model_kept' })])).toBe('tool_loop_model_kept');
    expect(reason({}, [te('router:result', { note: 'single_candidate_bypass' })])).toBe('single_candidate');
    expect(reason({}, [te('router:result', { note: 'auxiliary_request', served: 'dedicated' })])).toBe('auxiliary_request');
    expect(reason({}, [te('router:result', { note: 'cache_affinity_kept' })])).toBe('cache_affinity');
    expect(reason({}, [attempt('big'), attempt('cheap')])).toBe('fallback_after_error');
    expect(reason({}, [recap([], { tie: { count: 2, models: ['cheap', 'big'] } })])).toBe('tie');
    expect(reason({}, [recap([])])).toBe('selector');
    expect(reason({}, [recap([], { decision: { model: 'd' } })])).toBe('ranking_decision_model');
    expect(reason({ orchestratorId: 'o1' }, [intake()])).toBe('orchestrator');
    expect(reason({})).toBe('not_recorded');
  });

  it('optimizer and compactor savings are percentages of the homogeneous estimate; the provider count is never mixed in', () => {
    const s = buildCallSummary(rec({
      optimizers: [{ id: 'ccr', tokensBefore: 2000, tokensAfter: 1500 } as never],
      compactor: { modelId: 'cheap', contextWindow: 8000, target: 100, tokensBefore: 1500, tokensAfter: 1200, outcome: 'compacted', steps: [] },
      trace: [received, intake()],
    }), [], models);
    expect(s.cost.optimizers).toMatchObject({ savedTokens: 500, percent: 25 });
    expect(s.cost.compactor).toMatchObject({ savedTokens: 300, percent: 20 });
    expect(s.request?.estimate).toMatchObject({ afterOptimizers: 1500, afterCompactor: 1200 });
  });

  it('a subscription is never $0 and is not compared; unknown cost and unpriced requested model say why', () => {
    const trace = [received, intake(['big'])];
    expect(buildCallSummary(rec({ billing: 'subscription', cost: 0, quota: [{ window: '5h', unit: 'percent', used: 40, limit: 100, resetsAt: null, readAt: 'x' } as never], trace }), [], models).cost)
      .toMatchObject({ billing: 'subscription', costUsd: null, comparison: { gap: 'subscription' }, quota: [{ used: 40 }] });
    expect(buildCallSummary(rec({ cost: null, trace }), [], models).cost.comparison).toEqual({ gap: 'cost_unknown' });
    expect(buildCallSummary(rec({ trace: [received, intake(['free'])] }), [], models).cost.comparison).toEqual({ gap: 'requested_model_unpriced' });
    expect(buildCallSummary(rec({ trace: [received, intake(['gone'])] }), [], models).cost.comparison).toEqual({ gap: 'requested_model_unknown' });
    expect(buildCallSummary(rec({ tokensUnknown: true, trace }), [], models).cost.comparison).toEqual({ gap: 'tokens_unknown' });
    expect(buildCallSummary(rec({ outcome: 'error', errorMessage: 'boom', trace }), [], models).cost.comparison).toEqual({ gap: 'not_answered' });
  });

  it('a call that got no answer says so even when it was the requested model (ROUT-1298)', () => {
    const trace = [received, intake(['m'])];
    expect(buildCallSummary(rec({ outcome: 'error', errorMessage: 'boom', trace }), [], models).cost.comparison).toEqual({ gap: 'not_answered' });
  });

  it('a routing call describes itself and points to the client request', () => {
    const parent = rec({ id: 'p' });
    const routing = rec({ id: 'rc', callType: 'routing', purpose: 'llm', cost: 0.0001 });
    expect(buildCallSummary(routing, [parent, routing], models)).toMatchObject({ callType: 'routing', purpose: 'llm', parent: { traceId: 't1', recordId: 'p' } });
    expect(buildCallSummary(routing, [routing], models).request).toBeUndefined();
  });

  it('a routing call carries its routing memory and the cache read of its record; no field with memory off (ROUT-1301)', () => {
    const parent = rec({});
    const memory = { turn: 3, loggedTurns: 2, state: 'continued' as const };
    const s = buildCallSummary(parent, [parent,
      rec({ id: 'a', callType: 'routing', purpose: 'llm', routingMemory: memory, cachedInputTokens: 80 }),
      rec({ id: 'b', callType: 'routing', purpose: 'llm' }),
    ], models);
    const [a, b] = s.cost.routing.calls;
    expect(a).toMatchObject({ recordId: 'a', routingMemory: memory, cachedInputTokens: 80 });
    expect(b).not.toHaveProperty('routingMemory');
    expect(b!.cachedInputTokens).toBeNull();
  });

  it('lists the routing calls of the request with cost and policy weight, unknown cost makes the total unknown', () => {
    const parent = rec({ trace: [received, intake(), recap([{ type: 'llm', weight: 0.5, scores: [] }])] });
    const calls = [
      rec({ id: 'a', callType: 'routing', purpose: 'llm', cost: 0.001, latencyMs: 100, timestamp: '2026-12-06T09:59:59.000Z' }),
      rec({ id: 'b', callType: 'routing', purpose: 'ranking', cost: null, latencyMs: 50 }),
    ];
    const s = buildCallSummary(parent, [parent, ...calls], models);
    expect(s.cost.routing.calls.map((c) => [c.recordId, c.policyWeight])).toEqual([['a', 0.5], ['b', null]]);
    expect(s.cost.routing.costUsd).toBeNull();
    expect(s.response.routingMs).toBe(150);
  });

  it('a record written before the facts existed: no error, unknown values absent', () => {
    const s = buildCallSummary(rec(), [], models);
    expect(s.request).toMatchObject({ auto: 'unknown', messages: null, tools: null, stream: null });
    expect(s.request?.model).toBeUndefined();
    expect(s.decision).toMatchObject({ changed: 'unknown', reason: 'not_recorded' });
    expect(s.response.stopReason).toBeUndefined();
    expect(s.cost.routing).toEqual({ calls: [], costUsd: null });
  });

  it('carries the fixed-effort reason only when the call config recorded one (ROUT-1251)', () => {
    const cc = { tier: 'medium', source: 'router', applied: { effort: 'high' } } as const;
    expect(buildCallSummary(rec({ callConfig: { ...cc, effortReason: 'remembered' } }), [], models).decision?.effortReason).toBe('remembered');
    expect('effortReason' in buildCallSummary(rec({ callConfig: cc }), [], models).decision!).toBe(false);
    expect('effortReason' in buildCallSummary(rec(), [], models).decision!).toBe(false);
  });

  it('a call refused before any model was called is not served, whatever model the row is filed under (ROUT-1089)', () => {
    const refused = rec({ modelId: 'cheap', outcome: 'error', errorMessage: 'provider_limit_paused', errorStatus: 429, inputTokens: 0, outputTokens: 0, cost: 0, latencyMs: 0, trace: [received, te('resilience:exhausted', { code: 'provider_limit_paused' })] });
    expect(buildCallSummary(refused, [], models).decision?.reason).toBe('not_served');
    // A provider error after an attempt is not a refusal.
    expect(buildCallSummary(rec({ outcome: 'error', errorMessage: 'provider_limit_paused', trace: [attempt('cheap')] }), [], models).decision?.reason).not.toBe('not_served');
  });

  it('carries no prompt or response text', () => {
    const trace = [{ ...received, content: { prompt: 'SECRET-PROMPT' } }, intake()];
    expect(JSON.stringify(buildCallSummary(rec({ trace }), [], models))).not.toContain('SECRET-PROMPT');
  });
});

describe('buildCallSummary: total latency, first token and generation speed (ROUT-1297)', () => {
  const streamedIn = te('request:received', { messageCount: 4, stream: true, estimatedInputTokens: 900 }, 'request');
  const done = (durationMs: number) => te('trace:recap', { outcome: 'ok', durationMs });
  const streamed = (over: Partial<UsageRecord> = {}) => rec({ outputTokens: 192, latencyMs: 4000, ttftMs: 1000, outputChunks: 40, trace: [streamedIn, done(5200)], ...over });

  it('streaming with a stored recap: total from its durationMs (not 0), ttft and speed', () => {
    const r = buildCallSummary(streamed(), [], models).response;
    expect(r).toMatchObject({ totalMs: 5200, providerMs: 4000, ttftMs: 1000, tokensPerSec: 64 });
    expect(r.totalUnavailable).toBeUndefined();
    expect(r.ttftUnavailable).toBeUndefined();
    expect(r.tokensPerSecUnavailable).toBeUndefined();
  });

  it('non streaming (case of 02/12): no ttft, no speed, both not_streamed, never 56837', () => {
    const r = buildCallSummary(rec({ inputTokens: 115074, outputTokens: 192, latencyMs: 2028, trace: [received, done(2400)] }), [], models).response;
    expect(r).toMatchObject({ totalMs: 2400, tokensPerSec: null, tokensPerSecUnavailable: 'not_streamed', ttftUnavailable: 'not_streamed' });
    expect(r.ttftMs).toBeUndefined();
  });

  it('web provider without token counts: tokens_unknown, ttft still shown', () => {
    const r = buildCallSummary(streamed({ tokensUnknown: true, outputTokens: 0 }), [], models).response;
    expect(r).toMatchObject({ tokensPerSec: null, tokensPerSecUnavailable: 'tokens_unknown', ttftMs: 1000 });
  });

  it('error and blocked: no_output for both', () => {
    for (const outcome of ['error', 'blocked'] as const) {
      const r = buildCallSummary(rec({ outcome, trace: [streamedIn, done(30)] }), [], models).response;
      expect(r).toMatchObject({ tokensPerSec: null, tokensPerSecUnavailable: 'no_output', ttftUnavailable: 'no_output' });
    }
  });

  it('error mid-stream: the ttft is shown, the speed is no_output', () => {
    const r = buildCallSummary(streamed({ outcome: 'error' }), [], models).response;
    expect(r).toMatchObject({ ttftMs: 1000, tokensPerSec: null, tokensPerSecUnavailable: 'no_output' });
  });

  it('zero output tokens: no_output', () => {
    expect(buildCallSummary(streamed({ outputTokens: 0 }), [], models).response.tokensPerSecUnavailable).toBe('no_output');
  });

  it('ttft equal to the latency: an old record is not_streamed, a new one is single_chunk', () => {
    const old = buildCallSummary(rec({ ttftMs: 800, trace: [received] }), [], models).response;
    expect(old).toMatchObject({ tokensPerSecUnavailable: 'not_streamed', ttftUnavailable: 'not_streamed' });
    expect(old.ttftMs).toBeUndefined();
    const single = buildCallSummary(streamed({ ttftMs: 4000, outputChunks: 3 }), [], models).response;
    expect(single).toMatchObject({ tokensPerSecUnavailable: 'single_chunk', ttftMs: 4000 });
    expect(single.ttftUnavailable).toBeUndefined();
  });

  it('lane that does not measure the first token: not_measured', () => {
    const r = buildCallSummary(rec({ trace: [streamedIn, done(900)] }), [], models).response;
    expect(r).toMatchObject({ tokensPerSecUnavailable: 'not_measured', ttftUnavailable: 'not_measured' });
  });

  it('old record without trace and with an inflated stored speed: total null (no_trace), speed recomputed, no error', () => {
    const r = buildCallSummary(untraced({ inputTokens: 115074, outputTokens: 192, latencyMs: 2028, ttftMs: 2028, tokensPerSec: 56837 }), [], models).response;
    expect(r).toMatchObject({ totalMs: null, totalUnavailable: 'no_trace', tokensPerSec: null, tokensPerSecUnavailable: 'not_streamed' });
    expect(buildCallSummary(rec({ ttftMs: 700, tokensPerSec: 19200 }), [], models).response).toMatchObject({ tokensPerSec: null, tokensPerSecUnavailable: 'not_recorded', ttftMs: 700 });
  });

  it('trace without trace:recap (incomplete): no_trace', () => {
    expect(buildCallSummary(rec({ trace: [received] }), [], models).response).toMatchObject({ totalMs: null, totalUnavailable: 'no_trace' });
  });

  it("Routerly's own call: total on the client request (own_call), not streamed", () => {
    const routing = rec({ id: 'rc', callType: 'routing', purpose: 'llm', trace: [received, done(5000)] });
    expect(buildCallSummary(routing, [routing], models).response).toMatchObject({
      totalMs: null, totalUnavailable: 'own_call', tokensPerSec: null, tokensPerSecUnavailable: 'not_streamed', ttftUnavailable: 'not_streamed',
    });
  });
});

describe('buildCallSummary: reasoning tokens and answer first token (ROUT-1330)', () => {
  const streamedIn = te('request:received', { messageCount: 4, stream: true, estimatedInputTokens: 900 }, 'request');
  const plainIn = te('request:received', { messageCount: 4, stream: false, estimatedInputTokens: 900 }, 'request');
  const reasoned = (over: Partial<UsageRecord> = {}) => rec({
    outputTokens: 200, latencyMs: 6000, ttftMs: 500, answerTtftMs: 3500, outputChunks: 40, answerChunks: 10, reasoningTokens: 150, reasoningTokensSource: 'estimate', trace: [streamedIn], ...over,
  });

  const without = (r: UsageRecord, ...keys: (keyof UsageRecord)[]): UsageRecord => { const c = { ...r }; for (const k of keys) delete c[k]; return c }

  it('reports the reasoning tokens with their source and reasoningMs = answerTtftMs - ttftMs', () => {
    const r = buildCallSummary(reasoned(), [], models).response;
    expect(r).toMatchObject({ reasoningTokens: 150, reasoningTokensSource: 'estimate', ttftMs: 500, answerTtftMs: 3500, reasoningMs: 3000 });
    expect(r.answerTtftUnavailable).toBeUndefined();
    expect(r.reasoningMsUnavailable).toBeUndefined();
  });

  it('without reasoning the two first-token times are equal and reasoningMs is a measured 0', () => {
    const r = buildCallSummary(reasoned({ ttftMs: 500, answerTtftMs: 500, reasoningTokens: 0 }), [], models).response;
    expect(r).toMatchObject({ reasoningTokens: 0, reasoningTokensSource: 'estimate', answerTtftMs: 500, reasoningMs: 0 });
  });

  it('a provider that reports reasoning_tokens: source provider', () => {
    expect(buildCallSummary(reasoned({ reasoningTokensSource: 'provider' }), [], models).response).toMatchObject({ reasoningTokensSource: 'provider' });
  });

  it('no_output: a failed call or no output token', () => {
    const r = buildCallSummary(without(reasoned({ outcome: 'error', answerChunks: 0 }), 'answerTtftMs'), [], models).response;
    expect(r).toMatchObject({ answerTtftUnavailable: 'no_output', reasoningMsUnavailable: 'no_output' });
    expect(r.answerTtftMs).toBeUndefined();
    expect(buildCallSummary(without(reasoned({ outputTokens: 0 }), 'answerTtftMs'), [], models).response.answerTtftUnavailable).toBe('no_output');
  });

  it('not_streamed: the client did not stream, or an old record has ttftMs without outputChunks; reasoning tokens still shown', () => {
    const ns = buildCallSummary(rec({ outputTokens: 200, reasoningTokens: 120, reasoningTokensSource: 'estimate', trace: [plainIn] }), [], models).response;
    expect(ns).toMatchObject({ answerTtftUnavailable: 'not_streamed', reasoningMsUnavailable: 'not_streamed', reasoningTokens: 120 });
    const old = buildCallSummary(rec({ ttftMs: 800, trace: [] }), [], models).response;
    expect(old.answerTtftUnavailable).toBe('not_streamed');
  });

  it('no_answer: streamed, only reasoning arrived (answerChunks 0)', () => {
    const r = buildCallSummary(without(reasoned({ answerChunks: 0 }), 'answerTtftMs'), [], models).response;
    expect(r).toMatchObject({ answerTtftUnavailable: 'no_answer', reasoningMsUnavailable: 'no_answer', ttftMs: 500 });
  });

  it('not_measured: a record from before this item (no answerChunks): nothing invented, no 0', () => {
    const r = buildCallSummary(rec({ outputTokens: 200, latencyMs: 4000, ttftMs: 1000, outputChunks: 40, trace: [streamedIn] }), [], models).response;
    expect(r).toMatchObject({ answerTtftUnavailable: 'not_measured', reasoningMsUnavailable: 'not_measured' });
    expect(r).not.toHaveProperty('reasoningTokens');
    expect(r).not.toHaveProperty('answerTtftMs');
  });

  it('hidden: the provider did not stream its reasoning, so the answer time is not a reasoning time', () => {
    const r = buildCallSummary(reasoned({ hiddenReasoningTokens: 80, reasoningTokensSource: 'provider' }), [], models).response;
    expect(r).toMatchObject({ answerTtftMs: 3500, reasoningMsUnavailable: 'hidden' });
    expect(r.reasoningMs).toBeUndefined();
  });

  it("Routerly's own call: not streamed", () => {
    const own = rec({ id: 'rc', callType: 'routing', purpose: 'llm', trace: [plainIn] });
    expect(buildCallSummary(own, [own], models).response).toMatchObject({ answerTtftUnavailable: 'not_streamed' });
  });
});

describe('buildCallSummary: total cost of the request (ROUT-1297)', () => {
  const sub = (over: Partial<UsageRecord> = {}) => rec({ id: 'c', billing: 'subscription', cost: 0, ...over });
  const routingRec = (id: string, cost: number | null) => rec({ id, callType: 'routing', purpose: 'llm', cost, timestamp: '2026-12-06T09:59:59.000Z' });
  const total = (record: UsageRecord, others: UsageRecord[]) => {
    const c = buildCallSummary(record, [record, ...others], models).cost;
    return { usd: c.requestTotalUsd, excludes: c.requestTotalExcludes, calls: c.requestTotalCalls };
  };

  it('subscription + routing (case of 02/12): the routing cost, plus subscription quota', () => {
    const t = total(sub(), [routingRec('a', 0.00002), routingRec('b', 0.00002), routingRec('c2', 0.00001855)]);
    expect(t).toEqual({ usd: 0.00005855, excludes: ['subscription'], calls: 4 });
  });

  it('pay-per-use + routing: the sum', () => {
    expect(total(rec({ cost: 0.01 }), [routingRec('a', 0.002)])).toEqual({ usd: 0.012, excludes: [], calls: 2 });
  });

  it('fallback with a failed attempt: both records summed once', () => {
    expect(total(rec({ cost: 0.01 }), [rec({ id: 'failed', outcome: 'error', cost: 0.003 })])).toEqual({ usd: 0.013, excludes: [], calls: 2 });
  });

  it('call cost unknown: the known ones, cost_unknown', () => {
    expect(total(rec({ cost: null }), [routingRec('a', 0.002)])).toEqual({ usd: 0.002, excludes: ['cost_unknown'], calls: 2 });
  });

  it('routing cost unknown: cost_unknown', () => {
    expect(total(rec({ cost: 0.01 }), [routingRec('a', null)])).toEqual({ usd: 0.01, excludes: ['cost_unknown'], calls: 2 });
  });

  it('compactor: the compaction record is summed once, summaryCostUsd is not added again', () => {
    const compactor = { modelId: 'cheap', contextWindow: 8000, target: 100, tokensBefore: 1500, tokensAfter: 1200, outcome: 'compacted', steps: [], summary: { costUsd: 0.004 } } as never;
    const t = total(rec({ cost: 0.01, compactor }), [rec({ id: 'k', callType: 'compaction', cost: 0.004 })]);
    expect(t).toEqual({ usd: 0.014, excludes: [], calls: 2 });
  });

  it('guardrail with the traceId: summed once', () => {
    expect(total(rec({ cost: 0.01 }), [rec({ id: 'g', callType: 'guardrail', cost: 0.001 })])).toEqual({ usd: 0.011, excludes: [], calls: 2 });
  });

  it('no sibling: the call cost', () => {
    expect(total(rec({ cost: 0.01 }), [])).toEqual({ usd: 0.01, excludes: [], calls: 1 });
  });

  it('everything unknown: null', () => {
    expect(total(rec({ cost: null }), [routingRec('a', null)])).toEqual({ usd: null, excludes: ['cost_unknown'], calls: 2 });
  });

  it("Routerly's own call opened alone: its own cost, one call", () => {
    const routing = routingRec('a', 0.002);
    expect(total(routing, [rec({ cost: 0.01 })])).toEqual({ usd: 0.002, excludes: [], calls: 1 });
  });

  it('old record without traceId: only itself', () => {
    expect(total(untraced({ cost: 0.01 }), [untraced({ id: 'x', cost: 5 })])).toEqual({ usd: 0.01, excludes: [], calls: 1 });
  });
});

describe('buildCallSummary: partial estimate (ROUT-1297)', () => {
  it('true or false from the trace, null on a trace that did not record it', () => {
    const est = (d: Record<string, unknown>) => buildCallSummary(rec({ trace: [te('request:received', { messageCount: 1, ...d }, 'request')] }), [], models).request?.estimate.partial;
    expect(est({ estimatePartial: true })).toBe(true);
    expect(est({ estimatePartial: false })).toBe(false);
    expect(est({})).toBeNull();
  });
});

describe('buildCallSummary: experiment block (ROUT-1304)', () => {
  const exp: ExperimentConfig = {
    id: 'e1', name: 'Prompt A vs B', rotation: 'sticky', createdAt: '2026-12-01T00:00:00.000Z',
    variants: [{ id: 'v-a', routerId: 'rt', name: 'Arm A' }, { id: 'v-b', routerId: 'rt-b' }],
    tokens: [{ id: 'tok-e1', token: 't-e1', createdAt: '2026-12-01T00:00:00.000Z' }],
  };
  const routers = [{ id: 'rt', name: 'Router A' }, { id: 'rt-b', name: 'Router B' }];
  const summary = (r: Partial<UsageRecord>, names = true, experiments: ExperimentConfig[] = [exp], trace: TraceEntry[] = []) =>
    buildCallSummary(rec({ ...r, trace }), [], models, { experiments, routers, names });

  it('the router keeps its own reason on an experiment call', () => {
    expect(summary({ experimentId: 'e1', experimentVariantId: 'v-a' }, true, [exp], [recap([], { tie: { count: 2, models: ['cheap', 'big'] } })]).decision?.reason).toBe('tie');
    expect(summary({ experimentId: 'e1', experimentVariantId: 'v-a' }).decision?.reason).toBe('not_recorded');
    expect(summary({ experimentId: 'e1' }).decision).not.toHaveProperty('experimentId');
  });

  it('with experiments:read: ids, names, the variant router and the pick', () => {
    expect(summary({ experimentId: 'e1', experimentVariantId: 'v-a', experimentPick: 'sticky_kept' }).experiment)
      .toEqual({ id: 'e1', name: 'Prompt A vs B', variantId: 'v-a', variantName: 'Arm A', routerId: 'rt', pick: 'sticky_kept' });
  });

  it('a variant without a name is named after its router', () => {
    expect(summary({ routerId: 'rt-b', experimentId: 'e1', experimentVariantId: 'v-b', experimentPick: 'round_robin' }).experiment)
      .toEqual({ id: 'e1', name: 'Prompt A vs B', variantId: 'v-b', variantName: 'Router B', routerId: 'rt-b', pick: 'round_robin' });
  });

  it('without experiments:read: ids only, no names', () => {
    expect(summary({ experimentId: 'e1', experimentVariantId: 'v-a', experimentPick: 'weighted_draw' }, false).experiment)
      .toEqual({ id: 'e1', variantId: 'v-a', routerId: 'rt', pick: 'weighted_draw' });
  });

  it('the variant router is the orchestrator when the call went through one', () => {
    expect(summary({ orchestratorId: 'orch', experimentId: 'e1', experimentVariantId: 'v-a' }, false).experiment?.routerId).toBe('orch');
  });

  it('a deleted experiment and a removed variant are flagged, ids kept', () => {
    expect(summary({ experimentId: 'gone', experimentVariantId: 'v-x', experimentPick: 'only_variant' }).experiment)
      .toEqual({ id: 'gone', deleted: true, variantId: 'v-x', variantDeleted: true, routerId: 'rt', pick: 'only_variant' });
    expect(summary({ experimentId: 'e1', experimentVariantId: 'v-x' }).experiment)
      .toEqual({ id: 'e1', name: 'Prompt A vs B', variantId: 'v-x', variantDeleted: true, routerId: 'rt' });
  });

  it('a record without experimentPick has no pick (not recorded)', () => {
    expect(summary({ experimentId: 'e1', experimentVariantId: 'v-a' }).experiment).not.toHaveProperty('pick');
  });

  it('a record with only the experiment token (left by the attribution migration) is recognised, variant absent', () => {
    expect(summary({ tokenId: 'tok-e1' }).experiment).toEqual({ id: 'e1', name: 'Prompt A vs B', routerId: 'rt' });
    expect(summary({ tokenId: 'tok-other' }).experiment).toBeUndefined();
  });

  it('no block on a call outside any experiment, nor on own calls; ids only when no experiments are given', () => {
    expect(summary({}).experiment).toBeUndefined();
    expect(summary({ callType: 'routing', experimentId: 'e1', experimentVariantId: 'v-a' }).experiment).toBeUndefined();
    expect(buildCallSummary(rec({ experimentId: 'e1', experimentVariantId: 'v-a' }), [], models).experiment).toEqual({ id: 'e1', variantId: 'v-a', routerId: 'rt' });
  });

  it('says the decision policy did not decide and why, from the last verdict of the trace (ROUT-996)', () => {
    const verdict = (d: Record<string, unknown>) => te('decision-policy:result', d);
    const decision = (...trace: TraceEntry[]) => buildCallSummary(rec({ trace: [received, ...trace] }), [], models).decision!;
    expect(decision(verdict({ abstained: true, reason: 'uncertain' })).abstained).toEqual({ policy: 'decision', reason: 'uncertain' });
    expect(decision(verdict({ abstained: true, reason: 'skipped' }), verdict({ abstained: true, reason: 'unavailable' })).abstained?.reason).toBe('unavailable');
    expect(decision(verdict({ abstained: true, reason: 'uncertain' }), verdict({ abstained: false }))).not.toHaveProperty('abstained');
    expect(decision()).not.toHaveProperty('abstained');
  });
});
