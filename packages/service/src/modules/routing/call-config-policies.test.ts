import { afterEach, describe, expect, it, vi } from 'vitest';
import { setResilienceStore } from '../resilience/index.js';
import { InMemoryResilienceStore } from '../resilience/store.js';
import type { CallConfig, CallPolicy, ModelConfig, RouterConfig } from '@routerly/shared';
import { capFromScore, decideCallConfig, pointsForTier, type CallPolicyDeps } from './call-config-policies.js';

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
  track: async () => {},
  limits: async () => {},
  ...over,
});
const run = (policies: CallPolicy[] | undefined, over: Partial<CallPolicyDeps> = {}) =>
  decideCallConfig(short, cfg(policies), 'router', { router, deps: deps(over) });

describe('call-config policies', () => {
  it('without policies (none on by default) the decision falls back to the mechanical tier', async () => {
    const d = await run(undefined);
    expect(d.tier).toBe('low');
    expect(d.desired).toEqual(tiers.low);
    expect(d.fallback).toBe(true);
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

describe('call-config policies, values mode (ROUT-841 v3)', () => {
  const vtiers = { low: { effort: 'low' as const, maxOutputTokens: 512 }, medium: { effort: 'medium' as const }, high: { effort: 'high' as const, maxOutputTokens: 4000 } };
  const vcfg = (policies: CallPolicy[], t: CallConfig['tiers'] = vtiers): CallConfig => ({ enabled: true, tiers: t, policies });
  const vrun = (policies: CallPolicy[], over: Partial<CallPolicyDeps> = {}, t?: CallConfig['tiers']) =>
    decideCallConfig(short, vcfg(policies, t), 'router', { router, deps: deps(over) });
  const llmV = (extra: object = {}) => llm({ mode: 'values', ...extra });
  const decV = (extra: object = {}) => dec({ mode: 'values', ...extra });

  it('tier mode is unchanged: no values combined', async () => {
    const d = await vrun([tok, llm()], { chat: chatSays('{"tier":"high","effort":"high"}') });
    expect(d.valuesCombined).toBeUndefined();
    expect(d.desired).toEqual(vtiers.low);
  });

  it('(a) tokens w2 low + llm values w1 high/4000: effort medium, cap 1675 (hand computed)', async () => {
    const d = await vrun([tok, llmV()], { chat: chatSays('{"tier":"high","effort":"high","maxOutputTokens":4000}') });
    expect(d.tier).toBe('low');
    expect(d.valuesCombined).toBe(true);
    // effort round((2*1+1*3)/3)=2 medium; cap round((2*512+4000)/3)=1675
    expect(d.desired).toEqual({ effort: 'medium', maxOutputTokens: 1675 });
    expect(d.policies![1]).toMatchObject({ mode: 'values', proposed: { effort: 'high', maxOutputTokens: 4000 } });
  });

  it('(b) inverted order gives different values', async () => {
    const d = await vrun([llmV(), tok], { chat: chatSays('{"tier":"high","effort":"high","maxOutputTokens":4000}') });
    // effort round((2*3+1)/3)=round(2.33)=2; cap round((8000+512)/3)=2837
    expect(d.desired).toEqual({ effort: 'medium', maxOutputTokens: 2837 });
    expect(d.tier).toBe('high');
  });

  it('(c) caps out of range are clamped and flagged', async () => {
    const big = await vrun([llmV()], { chat: chatSays('{"tier":"high","maxOutputTokens":5000000}') });
    expect(big.desired.maxOutputTokens).toBe(4000);
    expect(big.policies![0]!.adjusted).toEqual({ maxOutputTokens: 'clamped' });
    const small = await vrun([llmV()], { chat: chatSays('{"tier":"low","maxOutputTokens":3}') });
    expect(small.desired.maxOutputTokens).toBe(512);
  });

  it('(d) unusable values are rejected per setting and the column of the chosen tier is used', async () => {
    for (const bad of ['"abc"', '12.5', '-1']) {
      const d = await vrun([llmV()], { chat: chatSays(`{"tier":"high","effort":"extreme","maxOutputTokens":${bad}}`) });
      expect(d.policies![0]!.adjusted).toEqual({ effort: 'rejected', maxOutputTokens: 'rejected' });
      expect(d.desired).toEqual({ effort: 'high', maxOutputTokens: 4000 });
    }
  });

  it('(e) invalid JSON or no tier fails the policy, excluded from tier and values', async () => {
    for (const bad of ['not json {', '{"effort":"high"}']) {
      const d = await vrun([tok, llmV()], { chat: chatSays(bad) });
      expect(d.policies![1]!.status).toBe('failed');
      expect(d.valuesCombined).toBeUndefined();
      expect(d.desired).toEqual(vtiers.low);
    }
  });

  it('(f1) an incoherent final result (low tier, effort high) applies with a warning', async () => {
    const d = await vrun([llmV()], { chat: chatSays('{"tier":"low","effort":"high"}') });
    expect(d.tier).toBe('low');
    expect(d.desired.effort).toBe('high');
    expect(d.warnings).toEqual(['low_tier_high_effort']);
  });

  it('(f2) a policy proposing low/high but combined to low/medium: no warning, proposal kept', async () => {
    const d = await vrun([tok, llmV()], { chat: chatSays('{"tier":"low","effort":"high"}') });
    expect(d.desired.effort).toBe('medium');
    expect(d.warnings).toBeUndefined();
    expect(d.policies![1]!.proposed).toEqual({ effort: 'high' });
  });

  it('(g) a setting the operator does not manage is ignored', async () => {
    const d = await vrun([llmV()], { chat: chatSays('{"tier":"high","verbosity":"high"}') });
    expect(d.policies![0]!.adjusted).toEqual({ verbosity: 'not_managed' });
    expect(d.desired.verbosity).toBeUndefined();
  });

  it('(h) a timed out values policy is left out', async () => {
    const d = await vrun([llmV({ timeoutMs: 500 }), tok], { chat: chatSays('{"tier":"high","effort":"high"}', 2000) });
    expect(d.policies![0]!.status).toBe('timeout');
    expect(d.valuesCombined).toBeUndefined();
    expect(d.desired).toEqual(vtiers.low);
  });

  it('(i) all values policies failing: tier columns; none answering: mechanical fallback', async () => {
    const boom = (async () => { throw new Error('down'); }) as never;
    const d = await vrun([llmV()], { chat: boom });
    expect(d.fallback).toBe(true);
    expect(d.desired).toEqual(vtiers.low);
  });

  it('(k) decision in values mode: choices and a length score mapped linearly to the cap', async () => {
    const t = { low: { effort: 'low' as const, maxOutputTokens: 512 }, high: { effort: 'high' as const, maxOutputTokens: 8192 } };
    const seen: Record<string, unknown>[] = [];
    const decideWith = (score: number) => (async (_m: unknown, _s: unknown, q: Record<string, unknown>) => {
      seen.push(q);
      return { ok: true, result: { model: 'd', inputTokens: 1, outputTokens: 1, latencyMs: 1, answers: {
        complexity: { type: 'choice', choice: 'high', confidence: 1, probabilities: {} },
        effort: { type: 'choice', choice: 'medium', confidence: 1, probabilities: {} },
        length: { type: 'score', score, confidence: 1, probabilities: {} },
      } } };
    }) as never;
    const d = await vrun([decV()], { decide: decideWith(3.2) }, t);
    expect(Object.keys(seen[0]!)).toEqual(['complexity', 'effort', 'length']); // verbosity not managed: not asked
    expect(d.desired).toEqual({ effort: 'medium', maxOutputTokens: 6656 });
    // ROUT-1105: the length score is 0..N-1 (N = 5 criteria), as in the TypeSafe spec: 0 is the shortest answer.
    expect(capFromScore(0, [512, 8192])).toBe(512);
    expect(capFromScore(1, [512, 8192])).toBe(2432);
    expect(capFromScore(2, [512, 8192])).toBe(4352);
    expect(capFromScore(3, [512, 8192])).toBe(6272);
    expect(capFromScore(4, [512, 8192])).toBe(8192);
    expect(capFromScore(-1, [512, 8192])).toBe(512);
    expect(capFromScore(7, [512, 8192])).toBe(8192);
    expect(capFromScore(2.5, [512, 8192])).toBe(5312);
    expect(capFromScore(3, [900, 900])).toBe(900);
  });

  it('(m) a proposed level above the columns is clamped into them', async () => {
    const t = { low: { effort: 'low' as const, verbosity: 'low' as const }, medium: { effort: 'medium' as const, verbosity: 'medium' as const } };
    const d = await vrun([llmV()], { chat: chatSays('{"tier":"medium","effort":"high","verbosity":"high"}') }, t);
    expect(d.desired).toEqual({ effort: 'medium', verbosity: 'medium' });
    expect(d.policies![0]!.adjusted).toEqual({ effort: 'clamped', verbosity: 'clamped' });
  });

  it('(l) never throws, also on a model that returns garbage objects', async () => {
    const weird = (async () => ({ choices: [{ message: { content: '{"tier":"high","maxOutputTokens":{"x":1}}' } }] })) as never;
    const d = await vrun([llmV(), tok], { chat: weird });
    expect(d.policies![0]!.adjusted).toEqual({ maxOutputTokens: 'rejected' });
  });
});

describe('call-config policies, fallback models (ROUT-865)', () => {
  const miniB = { ...chatModel, id: 'oa/mini-b' } as unknown as ModelConfig;
  const d2 = (over: Partial<CallPolicyDeps> = {}) => ({ models: async () => [chatModel, miniB, decModel], ...over });
  const go = (policy: CallPolicy, over: Partial<CallPolicyDeps> = {}) => decideCallConfig(short, cfg([policy, tok]), 'router', { router, deps: deps(d2(over)) });
  const byModel = (map: Record<string, () => Promise<unknown>>): CallPolicyDeps['chat'] => ((_r: unknown, m: ModelConfig) => (map[m.id] ?? map['*']!)()) as never;
  const ok = async () => ({ choices: [{ message: { content: '{"tier":"high"}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });

  it('main model ok: the reserve is never called', async () => {
    const chat = vi.fn(byModel({ '*': ok }));
    const d = await go(llm({ fallbackModelIds: ['oa/mini-b'] }), { chat });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(d.policies![0]).toMatchObject({ status: 'ok', model: 'oa/mini' });
    expect(d.policies![0]!.attempts).toHaveLength(1);
  });

  it('main model error: the first reserve answers, attempts say why', async () => {
    const d = await go(llm({ fallbackModelIds: ['oa/mini-b'] }), { chat: byModel({ 'oa/mini': async () => { throw new Error('boom'); }, '*': ok }) });
    expect(d.tier).toBe('high');
    expect(d.policies![0]).toMatchObject({ status: 'ok', model: 'oa/mini-b' });
    expect(d.policies![0]!.attempts!.map(a => [a.model, a.status])).toEqual([['oa/mini', 'failed'], ['oa/mini-b', 'ok']]);
  });

  it('main model missing: goes to the reserve', async () => {
    const d = await go({ type: 'llm', enabled: true, config: { model: 'gone', fallbackModelIds: ['oa/mini-b'] } }, { chat: byModel({ '*': ok }) });
    expect(d.policies![0]).toMatchObject({ status: 'ok', model: 'oa/mini-b' });
  });

  it('a slow main model is aborted and the reserve answers inside the policy timeout', async () => {
    let seen: AbortSignal | undefined;
    const slow = (async (_r: unknown, _m: unknown, ctx: { signal?: AbortSignal }) => { seen = ctx.signal; return new Promise(() => undefined); }) as never;
    const chat = ((r: unknown, m: ModelConfig, c: unknown) => (m.id === 'oa/mini' ? (slow as (...a: unknown[]) => unknown)(r, m, c) : ok())) as never;
    const t0 = Date.now();
    const d = await go(llm({ timeoutMs: 1000, fallbackModelIds: ['oa/mini-b'] }), { chat });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(d.policies![0]).toMatchObject({ status: 'ok', model: 'oa/mini-b' });
    expect(d.policies![0]!.attempts![0]).toMatchObject({ model: 'oa/mini', status: 'timeout' });
    expect(seen?.aborted).toBe(true);
  });

  it('all models slow: timeout, abstention, decision within timeoutMs', async () => {
    const never = (() => new Promise(() => undefined)) as never;
    const t0 = Date.now();
    const d = await go(llm({ timeoutMs: 1000, fallbackModelIds: ['oa/mini-b'] }), { chat: never });
    expect(Date.now() - t0).toBeLessThan(1400);
    expect(d.policies![0]!.status).toBe('timeout');
    expect(d.tier).toBe('low');
  });

  it('a model that fails the privacy requirements is skipped, the reserve is used', async () => {
    const chat = vi.fn(byModel({ '*': ok }));
    const d = await go(llm({ fallbackModelIds: ['oa/mini-b'] }), {
      chat,
      requirements: async () => ({ zeroRetention: true }),
      models: async () => [chatModel, { ...miniB, effectivePrivacy: { retention: { value: 'zero', source: 'declared', verifiedAt: new Date().toISOString() } } } as never],
    });
    expect(d.policies![0]!.attempts![0]).toMatchObject({ model: 'oa/mini', status: 'skipped' });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(d.policies![0]).toMatchObject({ status: 'ok', model: 'oa/mini-b' });
  });

  it('a decision model as reserve of an llm policy is refused with the type reason', async () => {
    const d = await go(llm({ fallbackModelIds: ['ts/dec'] }), { chat: byModel({ '*': async () => { throw new Error('down'); } }) });
    expect(d.policies![0]!.status).toBe('failed');
    expect(d.policies![0]!.attempts![1]!.reason).toMatch(/decision model/);
  });
});

describe('call-config llm policy, answer cut at the output cap (RLY-625)', () => {
  const reply = (content: string, finish_reason: string) => ({ choices: [{ message: { content }, finish_reason }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  const says = (content: string, finish: string): CallPolicyDeps['chat'] => (async () => reply(content, finish)) as never;
  const cut = 'unusable answer (cut at the output cap)';

  it('a cut answer fails the policy, even when a tier could be read from it', async () => {
    const d = await run([llm(), tok], { chat: says('{"tier":"high"}', 'length') });
    expect(d.policies![0]).toMatchObject({ status: 'failed', error: cut });
    expect(d.tier).toBe('low');
  });

  it('values mode takes nothing from a cut answer, and an empty one counts as cut', async () => {
    for (const content of ['{"tier":"high","effort":"high"}', '']) {
      const d = await run([llm({ mode: 'values' })], { chat: says(content, 'length') });
      expect(d.policies![0]).toMatchObject({ status: 'failed', error: cut });
      expect(d.valuesCombined).toBeUndefined();
    }
  });

  it('the reserve model serves when the main one is cut', async () => {
    const miniB = { ...chatModel, id: 'oa/mini-b' } as unknown as ModelConfig;
    const chat = (async (_r: unknown, m: ModelConfig) => (m.id === 'oa/mini' ? reply('{"tier":"low"}', 'length') : reply('{"tier":"high"}', 'stop'))) as never;
    const d = await run([llm({ fallbackModelIds: ['oa/mini-b'] })], { chat, models: async () => [chatModel, miniB] });
    expect(d.tier).toBe('high');
    expect(d.policies![0]).toMatchObject({ status: 'ok', model: 'oa/mini-b' });
  });

  it('the output cap is the answer plus the reasoning headroom, whatever the model name', async () => {
    for (const id of ['oa/gpt-5-nano', 'gemini/gemini-3.5-flash', 'deepseek/deepseek-reasoner', 'anthropic/claude-haiku-4-5']) {
      for (const [mode, cap] of [['tier', 2040], ['values', 2120]] as const) {
        const chat = vi.fn(says('{"tier":"high"}', 'stop'));
        const m = { ...chatModel, id } as unknown as ModelConfig;
        await run([{ type: 'llm', enabled: true, config: { model: id, mode } }], { chat, models: async () => [m] });
        expect((chat.mock.calls[0]![0] as { max_tokens: number }).max_tokens).toBe(cap);
      }
    }
  });
});

describe('call-config decision policy: usage record (ROUT-893)', () => {
  const priced = { ...decModel, cost: { inputPerMillion: 1, outputPerMillion: 1 } } as ModelConfig;
  const second = { ...priced, id: 'ts/dec2' } as ModelConfig;
  const answer = { ok: true, result: { model: 'd', inputTokens: 900, outputTokens: 100, latencyMs: 3, answers: { complexity: { type: 'choice', choice: 'high', confidence: 0.9, probabilities: { low: 0, medium: 0, high: 1 } } } } };
  const exec = async (decide: unknown, policy = dec(), models = [priced, second], track = vi.fn(async (_r: unknown) => {})) => {
    const d = await decideCallConfig(short, cfg([policy]), 'router', {
      router, traceId: 't1', token: { id: 'tk' } as never, deps: deps({ decide: decide as never, models: async () => models, track: track as never }),
    });
    return { d, records: track.mock.calls.map(c => c[0] as Record<string, unknown>) };
  };

  it('records a routing call with tokens and reports its cost', async () => {
    const { d, records } = await exec(async () => answer);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ callType: 'routing', purpose: 'call-config', routerId: 'r1', traceId: 't1', token: { id: 'tk' }, outcome: 'success', inputTokens: 900, outputTokens: 100 });
    expect(records[0]).not.toHaveProperty('orchestratorId');
    expect(d.policies![0]).toMatchObject({ status: 'ok', costUsd: 0.001 });
  });

  it('leaves the cost out when the price is not tracked', async () => {
    const { d, records } = await exec(async () => answer, dec(), [decModel]);
    expect(records).toHaveLength(1);
    expect(d.policies![0]).not.toHaveProperty('costUsd');
  });

  it('records errors, timeouts and the reserve that answered', async () => {
    const decide = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'aborted', latencyMs: 500, timedOut: true })
      .mockResolvedValueOnce(answer);
    const { d, records } = await exec(decide, dec({ fallbackModelIds: ['ts/dec2'] }));
    expect(records.map(r => [(r['model'] as ModelConfig).id, r['outcome'], r['inputTokens']])).toEqual([['ts/dec', 'error', 0], ['ts/dec2', 'success', 900]]);
    expect(records[0]).not.toHaveProperty('tokensUnknown');
    expect(d.policies![0]!.attempts?.map(a => a.status)).toEqual(['timeout', 'ok']);
  });

  it('records an unusable answer too: the call was made', async () => {
    const { d, records } = await exec(async () => ({ ok: true, result: { ...answer.result, answers: {} } }));
    expect(d.policies![0]).toMatchObject({ status: 'failed' });
    expect(records.map(r => r['outcome'])).toEqual(['success']);
  });

  it('a slow write does not turn an answer in time into a timeout', async () => {
    const track = vi.fn((_r: unknown) => new Promise<void>(() => {}));
    const { d } = await exec(async () => answer, dec({ timeoutMs: 500 }), [priced], track);
    expect(d.policies![0]).toMatchObject({ status: 'ok' });
  });
});

describe('call-config policies, resilience of the routing models (ROUT-1086)', () => {
  const connA = { ...chatModel, id: 'oa/mini', connectionId: 'conn-a' } as unknown as ModelConfig;
  const connB = { ...chatModel, id: 'oa/mini-b', connectionId: 'conn-b' } as unknown as ModelConfig;
  const store = () => new InMemoryResilienceStore();
  const ok = async () => ({ choices: [{ message: { content: '{"tier":"high"}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  const byModel = (map: Record<string, () => Promise<unknown>>): CallPolicyDeps['chat'] => ((_r: unknown, m: ModelConfig) => (map[m.id] ?? map['*']!)()) as never;
  const go = (policy: CallPolicy, over: Partial<CallPolicyDeps> = {}, resilience?: InMemoryResilienceStore) => {
    setResilienceStore(resilience);
    return decideCallConfig(short, cfg([policy, tok]), 'router', { router, deps: deps({ models: async () => [connA, connB, decModel], ...over }) });
  };
  afterEach(() => { setResilienceStore(undefined); });

  it('the main model in cooldown is not called: the reserve answers at once, attempt code cooldown', async () => {
    const s = store();
    s.record({ level: 'connection', id: 'conn-a' }, { category: 'rate-limit', retryAfterMs: 60_000 });
    const chat = vi.fn(byModel({ '*': ok }));
    const d = await go(llm({ fallbackModelIds: ['oa/mini-b'] }), { chat }, s);
    expect(chat.mock.calls.map(c => (c[0] as { model: string }).model)).toEqual(['oa/mini-b']);
    expect(d.policies![0]).toMatchObject({ status: 'ok', model: 'oa/mini-b' });
    expect(d.policies![0]!.attempts!.map(a => [a.model, a.status, a.code])).toEqual([['oa/mini', 'skipped', 'cooldown'], ['oa/mini-b', 'ok', undefined]]);
  });

  it('every model of the chain in cooldown: no call, the policy fails and the tier is the mechanical one', async () => {
    const s = store();
    s.record({ level: 'connection', id: 'conn-a' }, { category: 'rate-limit', retryAfterMs: 60_000 });
    s.record({ level: 'connection', id: 'conn-b' }, { category: 'quota', retryAfterMs: 60_000 });
    const chat = vi.fn(byModel({ '*': ok }));
    const d = await go(llm({ fallbackModelIds: ['oa/mini-b'] }), { chat }, s);
    expect(chat).not.toHaveBeenCalled();
    expect(d.policies![0]!.status).toBe('failed');
    expect(d.policies![0]!.attempts!.every(a => a.code === 'cooldown')).toBe(true);
    expect(d.policies!.find(p => p.type === 'tokens')?.status).toBe('ok');
  });

  it('a breaker-open main model goes last: the closed reserve is asked first', async () => {
    const s = store();
    for (let i = 0; i < 5; i++) s.record({ level: 'connection', id: 'conn-a' }, { category: 'server' });
    const chat = vi.fn(byModel({ '*': ok }));
    await go(llm({ fallbackModelIds: ['oa/mini-b'] }), { chat }, s);
    expect(chat.mock.calls.map(c => (c[0] as { model: string }).model)).toEqual(['oa/mini-b']);
  });

  it('a decision model that answers with a 429 cools its connection down (fault recorded like a completion)', async () => {
    const s = store();
    const decide = vi.fn(async () => ({ ok: false as const, error: 'HTTP 429', latencyMs: 1, timedOut: false, fault: { category: 'rate-limit' as const, retryAfterMs: 60_000 } }));
    await go(dec(), { decide: decide as never }, s);
    expect(s.snapshot().entries.find(e => e.key.level === 'connection' && e.key.id === 'typesafe')?.cooldownUntil).toBeGreaterThan(Date.now());
  });

  it('a decision timeout is our own deadline: nothing is recorded', async () => {
    const s = store();
    const decide = vi.fn(async () => ({ ok: false as const, error: 'aborted', latencyMs: 1, timedOut: true }));
    await go(dec(), { decide: decide as never }, s);
    expect(s.snapshot().entries).toEqual([]);
  });
});
