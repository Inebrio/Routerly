/**
 * Routing policy `decision` (ROUT-894), two modes.
 * - 'models' (ROUT-894): a decision model scores every candidate of the router, one 'score' question each in a single
 *   call (a single 'choice' answers one-hot with confidence 1, so it ranks nothing and can never be uncertain: measured
 *   on jev-latest, 25/11/2026). Points are score / best score.
 * - 'intents' (ROUT-895): one 'choice' question asks which intent the request belongs to, or none. A confident intent
 *   excludes the candidates outside its models; the choice among the rest stays with the other policies.
 * Both abstain when they cannot judge and never throw: an abstention scores nobody (empty routing, every candidate
 * `unscored` with the reason code), so the trace shows no point and the engine counts the policy as abstained (ROUT-995).
 */
import { activeWindow, windowLabel, CALL_POLICY_DEFAULT_TIMEOUT_MS, DECISION_POLICY_MIN_CONFIDENCE, hasPrice, type DecisionPolicyConfig, type ModelConfig, type ProviderConnection, type RouterConfig } from '@routerly/shared';
import { isUsableTier } from '../../../lib/cost.js';
import { decisionPolicyConfigSchema } from '../../api/ranking-decision.js';
import { readConfig } from '../../config/loader.js';
import { decideWithReserves, type DecisionAttempt } from '../../decision/reserves.js';
import type { DecisionQuestion, DecisionResult } from '../../decision/dispatch.js';
import { resolveQuotaPrice } from '../quota-price.js';
import { attachmentCount, imageCount, requestDigest } from '../request-content.js';
import type { CandidateModel, PolicyFn, PolicyInput, PolicyOutput } from './types.js';

const SCORE_WORDS = ['unsuitable', 'poor fit', 'acceptable', 'good fit', 'best fit'];
const MAX_SCORE = SCORE_WORDS.length - 1;
const GUIDANCE_MAX_CHARS = 400;
const INTENT_CRITERIA_MAX_CHARS = 600;
/** Key of the 'none of the intents' option in the intent question. Intents are asked as i0, i1, ... */
const NONE = 'none';

/**
 * The price as the config states it: absent is "not tracked", never 0; 0 is "free". Tiers only when `ratesFor` would use them.
 * A quota model (ROUT-1049) states the equivalent price `cheapest` compares (`resolveQuotaPrice`): the 0 of a
 * subscription entry means "included in the plan", and a deciding model told "free" would always prefer it.
 */
function describePrice(model: ModelConfig, connection: ProviderConnection | undefined, at: Date): string {
  const quota = resolveQuotaPrice(model, connection, at);
  if (quota !== null) {
    const price = quota.priceUnknown ? 'price unknown' : `equivalent price ${quota.pricePerMillion} USD per 1M tokens (input/output average)`;
    return `included in a subscription quota that every call consumes, ${price}`;
  }
  if (!hasPrice(model)) return 'price not tracked';
  // The time-of-day window active at the request start replaces the base price and tiers (ROUT-1323).
  const active = activeWindow(model.cost, at)?.window;
  const { inputPerMillion, outputPerMillion, pricingTiers } = active ?? model.cost;
  const base = inputPerMillion === 0 && outputPerMillion === 0 ? 'free' : `input ${inputPerMillion} / output ${outputPerMillion} USD per 1M tokens`;
  const tiers = (pricingTiers ?? []).filter(isUsableTier).sort((a, b) => a.above - b.above)
    .map(t => `above ${t.above} tokens: ${t.inputPerMillion} / ${t.outputPerMillion}`);
  const priced = tiers.length ? `${base}, ${tiers.join(', ')}` : base;
  return active ? `${priced} (time-of-day window ${windowLabel(active)})` : priced;
}

const connectionIdOf = (model: ModelConfig): string | undefined => (model as ModelConfig & { connectionId?: string }).connectionId;

/** What the deciding model knows of a candidate: facts already in the config plus the operator guidance. No credential or endpoint. */
function describe({ model, prompt }: CandidateModel, connections: ProviderConnection[], at: Date): string {
  const caps = (['vision', 'tools', 'thinking'] as const).filter(k => model.capabilities?.[k]) as string[];
  if (model.contextWindow) caps.push(`context ${model.contextWindow} tokens`);
  return [
    `${model.name || model.id}: ${prompt ? `operator guidance "${prompt.slice(0, GUIDANCE_MAX_CHARS)}"` : 'no operator guidance'}`,
    `provider ${model.provider}`,
    `price ${describePrice(model, connections.find(c => c.id === connectionIdOf(model)), at)}`,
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

type AbstentionReason = 'uncertain' | 'unavailable' | 'skipped' | 'no_intent' | 'no_candidate';
type Abstention = {
  reason: AbstentionReason;
  message: string;
  attempts?: DecisionAttempt[];
  latencyMs?: number;
  /** What the model answered, when it did: the trace shows the same evaluation fields for every abstention after an answer. */
  evaluation?: Record<string, unknown>;
};

function abstain(input: PolicyInput, why: Abstention): PolicyOutput {
  const { evaluation, ...rest } = why;
  input.emit?.({ panel: 'router-response', message: 'decision-policy:result', details: { abstained: true, ...rest, ...evaluation } });
  // No point: 0.5 would read as a vote in the trace. The reason code is what the trace shows for every candidate.
  return { routing: [], unscored: input.candidates.flatMap(c => (c.model?.id ? [{ model: c.model.id, reason: why.reason }] : [])) };
}

/** The request as a deciding model reads it: the same state for both modes. */
function requestState(request: PolicyInput['request'], auxiliary: PolicyInput['auxiliary']): string {
  return `${requestDigest(request, auxiliary)}\n\nImages: ${imageCount(request)}, attachments: ${attachmentCount(request)}`;
}

async function judgeModels(input: PolicyInput, config: DecisionPolicyConfig): Promise<PolicyOutput> {
  const { request, candidates, routerId, token, traceId, privacy, emit, log } = input;
  const connections = candidates.some(c => connectionIdOf(c.model)) ? await readConfig('connections') : [];
  const descriptions = candidates.map(c => describe(c, connections, input.at ?? new Date()));
  const state = `${requestState(request, input.auxiliary)}\n\nCandidates:\n${descriptions.map((d, i) => `c${i} = ${d}`).join('\n')}`;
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
  const minConfidence = config.minConfidence ?? DECISION_POLICY_MIN_CONFIDENCE;
  const evaluation = { model: out.model, confidence, minConfidence, inputTokens: out.result.inputTokens, outputTokens: out.result.outputTokens };
  const uncertain = (message: string) => abstain(input, { reason: 'uncertain', message, attempts, latencyMs, evaluation });
  // Same threshold as weightedPolicyMean: the engine would ignore the policy anyway, so the trace says so.
  if (Math.max(...points) - Math.min(...points) < 0.0001) return uncertain('every candidate got the same score');
  // A reserve would only be asked the same question: stop here.
  if (confidence < minConfidence) return uncertain(`confidence ${confidence} below ${minConfidence}`);

  emit?.({ panel: 'router-response', message: 'decision-policy:result', details: { mode: 'models', ...evaluation, attempts, latencyMs } });
  return { routing: candidates.map((c, i) => ({ model: c.model.id, point: points[i]!, ...out.value[i]! })) };
}

async function judgeIntents(input: PolicyInput, config: DecisionPolicyConfig): Promise<PolicyOutput> {
  const { request, candidates, routerId, token, traceId, privacy, emit, log } = input;
  const intents = Object.entries(config.intents ?? {});
  const skip = (message: string) => abstain(input, { reason: 'skipped', message, attempts: [], latencyMs: 0 });
  if (intents.length === 0) return skip('no intent configured');

  const keyOf = (i: number) => `i${i}`;
  const criteria: Record<string, string | null> = {
    ...Object.fromEntries(intents.map(([name, def], i) => [keyOf(i), `${name}: ${def.examples.join('; ')}`.slice(0, INTENT_CRITERIA_MAX_CHARS)])),
    [NONE]: null,
  };
  const questions: Record<string, DecisionQuestion> = {
    intent: { type: 'choice', instructions: 'Which intent does this request belong to? Choose none when it fits no intent or is ambiguous.', criteria },
  };
  const router: RouterConfig = (await readConfig('routers')).find(r => r.id === routerId)
    ?? { id: routerId ?? '', models: [], name: '', tokens: [], members: [] };
  const minConfidence = config.minConfidence ?? DECISION_POLICY_MIN_CONFIDENCE;
  const out = await decideWithReserves([config.model, ...(config.fallbackModelIds ?? [])], requestState(request, input.auxiliary), questions, {
    router, token, traceId, privacy, emit, log,
    timeoutMs: config.timeoutMs ?? CALL_POLICY_DEFAULT_TIMEOUT_MS,
    interpret: result => {
      const a = result.answers['intent'];
      if (a?.type !== 'choice') return { ok: false, reason: 'unusable answer (no intent choice)' };
      if (a.choice !== NONE && !intents.some((_, i) => keyOf(i) === a.choice)) return { ok: false, reason: 'unusable answer (choice is not an intent)' };
      return { ok: true, value: a };
    },
  });
  const { attempts, latencyMs } = out;
  if (!out.ok) return abstain(input, { reason: 'unavailable', message: out.message, attempts, latencyMs });

  const answer = out.value;
  const confidence = Number.isFinite(answer.confidence) ? answer.confidence : 0;
  const probability = (key: string) => Number(answer.probabilities?.[key] ?? 0);
  const evaluation = {
    model: out.model,
    intents: intents.map(([intent], i) => ({ intent, probability: probability(keyOf(i)) })),
    noneProbability: probability(NONE),
    confidence,
    minConfidence,
    inputTokens: out.result.inputTokens,
    outputTokens: out.result.outputTokens,
  };
  const abstainWith = (reason: AbstentionReason, message: string) => abstain(input, { reason, message, attempts, latencyMs, evaluation });

  if (confidence < minConfidence) return abstainWith('uncertain', `confidence ${confidence} below ${minConfidence}`);
  if (answer.choice === NONE) return abstainWith('no_intent', 'the request fits no intent');

  const index = intents.findIndex((_, i) => keyOf(i) === answer.choice);
  const [intent, def] = intents[index]!;
  const inIntent = (id: string) => def.candidate_models.includes(id);
  // Never exclude everything: an intent with no active candidate has nothing to keep.
  if (!candidates.some(c => inIntent(c.model.id))) return abstainWith('no_candidate', `no candidate of intent "${intent}" is active on this router`);

  const kept = candidates.filter(c => inIntent(c.model.id)).map(c => c.model.id);
  const excludes = candidates.map(c => c.model.id).filter(id => !inIntent(id));
  emit?.({ panel: 'router-response', message: 'decision-policy:result', details: { mode: 'intents', intent, ...evaluation, kept, attempts, latencyMs } });
  return {
    routing: candidates.map(c => ({ model: c.model.id, point: inIntent(c.model.id) ? 1 : 0, intent, confidence })),
    ...(excludes.length > 0 ? { excludes, yieldingExcludes: true } : {}),
  };
}

async function judge(input: PolicyInput): Promise<PolicyOutput> {
  const skip = (message: string) => abstain(input, { reason: 'skipped', message, attempts: [], latencyMs: 0 });
  if (input.candidates.length < 2) return skip('fewer than two candidates');
  // Stored data may predate or bypass the write validation (cascade, hand-edited file).
  const parsed = decisionPolicyConfigSchema.safeParse(input.config ?? {});
  if (!parsed.success) return skip(parsed.error.issues.map(i => `${i.path.join('.') || 'config'}: ${i.message}`).join('; '));
  return parsed.data.mode === 'intents' ? judgeIntents(input, parsed.data) : judgeModels(input, parsed.data);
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
