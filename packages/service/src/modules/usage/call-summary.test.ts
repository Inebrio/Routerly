import { describe, it, expect } from 'vitest';
import type { ModelConfig, TraceEntry, UsageRecord } from '@routerly/shared';
import { buildCallSummary } from './call-summary.js';

const priced = (id: string, input: number, output: number): ModelConfig => ({ id, provider: 'openai', cost: { inputPerMillion: input, outputPerMillion: output } } as unknown as ModelConfig);
const models = [priced('cheap', 1, 2), priced('big', 10, 20), { id: 'free', provider: 'openai' } as unknown as ModelConfig];
const te = (message: string, details: Record<string, unknown>, panel = 'router-response'): TraceEntry => ({ panel, message, details });
const rec = (over: Partial<UsageRecord> = {}): UsageRecord => ({
  id: 'r1', timestamp: '2026-12-06T10:00:00.000Z', routerId: 'rt', modelId: 'cheap', inputTokens: 1000, outputTokens: 100, cost: 0.0012,
  latencyMs: 800, outcome: 'success', callType: 'completion', traceId: 't1', ...over,
});
const received = te('request:received', { messageCount: 4, toolCount: 0, stream: false, estimatedInputTokens: 900, effort: 'high', maxOutputTokens: 2000 }, 'request');
const intake = (resolvedModels?: string[]) => te('router:intake', { model: 'big', messageCount: 4, ...(resolvedModels ? { resolvedModels } : {}) }, 'router-request');
const attempt = (modelId: string) => te('model:request', { modelId, provider: 'openai' }, 'request');
const recap = (policies: unknown[], extra: Record<string, unknown> = {}) => te('router:recap', { rankingAlgorithm: 'default', policies, final: [], ...extra });

describe('buildCallSummary', () => {
  it('a call served as asked: not changed, no comparison, no savings', () => {
    const s = buildCallSummary(rec({ modelId: 'big', cost: 0.01, trace: [received, intake(['big']), attempt('big'), te('router:result', { note: 'client_model_required' })] }), [], models);
    expect(s.decision).toMatchObject({ servedModel: 'big', changed: false, reason: 'client_model_required', attempts: 1 });
    expect(s.request).toMatchObject({ auto: false, model: 'big', messages: 4, tools: 0, stream: false, effort: 'high', maxOutputTokens: 2000 });
    expect(s.request?.estimate).toEqual({ before: 900, afterOptimizers: null, afterCompactor: null });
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

  it('reason codes: exception, tool loop, single candidate, experiment, fallback, tie, ranking decision, orchestrator, none recorded', () => {
    const reason = (r: Partial<UsageRecord>, trace: TraceEntry[] = []) => buildCallSummary(rec({ ...r, trace }), [], models).decision?.reason;
    expect(reason({ routedBy: 'exception' }, [intake()])).toBe('exception');
    expect(reason({}, [te('router:result', { note: 'tool_loop_model_kept' })])).toBe('tool_loop_model_kept');
    expect(reason({}, [te('router:result', { note: 'single_candidate_bypass' })])).toBe('single_candidate');
    expect(reason({}, [te('router:result', { note: 'auxiliary_request', served: 'dedicated' })])).toBe('auxiliary_request');
    expect(reason({}, [te('router:result', { note: 'cache_affinity_kept' })])).toBe('cache_affinity');
    expect(reason({ experimentId: 'e1' }, [])).toBe('experiment');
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

  it('a routing call describes itself and points to the client request', () => {
    const parent = rec({ id: 'p' });
    const routing = rec({ id: 'rc', callType: 'routing', purpose: 'llm', cost: 0.0001 });
    expect(buildCallSummary(routing, [parent, routing], models)).toMatchObject({ callType: 'routing', purpose: 'llm', parent: { traceId: 't1', recordId: 'p' } });
    expect(buildCallSummary(routing, [routing], models).request).toBeUndefined();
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
