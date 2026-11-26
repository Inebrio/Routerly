/**
 * Routing policy `decision` (ROUT-894), mode 'models': a decision model scores every candidate of the router, one
 * 'score' question each in a single call (a single 'choice' answers one-hot with confidence 1, so it ranks nothing
 * and can never be uncertain: measured on jev-latest, 25/11/2026). Points are score / best score. When it cannot
 * judge it abstains (same point for all: the engine ignores it). It never throws.
 */
import { CALL_POLICY_DEFAULT_TIMEOUT_MS, DECISION_POLICY_MIN_CONFIDENCE, type RouterConfig } from '@routerly/shared';
import { decisionPolicyConfigSchema } from '../../api/ranking-decision.js';
import { readConfig } from '../../config/loader.js';
import { decideWithReserves, type DecisionAttempt } from '../../decision/reserves.js';
import type { DecisionQuestion, DecisionResult } from '../../decision/dispatch.js';
import { attachmentCount, imageCount, requestDigest } from '../request-content.js';
import type { CandidateModel, PolicyFn, PolicyInput, PolicyOutput } from './types.js';

const SCORE_WORDS = ['unsuitable', 'poor fit', 'acceptable', 'good fit', 'best fit'];
const MAX_SCORE = SCORE_WORDS.length - 1;
const GUIDANCE_MAX_CHARS = 400;

function describe({ model, prompt }: CandidateModel): string {
  const caps = (['vision', 'tools', 'thinking'] as const).filter(k => model.capabilities?.[k]) as string[];
  if (model.contextWindow) caps.push(`context ${model.contextWindow} tokens`);
  return [
    `${model.name || model.id}: ${prompt ? `operator guidance "${prompt.slice(0, GUIDANCE_MAX_CHARS)}"` : 'no operator guidance'}`,
    ...(caps.length ? [`capabilities: ${caps.join(', ')}`] : []),
  ].join('; ');
}

/** Score and confidence per candidate, in order; null when one score is missing or not a number. */
function readScores(answers: DecisionResult['answers'], n: number): { score: number; confidence: number }[] | null {
  const out: { score: number; confidence: number }[] = [];
  for (let i = 0; i < n; i++) {
    const a = answers[`s${i}`];
    if (a?.type !== 'score' || !Number.isFinite(a.score)) return null;
    out.push({ score: Math.min(MAX_SCORE, Math.max(0, a.score)), confidence: Number.isFinite(a.confidence) ? a.confidence : 0 });
  }
  return out;
}

type Abstention = { reason: 'uncertain' | 'unavailable' | 'skipped'; message: string; confidence?: number; attempts: DecisionAttempt[]; latencyMs: number };

function abstain(input: PolicyInput, why: Abstention): PolicyOutput {
  input.emit?.({ panel: 'router-response', message: 'decision-policy:result', details: { abstained: true, ...why } });
  return { routing: input.candidates.map(c => ({ model: c.model?.id, point: 0.5 })) };
}

async function judge(input: PolicyInput): Promise<PolicyOutput> {
  const { request, candidates, routerId, token, traceId, privacy, emit, log } = input;
  const skip = (message: string) => abstain(input, { reason: 'skipped', message, attempts: [], latencyMs: 0 });
  if (candidates.length < 2) return skip('fewer than two candidates');
  // Stored data may predate or bypass the write validation (cascade, hand-edited file).
  const parsed = decisionPolicyConfigSchema.safeParse(input.config ?? {});
  if (!parsed.success) return skip(parsed.error.issues.map(i => `${i.path.join('.') || 'config'}: ${i.message}`).join('; '));
  const config = parsed.data;

  const descriptions = candidates.map(describe);
  const state = `${requestDigest(request)}\n\nImages: ${imageCount(request)}, attachments: ${attachmentCount(request)}\n\n` +
    `Candidates:\n${descriptions.map((d, i) => `c${i} = ${d}`).join('\n')}`;
  const questions: Record<string, DecisionQuestion> = Object.fromEntries(descriptions.map((d, i) => [`s${i}`, {
    type: 'score' as const,
    instructions: `How well does candidate c${i} (${d}) fit this request? Follow the operator guidance.`,
    criteria: SCORE_WORDS,
  }]));

  const router: RouterConfig = (await readConfig('routers')).find(r => r.id === routerId)
    ?? { id: routerId ?? '', models: [], name: '', tokens: [], members: [] };
  const out = await decideWithReserves([config.model, ...(config.fallbackModelIds ?? [])], state, questions, {
    router, token, traceId, privacy, emit, log,
    timeoutMs: config.timeoutMs ?? CALL_POLICY_DEFAULT_TIMEOUT_MS,
    interpret: result => {
      const value = readScores(result.answers, candidates.length);
      return value ? { ok: true, value } : { ok: false, reason: 'unusable answer (a candidate has no score)' };
    },
  });
  const { attempts, latencyMs } = out;
  if (!out.ok) return abstain(input, { reason: 'unavailable', message: out.message, attempts, latencyMs });

  const best = Math.max(...out.value.map(v => v.score));
  const points = out.value.map(v => (best > 0 ? +(v.score / best).toFixed(4) : 0));
  // Tied best candidates: being sure of one of them is enough, the other policies pick among them.
  const confidence = Math.max(...out.value.filter(v => v.score === best).map(v => v.confidence));
  const uncertain = (message: string) => abstain(input, { reason: 'uncertain', message, confidence, attempts, latencyMs });
  // Same threshold as weightedPolicyMean: the engine would ignore the policy anyway, so the trace says so.
  if (Math.max(...points) - Math.min(...points) < 0.0001) return uncertain('every candidate got the same score');
  const minConfidence = config.minConfidence ?? DECISION_POLICY_MIN_CONFIDENCE;
  // A reserve would only be asked the same question: stop here.
  if (confidence < minConfidence) return uncertain(`confidence ${confidence} below ${minConfidence}`);

  const { inputTokens, outputTokens } = out.result;
  emit?.({ panel: 'router-response', message: 'decision-policy:result', details: { model: out.model, confidence, minConfidence, attempts, latencyMs, inputTokens, outputTokens } });
  return { routing: candidates.map((c, i) => ({ model: c.model.id, point: points[i]!, ...out.value[i]! })) };
}

export const decisionPolicy: PolicyFn = async (input) => {
  try {
    return await judge(input);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    input.log?.warn({ error: message }, 'decision policy failed');
    return abstain(input, { reason: 'unavailable', message, attempts: [], latencyMs: 0 });
  }
};
