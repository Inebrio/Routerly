import {
  CALL_POLICY_DEFAULT_TIMEOUT_MS,
  RANKING_DECISION_MIN_CONFIDENCE,
  isDecisionModel,
  type ChatCompletionRequest,
  type ModelConfig,
  type RankingDecisionConfig,
  type RouterConfig,
  type RouterToken,
  type TraceEntry,
} from '@routerly/shared';
import { decideSafe, decisionTraceEntry, type SafeDecision } from '../../decision/dispatch.js';
import { listEffectiveModels } from '../../provider/list-effective.js';
import { trackUsage } from '../../usage/tracker.js';
import { evaluatePrivacy, isActive, mergeRequirements, resolvePrivacyRequirements } from '../privacy.js';
import type { PrivacyRequirements } from '@routerly/shared';
import { lastUserText, stripSystemReminders } from '../request-content.js';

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

const MAX_CONTENT_CHARS = 3000;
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
  router: RouterConfig;
  token?: RouterToken;
  traceId?: string;
  privacy?: PrivacyRequirements;
  orchestratorId?: string;
  emit?: (entry: TraceEntry) => void;
  log?: { warn: (obj: object, msg?: string) => void };
  /** Test seams. */
  deps?: { decide?: typeof decideSafe; models?: () => Promise<ModelConfig[]>; track?: typeof trackUsage };
}

export interface RankAttempt { model: string; status: 'ok' | 'failed' | 'timeout' | 'skipped'; reason?: string; latencyMs: number }

export type DecisionRankOutcome =
  | { ok: true; scores: Map<string, number>; confidence: number; model: string; attempts: RankAttempt[]; latencyMs: number; inputTokens: number; outputTokens: number}
  | { ok: false; reason: 'unavailable' | 'uncertain' | 'skipped'; message: string; confidence?: number; attempts: RankAttempt[]; latencyMs: number };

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

export function rankingState(request: ChatCompletionRequest, items: RankItem[]): string {
  const text = stripSystemReminders(lastUserText(request)).slice(0, MAX_CONTENT_CHARS);
  const tools = Array.isArray(request.tools) ? request.tools.length : 0;
  const rows = items.map((it, i) => `${qid(i)} = ${describe(it)}`);
  // The weights tell the model which results matter most, as they do for the default algorithm.
  // Union over all candidates (by name): one without data for a policy must not hide it from the header.
  const policies = [...new Map(items.flatMap(it => it.signals).map(s => [s.name, s])).values()].sort((a, b) => (b.weight ?? 1) - (a.weight ?? 1));
  const head = policies.length > 0
    ? `Policies configured by the operator, most important first (weight): ${policies.map(p => `${p.name} (${p.weight ?? 1})`).join(', ')}. ` +
      'They are the ranking criteria: a candidate that scores better on the more important policies fits better.\n\n'
    : '';
  return `Request (${request.messages?.length ?? 0} messages, ${tools} tools):\n${text}\n\n${head}Candidates with the result of each policy (0 = worst, 1 = best):\n${rows.join('\n')}`;
}

/** One choice per pair; each option carries the candidate's policy results, which is what keeps the answer on them. */
export function rankingQuestions(items: RankItem[]): Record<string, { type: 'choice'; instructions: string; criteria: Record<string, string> }> {
  return Object.fromEntries(pairs(items.length).map(([i, j]) => [`p${i}_${j}`, {
    type: 'choice' as const,
    instructions: 'Which of these two candidates should serve this request?',
    criteria: { [qid(i)]: describe(items[i]!), [qid(j)]: describe(items[j]!) },
  }]));
}

export async function rankWithDecisionModel(items: RankItem[], config: RankingDecisionConfig, env: DecisionRankEnv): Promise<DecisionRankOutcome> {
  const t0 = Date.now();
  const decide = env.deps?.decide ?? decideSafe;
  const track = env.deps?.track ?? trackUsage;
  const attempts: RankAttempt[] = [];
  if (items.length < 2) return { ok: false, reason: 'skipped', message: 'fewer than two candidates: nothing to arbitrate', attempts, latencyMs: 0 };
  if (items.length > RANKING_DECISION_MAX_CANDIDATES) {
    return { ok: false, reason: 'skipped', message: `${items.length} candidates, the decision model ranks at most ${RANKING_DECISION_MAX_CANDIDATES}`, attempts, latencyMs: 0 };
  }
  // Without a policy that tells the candidates apart the model would rank on its idea of the names: not a decision.
  if (items.every(it => it.signals.length === 0)) {
    return { ok: false, reason: 'skipped', message: 'no policy tells the candidates apart: nothing to arbitrate', attempts, latencyMs: 0 };
  }
  const state = rankingState(env.request, items);
  const questions = rankingQuestions(items);
  const ids = [config.model, ...(config.fallbackModelIds ?? [])];
  const totalMs = config.timeoutMs ?? CALL_POLICY_DEFAULT_TIMEOUT_MS;
  let all: ModelConfig[];
  let requirements: PrivacyRequirements;
  try {
    all = await (env.deps?.models ?? listEffectiveModels)();
    requirements = mergeRequirements(await resolvePrivacyRequirements(env.router), env.privacy);
  } catch (err) {
    return { ok: false, reason: 'unavailable', message: err instanceof Error ? err.message : String(err), attempts, latencyMs: Date.now() - t0 };
  }
  let lastMessage = 'no decision model configured';

  for (let i = 0; i < ids.length; i++) {
    const remaining = totalMs - (Date.now() - t0);
    if (remaining <= 0) break;
    const a0 = Date.now();
    const model = all.find(m => m.id === ids[i]);
    if (!model || !isDecisionModel(model)) {
      lastMessage = model ? `model ${ids[i]} is not a decision model` : `model ${ids[i]} not found`;
      attempts.push({ model: ids[i]!, status: 'skipped', reason: lastMessage, latencyMs: 0 });
      continue;
    }
    if (isActive(requirements)) {
      const { eligible, reasons } = evaluatePrivacy(model.effectivePrivacy, requirements);
      if (!eligible) {
        lastMessage = `privacy_ineligible: ${model.id} (${reasons.join(', ')})`;
        attempts.push({ model: model.id, status: 'skipped', reason: lastMessage, latencyMs: 0 });
        continue;
      }
    }
    // Each attempt gets an equal share of what is left, so the client never waits longer than the whole budget.
    const attemptMs = Math.min(remaining, Math.max(500, Math.floor(remaining / (ids.length - i))));
    const outcome: SafeDecision = await decide(model, state, questions, { timeoutMs: attemptMs });
    env.emit?.(decisionTraceEntry(model, outcome));
    await track({
      routerId: env.router.id,
      model,
      inputTokens: outcome.ok ? outcome.result.inputTokens : 0,
      outputTokens: outcome.ok ? outcome.result.outputTokens : 0,
      latencyMs: outcome.ok ? outcome.result.latencyMs : outcome.latencyMs,
      outcome: outcome.ok ? 'success' : 'error',
      ...(outcome.ok ? {} : { errorMessage: outcome.error }),
      callType: 'routing',
      ...(env.traceId !== undefined ? { traceId: env.traceId } : {}),
      ...(env.token?.id ? { tokenId: env.token.id } : {}),
      ...(env.orchestratorId ? { orchestratorId: env.orchestratorId } : {}),
    }).catch(() => {});
    if (!outcome.ok) {
      lastMessage = outcome.error;
      attempts.push({ model: model.id, status: outcome.timedOut ? 'timeout' : 'failed', ...(outcome.timedOut ? {} : { reason: outcome.error }), latencyMs: Date.now() - a0 });
      env.log?.warn({ model: model.id, error: outcome.error }, 'ranking: decision model attempt failed');
      continue;
    }
    const wins = new Array<number>(items.length).fill(0);
    const asked = pairs(items.length);
    let confidenceSum = 0;
    let valid = true;
    for (const [i, j] of asked) {
      const a = outcome.result.answers[`p${i}_${j}`];
      if (a?.type !== 'choice' || (a.choice !== qid(i) && a.choice !== qid(j))) { valid = false; break; }
      // Probability that i beats j; without a usable distribution the choice itself counts.
      const pi = a.probabilities?.[qid(i)], pj = a.probabilities?.[qid(j)];
      const p = Number.isFinite(pi) && Number.isFinite(pj) && pi! + pj! > 0 ? pi! / (pi! + pj!) : a.choice === qid(i) ? 1 : 0;
      wins[i]! += p;
      wins[j]! += 1 - p;
      confidenceSum += Number.isFinite(a.confidence) ? a.confidence : 0;
    }
    if (!valid) {
      lastMessage = 'unusable answer (a pair has no choice)';
      attempts.push({ model: model.id, status: 'failed', reason: lastMessage, latencyMs: Date.now() - a0 });
      continue;
    }
    const scores = new Map(items.map((it, k) => [it.id, wins[k]! / (items.length - 1)]));
    const confidence = +(confidenceSum / asked.length).toFixed(4);
    attempts.push({ model: model.id, status: 'ok', latencyMs: Date.now() - a0 });
    const minConfidence = config.minConfidence ?? RANKING_DECISION_MIN_CONFIDENCE;
    if (confidence < minConfidence) {
      // Too uncertain to arbitrate: a reserve would only be asked the same question, so stop here.
      return { ok: false, reason: 'uncertain', message: `confidence ${confidence} below ${minConfidence}`, confidence, attempts, latencyMs: Date.now() - t0 };
    }
    const { inputTokens, outputTokens } = outcome.result;
    return {
      ok: true, scores, confidence, model: model.id, attempts, latencyMs: Date.now() - t0, inputTokens, outputTokens,
    };
  }
  return { ok: false, reason: 'unavailable', message: lastMessage, attempts, latencyMs: Date.now() - t0 };
}
