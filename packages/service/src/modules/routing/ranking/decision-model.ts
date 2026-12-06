import type { AuxiliaryKind } from '@routerly/shared';
import {
  CALL_POLICY_DEFAULT_TIMEOUT_MS,
  RANKING_DECISION_MIN_CONFIDENCE,
  type ChatCompletionRequest,
  type PrivacyRequirements,
  type RankingDecisionConfig,
  type RouterConfig,
  type RouterToken,
  type TraceEntry,
} from '@routerly/shared';
import { decideWithReserves, type DecideReservesEnv, type DecisionAttempt, type DecisionFailureCode } from '../../decision/reserves.js';
import type { DecisionResult } from '../../decision/dispatch.js';
import { requestDigest } from '../request-content.js';

/**
 * Ranking by a decision model (ROUT-299). The model is the arbiter between the policy results: it receives the
 * request and, for every candidate, what each policy said, and answers one choice question per pair of candidates
 * ("which of these two should serve the request"). A candidate's score is its mean probability of winning its
 * pairs, and the profile's selector turns the scores into the order. Pairs, not one score per candidate: asked on
 * its own a candidate is judged without the others and jev-latest ignored the policies (measured 24/11/2026). Used for models (router,
 * passthrough, profiles) and for the candidate routers of an orchestrator: same function, different items.
 * Never throws: with no usable answer the caller ranks with the default algorithm and says so in the trace
 * (`unavailable`: no model answered; `uncertain`: below minConfidence; `skipped`: the model was not asked).
 */

/**
 * Pairs grow as n(n-1)/2: 10 candidates are 45 questions in one call (about 0.4 s, 3.5k input tokens on jev-latest).
 * ponytail: above this the default algorithm ranks; arbitrate only the default top 10 if bigger routers need it.
 */
export const RANKING_DECISION_MAX_CANDIDATES = 10;

export interface RankItem {
  id: string;
  /** Readable name shown to the model instead of the id. */
  label?: string;
  /** What each policy (or signal) said about this candidate, 0..1, 1 = best; weight as in the default algorithm (absent = 1). */
  signals: { name: string; value: number; weight?: number }[];
}

export interface DecisionRankEnv {
  request: ChatCompletionRequest;
  /** Kind of an accessory request (ROUT-1110): the model reads its description, not its text. */
  auxiliary?: AuxiliaryKind;
  router: RouterConfig;
  token?: RouterToken;
  traceId?: string;
  privacy?: PrivacyRequirements;
  orchestratorId?: string;
  emit?: (entry: TraceEntry) => void;
  log?: { warn: (obj: object, msg?: string) => void };
  /** Test seams. */
  deps?: DecideReservesEnv<unknown>['deps'];
}

export type RankAttempt = DecisionAttempt;

/** Why the decision model was not asked: the candidates leave nothing to arbitrate, or too many to rank. */
export type DecisionSkipCode = 'few_candidates' | 'too_many_candidates' | 'no_signal';
/** Code of a ranking the default made: the dashboard words it in the operator's language (`message` stays for logs). */
export type RankingDecisionCode = DecisionFailureCode | DecisionSkipCode;

export type DecisionRankOutcome =
  | { ok: true; scores: Map<string, number>; confidence: number; model: string; attempts: RankAttempt[]; latencyMs: number; inputTokens: number; outputTokens: number}
  | { ok: false; reason: 'unavailable' | 'uncertain' | 'skipped'; code?: RankingDecisionCode; max?: number; message: string; confidence?: number; attempts: RankAttempt[]; latencyMs: number };

/** Option id of a candidate: indexed so ids stay valid whatever the model id contains. */
const qid = (i: number): string => `c${i}`;
/**
 * A policy result in words and number. jev-latest does not compare bare numbers: with "cheapest=0.10" it chose by
 * position (the first option won every pair) and by its own idea of the model names; with words it follows the
 * results and, when the policies disagree, the request (measured 24/11/2026).
 */
const inWords = (v: number): string => v >= 0.8 ? 'excellent' : v >= 0.6 ? 'good' : v >= 0.4 ? 'fair' : v >= 0.2 ? 'poor' : 'very poor';
const describe = (it: RankItem): string =>
  `${it.label ?? it.id}: ${it.signals.length > 0 ? it.signals.map(s => `${s.name} ${inWords(s.value)} (${s.value.toFixed(2)})`).join(', ') : 'no policy signal'}`;
const pairs = (n: number): [number, number][] => {
  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) out.push([i, j]);
  return out;
};

export function rankingState(request: ChatCompletionRequest, items: RankItem[], auxiliary?: AuxiliaryKind): string {
  const rows = items.map((it, i) => `${qid(i)} = ${describe(it)}`);
  // The weights tell the model which results matter most, as they do for the default algorithm.
  // Union over all candidates (by name): one without data for a policy must not hide it from the header.
  const policies = [...new Map(items.flatMap(it => it.signals).map(s => [s.name, s])).values()].sort((a, b) => (b.weight ?? 1) - (a.weight ?? 1));
  const head = policies.length > 0
    ? `Policies configured by the operator, most important first (weight): ${policies.map(p => `${p.name} (${p.weight ?? 1})`).join(', ')}. ` +
      'They are the ranking criteria: a candidate that scores better on the more important policies fits better.\n\n'
    : '';
  return `${requestDigest(request, auxiliary)}\n\n${head}Candidates with the result of each policy (0 = worst, 1 = best):\n${rows.join('\n')}`;
}

/** One choice per pair; each option carries the candidate's policy results, which is what keeps the answer on them. */
export function rankingQuestions(items: RankItem[]): Record<string, { type: 'choice'; instructions: string; criteria: Record<string, string> }> {
  return Object.fromEntries(pairs(items.length).map(([i, j]) => [`p${i}_${j}`, {
    type: 'choice' as const,
    instructions: 'Which of these two candidates should serve this request?',
    criteria: { [qid(i)]: describe(items[i]!), [qid(j)]: describe(items[j]!) },
  }]));
}

/** Each candidate's wins over its pairs; null when a pair has no usable choice. */
function readPairs(answers: DecisionResult['answers'], n: number): { wins: number[]; confidence: number } | null {
  const wins = new Array<number>(n).fill(0);
  const asked = pairs(n);
  let confidenceSum = 0;
  for (const [i, j] of asked) {
    const a = answers[`p${i}_${j}`];
    if (a?.type !== 'choice' || (a.choice !== qid(i) && a.choice !== qid(j))) return null;
    // Probability that i beats j; without a usable distribution the choice itself counts.
    const pi = a.probabilities?.[qid(i)], pj = a.probabilities?.[qid(j)];
    const p = Number.isFinite(pi) && Number.isFinite(pj) && pi! + pj! > 0 ? pi! / (pi! + pj!) : a.choice === qid(i) ? 1 : 0;
    wins[i]! += p;
    wins[j]! += 1 - p;
    confidenceSum += Number.isFinite(a.confidence) ? a.confidence : 0;
  }
  return { wins, confidence: +(confidenceSum / asked.length).toFixed(4) };
}

export async function rankWithDecisionModel(items: RankItem[], config: RankingDecisionConfig, env: DecisionRankEnv): Promise<DecisionRankOutcome> {
  const skip = (code: DecisionSkipCode, message: string, max?: number): DecisionRankOutcome =>
    ({ ok: false, reason: 'skipped', code, ...(max !== undefined ? { max } : {}), message, attempts: [], latencyMs: 0 });
  if (items.length < 2) return skip('few_candidates', 'fewer than two candidates: nothing to arbitrate');
  if (items.length > RANKING_DECISION_MAX_CANDIDATES) {
    return skip('too_many_candidates', `${items.length} candidates, the decision model ranks at most ${RANKING_DECISION_MAX_CANDIDATES}`, RANKING_DECISION_MAX_CANDIDATES);
  }
  // Without a policy that tells the candidates apart the model would rank on its idea of the names: not a decision.
  if (items.every(it => it.signals.length === 0)) return skip('no_signal', 'no policy tells the candidates apart: nothing to arbitrate');
  const { emit, log, deps, router, token, traceId, privacy, orchestratorId, request, auxiliary } = env;
  const out = await decideWithReserves([config.model, ...(config.fallbackModelIds ?? [])], rankingState(request, items, auxiliary), rankingQuestions(items), {
    router, token, traceId, privacy, orchestratorId, emit, log, deps, purpose: 'ranking',
    timeoutMs: config.timeoutMs ?? CALL_POLICY_DEFAULT_TIMEOUT_MS,
    interpret: result => {
      const value = readPairs(result.answers, items.length);
      return value ? { ok: true, value } : { ok: false, reason: 'unusable answer (a pair has no choice)' };
    },
  });
  const { attempts, latencyMs } = out;
  if (!out.ok) return { ok: false, reason: 'unavailable', code: out.code, message: out.message, attempts, latencyMs };
  const { wins, confidence } = out.value;
  const minConfidence = config.minConfidence ?? RANKING_DECISION_MIN_CONFIDENCE;
  if (confidence < minConfidence) {
    // Too uncertain to arbitrate: a reserve would only be asked the same question, so stop here.
    return { ok: false, reason: 'uncertain', message: `confidence ${confidence} below ${minConfidence}`, confidence, attempts, latencyMs };
  }
  const scores = new Map(items.map((it, k) => [it.id, wins[k]! / (items.length - 1)]));
  const { inputTokens, outputTokens } = out.result;
  return { ok: true, scores, confidence, model: out.model, attempts, latencyMs, inputTokens, outputTokens };
}
