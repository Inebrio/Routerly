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
 * request and, for every candidate, what each policy said, and answers one score question per candidate. The
 * scores become the candidate scores that the profile's selector turns into the order. Used for models (router,
 * passthrough, profiles) and for the candidate routers of an orchestrator: same function, different items.
 * Never throws: with no usable answer the caller ranks with the default algorithm and says so in the trace.
 */

const MAX_CONTENT_CHARS = 3000;
const SCORE_CRITERIA = [
  'poor fit: clearly worse than the other candidates for this request',
  'weak fit',
  'acceptable fit',
  'good fit',
  'best fit: the candidate to prefer for this request',
];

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
  | { ok: false; reason: 'unavailable' | 'uncertain'; message: string; confidence?: number; attempts: RankAttempt[]; latencyMs: number };

/** Question id of a candidate: the model answers by name, so ids are indexed to stay valid whatever the model id contains. */
const qid = (i: number): string => `c${i}`;

export function rankingState(request: ChatCompletionRequest, items: RankItem[]): string {
  const text = stripSystemReminders(lastUserText(request)).slice(0, MAX_CONTENT_CHARS);
  const tools = Array.isArray(request.tools) ? request.tools.length : 0;
  const rows = items.map((it, i) => `${qid(i)} = ${it.label ?? it.id}: ${it.signals.length > 0 ? it.signals.map(s => `${s.name}=${s.value.toFixed(2)}`).join(', ') : 'no policy signal'}`);
  // Without the weights Jev ranks on its own idea of the models and ignores the operator's priorities (measured 24/11/2026).
  const policies = [...(items[0]?.signals ?? [])].sort((a, b) => (b.weight ?? 1) - (a.weight ?? 1));
  const head = policies.length > 0
    ? `Policies configured by the operator, most important first (weight): ${policies.map(p => `${p.name} (${p.weight ?? 1})`).join(', ')}. ` +
      'They are the ranking criteria: a candidate that scores better on the more important policies fits better.\n\n'
    : '';
  return `Request (${request.messages?.length ?? 0} messages, ${tools} tools):\n${text}\n\n${head}Candidates with the result of each policy (0 = worst, 1 = best):\n${rows.join('\n')}`;
}

export function rankingQuestions(items: RankItem[]): Record<string, { type: 'score'; instructions: string; criteria: string[] }> {
  return Object.fromEntries(items.map((it, i) => [qid(i), {
    type: 'score' as const,
    instructions: `How well does candidate ${qid(i)} (${it.label ?? it.id}) fit this request, given what the policies said about every candidate?`,
    criteria: SCORE_CRITERIA,
  }]));
}

export async function rankWithDecisionModel(items: RankItem[], config: RankingDecisionConfig, env: DecisionRankEnv): Promise<DecisionRankOutcome> {
  const t0 = Date.now();
  const decide = env.deps?.decide ?? decideSafe;
  const track = env.deps?.track ?? trackUsage;
  const attempts: RankAttempt[] = [];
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
    const scores = new Map<string, number>();
    let confidenceSum = 0;
    let valid = true;
    for (let k = 0; k < items.length; k++) {
      const a = outcome.result.answers[qid(k)];
      if (a?.type !== 'score' || !Number.isFinite(a.score)) { valid = false; break; }
      // Jev scores on the criteria index, 0..length-1 (its probabilities are keyed '0'..'4'), as an expected value.
      scores.set(items[k]!.id, Math.min(1, Math.max(0, a.score / (SCORE_CRITERIA.length - 1))));
      confidenceSum += Number.isFinite(a.confidence) ? a.confidence : 0;
    }
    if (!valid) {
      lastMessage = 'unusable answer (a candidate has no score)';
      attempts.push({ model: model.id, status: 'failed', reason: lastMessage, latencyMs: Date.now() - a0 });
      continue;
    }
    const confidence = +(confidenceSum / items.length).toFixed(4);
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
