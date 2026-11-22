import { describe, expect, it, vi } from 'vitest';
import type { CallConfig, CallPolicy, ModelConfig, RouterConfig } from '@routerly/shared';
import { decideCallConfig, pointsForTier, type CallPolicyDeps } from './call-config-policies.js';

const router = { id: 'r1' } as RouterConfig;
const chatModel = { id: 'oa/mini', provider: 'openai', capabilities: {}, cost: { inputPerMillion: 1, outputPerMillion: 2 } } as unknown as ModelConfig;
const decModel = { id: 'ts/dec', provider: 'typesafe', capabilities: { decision: true } } as unknown as ModelConfig;
const tiers = { low: { effort: 'low' as const }, medium: { effort: 'medium' as const }, high: { effort: 'high' as const } };
const short = { model: 'x', messages: [{ role: 'user', content: 'spiegami la relatività' }] } as never; // ~6 tokens: tokens policy = low

const cfg = (policies?: CallPolicy[]): CallConfig => ({ enabled: true, tiers, ...(policies ? { policies } : {}) });
const llm = (extra: object = {}): CallPolicy => ({ type: 'llm', enabled: true, config: { model: 'oa/mini', ...extra } });
const dec = (extra: object = {}): CallPolicy => ({ type: 'decision', enabled: true, config: { model: 'ts/dec', ...extra } });
const tok: CallPolicy = { type: 'tokens', enabled: true };

const chatSays = (content: string, delay = 0): CallPolicyDeps['chat'] =>
  (async () => {
    if (delay) await new Promise(r => setTimeout(r, delay));
    return { choices: [{ message: { content } }], usage: { prompt_tokens: 50, completion_tokens: 5 } };
  }) as never;
const deps = (over: Partial<CallPolicyDeps> = {}): Partial<CallPolicyDeps> => ({
  models: async () => [chatModel, decModel],
  requirements: async () => ({}),
  ...over,
});
const run = (policies: CallPolicy[] | undefined, over: Partial<CallPolicyDeps> = {}) =>
  decideCallConfig(short, cfg(policies), 'router', { router, deps: deps(over) });

describe('call-config policies', () => {
  it('without policies behaves exactly as the mechanical tier', async () => {
    const d = await run(undefined);
    expect(d.tier).toBe('low');
    expect(d.desired).toEqual(tiers.low);
    expect(d.fallback).toBeUndefined();
  });

  it('the llm policy lifts a short but hard request when it is listed first', async () => {
    const d = await run([llm(), tok], { chat: chatSays('{"tier":"high"}') });
    expect(d.tier).toBe('high'); // llm weight 2 beats tokens weight 1
    expect(d.policies?.map(p => [p.type, p.weight, p.status])).toEqual([['llm', 2, 'ok'], ['tokens', 1, 'ok']]);
    expect(d.policies![0]).toMatchObject({ inputTokens: 50, outputTokens: 5, model: 'oa/mini' });
  });

  it('the same two policies in the other order give the mechanical tier: position is relevance', async () => {
    expect((await run([tok, llm()], { chat: chatSays('{"tier":"high"}') })).tier).toBe('low');
  });

  it('three policies that disagree are combined by weighted mean', async () => {
    const decide = (async () => ({ ok: true, result: { model: 'd', inputTokens: 9, outputTokens: 1, latencyMs: 3, answers: { complexity: { type: 'choice', choice: 'medium', confidence: 0.9, probabilities: { low: 0.1, medium: 0.8, high: 0.1 } } } } })) as never;
    const d = await run([llm(), dec(), tok], { chat: chatSays('{"tier":"high"}'), decide });
    // llm(w3) high; decision(w2) medium; tokens(w1) low -> medium wins on mean
    expect(d.scores).toBeDefined();
    expect(d.tier).toBe('medium');
  });

  it('a timed out policy is left out and does not fail or delay beyond its deadline', async () => {
    const t0 = Date.now();
    const d = await run([llm({ timeoutMs: 500 }), tok], { chat: chatSays('{"tier":"high"}', 2000) });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(d.tier).toBe('low');
    expect(d.policies![0]).toMatchObject({ type: 'llm', status: 'timeout' });
  });

  it('a throwing or unusable policy is a failure, the request is still decided', async () => {
    const boom = (async () => { throw new Error('upstream 500'); }) as never;
    const d1 = await run([llm(), tok], { chat: boom });
    expect(d1.tier).toBe('low');
    expect(d1.policies![0]).toMatchObject({ status: 'failed', error: 'upstream 500' });
    const d2 = await run([llm(), tok], { chat: chatSays('I think it is hard') });
    expect(d2.policies![0]).toMatchObject({ status: 'failed', error: 'unusable answer (no tier)' });
  });

  it('every policy failing falls back to the mechanical tier, flagged', async () => {
    const boom = (async () => { throw new Error('down'); }) as never;
    const d = await run([llm()], { chat: boom }); // tokens not even listed
    expect(d.fallback).toBe(true);
    expect(d.tier).toBe('low');
    expect(d.desired).toEqual(tiers.low);
  });

  it('runs the policies in parallel: latencies do not add up', async () => {
    const decide = (async () => {
      await new Promise(r => setTimeout(r, 300));
      return { ok: true, result: { model: 'd', inputTokens: 1, outputTokens: 1, latencyMs: 300, answers: { complexity: { type: 'choice', choice: 'high', confidence: 1, probabilities: {} } } } };
    }) as never;
    const t0 = Date.now();
    const d = await run([llm(), dec()], { chat: chatSays('{"tier":"high"}', 300), decide });
    expect(Date.now() - t0).toBeLessThan(550);
    expect(d.tier).toBe('high');
  });

  it('a policy with no preference abstains and the tie resolves to the mechanical tier, never at random', async () => {
    const flat = (async () => ({ ok: true, result: { model: 'd', inputTokens: 0, outputTokens: 0, latencyMs: 1, answers: { complexity: { type: 'choice', choice: 'high', confidence: 0.3, probabilities: { low: 0.33, medium: 0.33, high: 0.33 } } } } })) as never;
    for (let i = 0; i < 20; i++) {
      const d = await run([dec()], { decide: flat });
      expect(d.tier).toBe('low');
      expect(d.abstained).toEqual(['decision']);
    }
  });

  it('the decision model probabilities weigh in, not only its choice', async () => {
    const decide = (async () => ({ ok: true, result: { model: 'd', inputTokens: 0, outputTokens: 0, latencyMs: 1, answers: { complexity: { type: 'choice', choice: 'low', confidence: 0.5, probabilities: { low: 0.4, medium: 0.1, high: 0.5 } } } } })) as never;
    const d = await run([dec()], { decide });
    expect(d.tier).toBe('high'); // choice says low but the distribution peaks on high: the distribution is what is combined
  });

  it('a decision-model failure (typesafe down) never fails the request', async () => {
    const decide = (async () => ({ ok: false, error: 'HTTP 503', latencyMs: 20, timedOut: false })) as never;
    const d = await run([dec(), tok], { decide });
    expect(d.tier).toBe('low');
    expect(d.policies![0]).toMatchObject({ status: 'failed', error: 'HTTP 503' });
  });

  it('refuses to send content to a decision model that does not meet the privacy requirements', async () => {
    const decide = vi.fn();
    const d = await run([dec(), tok], { decide: decide as never, requirements: async () => ({ zeroRetention: true }) });
    expect(decide).not.toHaveBeenCalled();
    expect(d.policies![0]!.error).toMatch(/privacy_ineligible/);
  });

  it('rejects the wrong kind of model per policy', async () => {
    const d = await run([{ type: 'llm', enabled: true, config: { model: 'ts/dec' } }, { type: 'decision', enabled: true, config: { model: 'oa/mini' } }]);
    expect(d.policies!.map(p => p.status)).toEqual(['failed', 'failed']);
  });

  it('a disabled policy does not count toward the weights', async () => {
    const d = await run([{ ...llm(), enabled: false }, tok]);
    expect(d.policies!.map(p => [p.type, p.weight])).toEqual([['tokens', 1]]);
  });

  it('pointsForTier favours the tier and its neighbour', () => {
    expect(pointsForTier('medium')).toEqual({ low: 0.4, medium: 1, high: 0.4 });
  });
});
