import type { ChatCompletionRequest, ModelConfig } from '@routerly/shared';
import { getProviderAdapter } from '../provider/registry.js';
import { UNTRACKED } from '../reverse-proxy/attribution.js';
import { deterministicSampling, isTruncated, outputBudget, upstreamName } from '../provider/internal-call.js';
import { stripJsonFence } from '../provider/json-fence.js';
import type { DecisionAnswer, DecisionOptions, DecisionQuestion, DecisionResult } from './types.js';

// A decision model that is not a TypeSafe endpoint (ROUT-1105): any chat model whose operator declared
// `capabilities.decision`. One chat call answers every question, as JSON. The answers are read strictly:
// a missing, out-of-range or unknown answer fails the attempt, so the reserves take over (never the client).

const DEFAULT_TIMEOUT_MS = 60_000;
/** Visible answer: a fixed part plus a little per question (an answer is a short object). */
const BASE_MAX_TOKENS = 200;
const TOKENS_PER_QUESTION = 80;
const MAX_ANSWER_TOKENS = 8_000;

const NOOP_LOG = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, child: () => NOOP_LOG };

function instructionsFor(questions: Record<string, DecisionQuestion>): string {
  const names = Object.entries(questions).map(([name, q]) => {
    const lines = [`- "${name}" (${q.type}): ${q.instructions}`];
    if (q.type === 'noul') {
      lines.push(`  answer {"type":"noul","noul":<0..1, probability that the statement holds>,"confidence":<0..1>}`);
      if (q.criteria?.true) lines.push(`  true when: ${q.criteria.true}`);
      if (q.criteria?.false) lines.push(`  false when: ${q.criteria.false}`);
    } else if (q.type === 'choice') {
      lines.push(`  answer {"type":"choice","choice":<one key>,"confidence":<0..1>,"probabilities":{<key>:<0..1>}}`);
      for (const [key, criterion] of Object.entries(q.criteria)) lines.push(`  "${key}"${criterion ? `: ${criterion}` : ''}`);
    } else {
      lines.push(`  answer {"type":"score","score":<integer 0..${q.criteria.length - 1}>,"confidence":<0..1>}`);
      q.criteria.forEach((criterion, i) => lines.push(`  ${i}: ${criterion}`));
    }
    return lines.join('\n');
  });
  return [
    'You answer decision questions about a request. Reply with one JSON object only, no prose:',
    '{"answers": {"<question name>": <answer>}}. Answer every question, using the names below.',
    'confidence is how sure you are, from 0 to 1.',
    '',
    ...names,
  ].join('\n');
}

function unit(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error(`${what} must be a number from 0 to 1`);
  return value;
}

function confidenceOf(a: Record<string, unknown>, name: string): number {
  return a['confidence'] === undefined ? 0 : unit(a['confidence'], `confidence of "${name}"`);
}

function probabilitiesOf(a: Record<string, unknown>, name: string): Record<string, number> {
  const raw = a['probabilities'];
  if (raw === undefined) return {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`probabilities of "${name}" must be an object`);
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, unit(v, `probability "${k}" of "${name}"`)]));
}

/** One answer, validated against its question. Anything else throws: an unusable answer is a failed attempt. */
export function readAnswer(name: string, question: DecisionQuestion, raw: unknown): DecisionAnswer {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`answer "${name}" is not an object`);
  const a = raw as Record<string, unknown>;
  if (question.type === 'noul') {
    if (a['type'] !== 'noul') throw new Error(`answer "${name}" must be of type noul`);
    return { type: 'noul', probability: unit(a['noul'], `noul of "${name}"`) };
  }
  if (question.type === 'choice') {
    if (a['type'] !== 'choice') throw new Error(`answer "${name}" must be of type choice`);
    const choice = a['choice'];
    if (typeof choice !== 'string' || !Object.prototype.hasOwnProperty.call(question.criteria, choice)) throw new Error(`choice of "${name}" is not one of its keys`);
    return { type: 'choice', choice, confidence: confidenceOf(a, name), probabilities: probabilitiesOf(a, name) };
  }
  if (a['type'] !== 'score') throw new Error(`answer "${name}" must be of type score`);
  const max = question.criteria.length - 1;
  const score = a['score'];
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > max) throw new Error(`score of "${name}" must be from 0 to ${max}`);
  return { type: 'score', score, confidence: confidenceOf(a, name), probabilities: probabilitiesOf(a, name) };
}

/** Rejects with the signal's reason (a TimeoutError when the budget ran out) as soon as it aborts. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      v => { signal.removeEventListener('abort', onAbort); resolve(v); },
      e => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

export async function chatDecide(
  model: ModelConfig,
  state: string,
  questions: Record<string, DecisionQuestion>,
  opts: DecisionOptions = {},
): Promise<DecisionResult> {
  const t0 = Date.now();
  const names = Object.keys(questions);
  const request: ChatCompletionRequest = {
    model: upstreamName(model),
    messages: [
      { role: 'system', content: instructionsFor(questions) },
      { role: 'user', content: state },
    ],
    max_tokens: outputBudget(Math.min(MAX_ANSWER_TOKENS, BASE_MAX_TOKENS + TOKENS_PER_QUESTION * names.length)),
    ...deterministicSampling(model),
    ...(model.capabilities?.json === true ? { response_format: { type: 'json_object' } } : {}),
  } as ChatCompletionRequest;

  const timeout = AbortSignal.timeout(opts.timeoutMs ?? model.timeout ?? DEFAULT_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

  let call: Promise<Awaited<ReturnType<ReturnType<typeof getProviderAdapter>['chatCompletion']>>>;
  if (model.provider === 'openai-oauth') {
    // Same call as the chat lane and the model test (Codex backend, same credential).
    const { streamOpenAIOAuthChunks, chunksToChatResponse } = await import('../reverse-proxy/lanes/openaiOAuthForward.js');
    call = chunksToChatResponse(
      streamOpenAIOAuthChunks(request as unknown as Record<string, unknown>, model, NOOP_LOG as never, { traceId: `decision-${t0}`, attribution: UNTRACKED }),
      model.id,
    ) as typeof call;
  } else {
    call = getProviderAdapter(model).chatCompletion(request, model, { signal });
  }
  const response = await untilAborted(call, signal);
  if (isTruncated(response)) throw new Error('Malformed response: the answer was cut at the output cap');

  const text = response.choices?.[0]?.message?.content;
  if (typeof text !== 'string') throw new Error('Malformed response: no text in the answer');
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonFence(text.trim()));
  } catch {
    throw new Error('Malformed response: the answer is not JSON');
  }
  // Some local models (qwen3.5 on Ollama) drop the "answers" envelope and send the answers map itself: read it
  // the same way, every question is still checked below (ROUT-1017).
  const answers = (parsed as { answers?: unknown } | null)?.answers ?? parsed;
  if (typeof answers !== 'object' || answers === null || Array.isArray(answers)) throw new Error('Malformed response: missing answers');
  const out: Record<string, DecisionAnswer> = {};
  for (const name of names) {
    if (!Object.prototype.hasOwnProperty.call(answers, name)) throw new Error(`Malformed response: no answer for "${name}"`);
    out[name] = readAnswer(name, questions[name]!, (answers as Record<string, unknown>)[name]);
  }
  return {
    model: model.id,
    answers: out,
    inputTokens: response.usage?.prompt_tokens ?? 0,
    outputTokens: response.usage?.completion_tokens ?? 0,
    latencyMs: Date.now() - t0,
  };
}
