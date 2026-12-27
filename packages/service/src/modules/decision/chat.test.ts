import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ModelConfig } from '@routerly/shared';

const chatCompletion = vi.fn();
vi.mock('../provider/registry.js', () => ({ getProviderAdapter: () => ({ chatCompletion }) }));
const codexChunks = vi.fn();
vi.mock('../reverse-proxy/lanes/openaiOAuthForward.js', async () => ({
  chunksToChatResponse: (await import('../provider/responses-compat.js')).chunksToChatResponse,
  streamOpenAIOAuthChunks: codexChunks,
}));

const { chatDecide, readAnswer } = await import('./chat.js');
const { decide } = await import('./dispatch.js');
const { decideWithReserves } = await import('./reserves.js');

const model = { id: 'openai/gpt-decider', provider: 'openai', apiKey: 'k', upstreamModelId: 'gpt-decider', capabilities: { decision: true, json: true }, timeout: 5000 } as unknown as ModelConfig;
const questions = {
  complex: { type: 'choice' as const, instructions: 'How hard?', criteria: { low: 'simple', medium: 'some', high: 'hard' } },
  length: { type: 'score' as const, instructions: 'How long?', criteria: ['short', 'medium', 'long', 'very long'] },
  greeting: { type: 'noul' as const, instructions: 'Is it a greeting?', criteria: { true: 'hello', false: 'other' } },
};
const reply = (content: string | null, usage = { prompt_tokens: 40, completion_tokens: 9 }) => ({ choices: [{ message: { content } }], usage });
const cut = (content: string | null) => ({ ...reply(content), choices: [{ message: { content }, finish_reason: 'length' }] });
const good = { answers: { complex: { type: 'choice', choice: 'low', confidence: 0.9, probabilities: { low: 0.9 } }, length: { type: 'score', score: 2, confidence: 0.5 }, greeting: { type: 'noul', noul: 0.1 } } };

beforeEach(() => { chatCompletion.mockReset(); });

describe('readAnswer (strict, ROUT-1105)', () => {
  it('accepts an answer inside its question', () => {
    expect(readAnswer('length', questions.length, { type: 'score', score: 3 })).toEqual({ type: 'score', score: 3, confidence: 0, probabilities: {} });
    expect(readAnswer('complex', questions.complex, { type: 'choice', choice: 'high', confidence: 1 })).toMatchObject({ choice: 'high', confidence: 1 });
    expect(readAnswer('greeting', questions.greeting, { type: 'noul', noul: 0 })).toEqual({ type: 'noul', probability: 0 });
  });
  it('rejects what the question does not allow', () => {
    expect(() => readAnswer('length', questions.length, { type: 'score', score: 4 })).toThrow(/from 0 to 3/);
    expect(() => readAnswer('length', questions.length, { type: 'score', score: -1 })).toThrow(/from 0 to 3/);
    expect(() => readAnswer('length', questions.length, { type: 'score', score: '2' })).toThrow();
    expect(() => readAnswer('complex', questions.complex, { type: 'choice', choice: 'extreme' })).toThrow(/not one of its keys/);
    expect(() => readAnswer('greeting', questions.greeting, { type: 'noul', noul: 1.2 })).toThrow(/from 0 to 1/);
    expect(() => readAnswer('complex', questions.complex, { type: 'choice', choice: 'low', confidence: 2 })).toThrow(/confidence/);
    expect(() => readAnswer('complex', questions.complex, { type: 'choice', choice: 'low', probabilities: { low: 'x' } })).toThrow(/probability/);
    expect(() => readAnswer('complex', questions.complex, 'low')).toThrow(/not an object/);
  });
});

describe('chatDecide', () => {
  it('asks one chat call, reads fenced JSON and the usage', async () => {
    chatCompletion.mockResolvedValue(reply('```json\n' + JSON.stringify(good) + '\n```'));
    const r = await chatDecide(model, 'the request', questions);
    expect(r.answers['complex']).toMatchObject({ type: 'choice', choice: 'low', confidence: 0.9 });
    expect(r.answers['length']).toMatchObject({ type: 'score', score: 2 });
    expect(r.inputTokens).toBe(40);
    expect(r.outputTokens).toBe(9);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    const [req] = chatCompletion.mock.calls[0]!;
    expect(req.messages[1]).toEqual({ role: 'user', content: 'the request' });
    expect(req.messages[0].content).toContain('integer 0..3');
    expect(req.response_format).toEqual({ type: 'json_object' });
    expect(req.temperature).toBe(0);
    expect(req.max_tokens).toBe(2000 + 200 + 80 * 3);
  });
  it('gives every model the reasoning headroom, whatever its name, also past the answer limit (RLY-625)', async () => {
    chatCompletion.mockResolvedValue(reply(JSON.stringify(good)));
    for (const id of ['openai/gpt-5-nano', 'gemini/gemini-3.5-flash', 'qwen/qwen3.5']) {
      await chatDecide({ ...model, id, upstreamModelId: id.split('/')[1]! } as ModelConfig, 's', questions);
      expect(chatCompletion.mock.lastCall![0].max_tokens).toBe(2440);
    }
    const many = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`q${i}`, questions.greeting]));
    chatCompletion.mockResolvedValue(reply(JSON.stringify(Object.fromEntries(Object.keys(many).map(k => [k, { type: 'noul', noul: 0 }])))));
    await chatDecide(model, 's', many);
    expect(chatCompletion.mock.lastCall![0].max_tokens).toBe(10_000);
  });
  it('refuses an answer cut at the output cap, even when it parses (RLY-625)', async () => {
    for (const content of [JSON.stringify(good), '{"answers": {"comp', '', null]) {
      chatCompletion.mockResolvedValueOnce(cut(content));
      await expect(chatDecide(model, 's', questions)).rejects.toThrow('Malformed response: the answer was cut at the output cap');
    }
  });
  it('refuses a cut answer of the Codex backend too (openai-oauth)', async () => {
    codexChunks.mockImplementation(async function* () {
      yield { id: 'c', choices: [{ index: 0, delta: { content: JSON.stringify(good) }, finish_reason: 'length' }] };
    });
    await expect(chatDecide({ ...model, provider: 'openai-oauth' } as ModelConfig, 's', questions)).rejects.toThrow(/cut at the output cap/);
  });
  it('lets the reserve answer when the first model is cut (RLY-625)', async () => {
    chatCompletion.mockResolvedValueOnce(cut(JSON.stringify(good))).mockResolvedValueOnce(reply(JSON.stringify(good)));
    const models = [{ ...model, id: 'a' }, { ...model, id: 'b' }] as ModelConfig[];
    const out = await decideWithReserves(['a', 'b'], 's', questions, {
      router: { id: 'r1' } as never,
      timeoutMs: 5000,
      interpret: () => ({ ok: true, value: 'v' }),
      deps: { models: async () => models, track: (async () => {}) as never, requirements: async () => ({}) as never, limits: async () => {} },
    });
    expect(out).toMatchObject({ ok: true, model: 'b' });
    expect(out.attempts.map(a => [a.model, a.status])).toEqual([['a', 'failed'], ['b', 'ok']]);
    expect(out.attempts[0]!.reason).toMatch(/cut at the output cap/);
  });
  it('omits json mode for a model not declared json', async () => {
    chatCompletion.mockResolvedValue(reply(JSON.stringify(good)));
    await chatDecide({ ...model, capabilities: { decision: true } } as ModelConfig, 's', questions);
    expect(chatCompletion.mock.calls[0]![0].response_format).toBeUndefined();
  });
  it('fails on a non-JSON answer, a missing question or an invalid value (the reserves take over)', async () => {
    chatCompletion.mockResolvedValueOnce(reply('<html>gateway</html>'));
    await expect(chatDecide(model, 's', questions)).rejects.toThrow(/not JSON/);
    chatCompletion.mockResolvedValueOnce(reply(JSON.stringify({ answers: { complex: good.answers.complex } })));
    await expect(chatDecide(model, 's', questions)).rejects.toThrow(/no answer for "length"/);
    chatCompletion.mockResolvedValueOnce(reply(JSON.stringify({ answers: { ...good.answers, length: { type: 'score', score: 9 } } })));
    await expect(chatDecide(model, 's', questions)).rejects.toThrow(/from 0 to 3/);
    chatCompletion.mockResolvedValueOnce(reply(null));
    await expect(chatDecide(model, 's', questions)).rejects.toThrow(/no text/);
  });
  it('reads answers sent without the "answers" envelope, still strictly (ROUT-1017, qwen3.5 on Ollama)', async () => {
    chatCompletion.mockResolvedValueOnce(reply(JSON.stringify(good.answers)));
    const r = await chatDecide(model, 's', questions);
    expect(r.answers['complex']).toMatchObject({ type: 'choice', choice: 'low' });
    chatCompletion.mockResolvedValueOnce(reply(JSON.stringify({ complex: good.answers.complex })));
    await expect(chatDecide(model, 's', questions)).rejects.toThrow(/no answer for "length"/);
    chatCompletion.mockResolvedValueOnce(reply(JSON.stringify([good.answers])));
    await expect(chatDecide(model, 's', questions)).rejects.toThrow(/missing answers/);
    chatCompletion.mockResolvedValueOnce(reply('null'));
    await expect(chatDecide(model, 's', questions)).rejects.toThrow(/missing answers/);
  });
  it('stops at the time limit with a TimeoutError', async () => {
    chatCompletion.mockImplementation(() => new Promise(() => {}));
    await expect(chatDecide(model, 's', questions, { timeoutMs: 20 })).rejects.toMatchObject({ name: 'TimeoutError' });
  });
  it('stops when the caller aborts', async () => {
    chatCompletion.mockImplementation(() => new Promise(() => {}));
    const ac = new AbortController();
    const p = chatDecide(model, 's', questions, { signal: ac.signal, timeoutMs: 60_000 });
    ac.abort(new Error('client gone'));
    await expect(p).rejects.toThrow('client gone');
  });
  it('is the decision adapter of a chat model declared decision (dispatch), and of no other', async () => {
    chatCompletion.mockResolvedValue(reply(JSON.stringify(good)));
    const r = await decide(model, 's', questions);
    expect(r.answers['greeting']).toEqual({ type: 'noul', probability: 0.1 });
    await expect(decide({ ...model, capabilities: undefined } as unknown as ModelConfig, 's', questions)).rejects.toThrow(/is not a decision model/);
  });
});
