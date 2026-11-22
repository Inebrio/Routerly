import {
  CALL_POLICY_DEFAULT_TIMEOUT_MS,
  CALL_TIERS,
  callPolicyWeights,
  effectiveCallPolicies,
  isDecisionModel,
  type CallConfig,
  type CallPolicyType,
  type CallTier,
  type ChatCompletionRequest,
  type ModelConfig,
  type PrivacyRequirements,
  type RouterConfig,
  type RouterToken,
  type TraceEntry,
} from '@routerly/shared';
import { calculateCost } from '../../lib/cost.js';
import { decideSafe, decisionTraceEntry } from '../decision/dispatch.js';
import { listEffectiveModels } from '../provider/list-effective.js';
import { isReasoningModel, REASONING_HEADROOM_TOKENS } from '../provider/judge-sampling.js';
import { llmChat, type LLMCallContext } from '../reverse-proxy/execute.js';
import { decideCallTier, type CallDecision } from './call-config.js';
import { evaluatePrivacy, isActive, mergeRequirements, resolvePrivacyRequirements } from './privacy.js';
import { weightedPolicyMean } from './ranking/index.js';
import { lastUserText, stripSystemReminders } from './request-content.js';

/**
 * Call-configuration policies (ROUT-841). Same model as the routing policies: an ordered list, positional
 * weight (first = N, last = 1), each policy gives points per candidate (here: per tier), the points are
 * combined by the routing's weighted mean with abstention (`weightedPolicyMean`). All enabled policies run in
 * parallel, each with its own deadline; a policy that fails, times out or answers nonsense is left out.
 * Nothing here ever throws: with no usable answer the mechanical `tokens` tier is used.
 */

export interface CallPolicyOutcome {
  type: CallPolicyType;
  weight: number;
  status: 'ok' | 'failed' | 'timeout';
  /** The tier this policy recommends (absent on failure). */
  tier?: CallTier;
  /** Points per tier, 0..1 (absent on failure). */
  points?: Record<CallTier, number>;
  latencyMs: number;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  error?: string;
}

export interface CallPolicyEnv {
  router: RouterConfig;
  log?: { warn: (obj: object, msg?: string) => void; info: (obj: object, msg?: string) => void; error: (obj: object, msg?: string) => void } | undefined;
  emit?: ((entry: TraceEntry) => void) | undefined;
  token?: RouterToken | undefined;
  traceId?: string | undefined;
  privacy?: PrivacyRequirements | undefined;
  /** Injection points for tests. */
  deps?: Partial<CallPolicyDeps>;
}
export interface CallPolicyDeps {
  models: () => Promise<ModelConfig[]>;
  chat: typeof llmChat;
  decide: typeof decideSafe;
  requirements: (router: RouterConfig) => Promise<PrivacyRequirements>;
}

const MAX_CONTENT_CHARS = 3000;

/** 1 for the recommended tier, 0.4 for the next one, 0 for the farthest: a near miss still counts. */
export function pointsForTier(tier: CallTier): Record<CallTier, number> {
  const i = CALL_TIERS.indexOf(tier);
  return Object.fromEntries(CALL_TIERS.map((t, j) => [t, Math.max(0, 1 - 0.6 * Math.abs(i - j))])) as Record<CallTier, number>;
}

/** A decision model's probabilities as points; a missing or invalid distribution falls back to its choice. */
function pointsFromProbabilities(choice: CallTier, probabilities: Record<string, number>): Record<CallTier, number> {
  const p = CALL_TIERS.map(t => probabilities[t]);
  if (p.every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0) && p.some(v => v! > 0)) {
    const max = Math.max(...(p as number[]));
    return Object.fromEntries(CALL_TIERS.map((t, i) => [t, (p[i] as number) / max])) as Record<CallTier, number>;
  }
  return pointsForTier(choice);
}

function parseTier(text: unknown): CallTier | undefined {
  if (typeof text !== 'string') return undefined;
  const json = /"tier"\s*:\s*"(low|medium|high)"/i.exec(text);
  if (json) return json[1]!.toLowerCase() as CallTier;
  const bare = /^\W*(low|medium|high)\W*$/i.exec(text.trim());
  return bare ? (bare[1]!.toLowerCase() as CallTier) : undefined;
}

const TIER_HELP =
  'low: simple, factual or mechanical request, a short direct answer is enough. ' +
  'medium: needs some reasoning, a few steps, or moderate detail. ' +
  'high: hard problem, multi-step reasoning, deep analysis or long structured output.';

function requestDigest(request: ChatCompletionRequest): string {
  const text = stripSystemReminders(lastUserText(request)).slice(0, MAX_CONTENT_CHARS);
  const tools = Array.isArray(request.tools) ? request.tools.length : 0;
  return `Request (${request.messages?.length ?? 0} messages, ${tools} tools):\n${text}`;
}

function timeoutAfter(ms: number): { promise: Promise<never>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`no answer within ${ms} ms`), { name: 'TimeoutError' })), ms);
  });
  promise.catch(() => undefined); // a late loser must not become an unhandled rejection
  return { promise, cancel: () => clearTimeout(timer) };
}

type PolicyRun = (signal: { timeoutMs: number }) => Promise<Omit<CallPolicyOutcome, 'type' | 'weight' | 'latencyMs' | 'status'>>;

function llmRunner(request: ChatCompletionRequest, env: CallPolicyEnv, deps: CallPolicyDeps, modelId: string | undefined): PolicyRun {
  return async () => {
    const model = (await deps.models()).find(m => m.id === modelId);
    if (!model) throw new Error(`model ${modelId ?? '(none)'} not found`);
    if (isDecisionModel(model)) throw new Error(`model ${model.id} is a decision model, use the decision policy`);
    const cctx: LLMCallContext = {
      routerId: env.router.id,
      router: env.router,
      callType: 'routing',
      ...(env.token !== undefined ? { token: env.token } : {}),
      ...(env.traceId !== undefined ? { traceId: env.traceId } : {}),
      ...(env.emit !== undefined ? { emit: env.emit } : {}),
      ...(env.log !== undefined ? { log: env.log } : {}),
      ...(env.privacy !== undefined ? { privacyExtra: env.privacy } : {}),
    };
    const reasoning = isReasoningModel(model);
    const response = await deps.chat(
      {
        model: model.id,
        messages: [
          {
            role: 'system',
            content:
              'You classify how much reasoning effort a request needs. NEVER answer the request. ' +
              `${TIER_HELP} Reply with JSON only: {"tier":"low"|"medium"|"high"}.`,
          },
          { role: 'user', content: requestDigest(request) },
        ],
        max_tokens: 40 + (reasoning ? REASONING_HEADROOM_TOKENS : 0),
        ...(reasoning ? {} : { temperature: 0 }),
      },
      model,
      cctx,
    );
    const tier = parseTier(response.choices?.[0]?.message?.content);
    if (!tier) throw new Error('unusable answer (no tier)');
    const inputTokens = response.usage?.prompt_tokens ?? 0;
    const outputTokens = response.usage?.completion_tokens ?? 0;
    return {
      tier,
      points: pointsForTier(tier),
      model: model.id,
      inputTokens,
      outputTokens,
      ...(response.usage ? { costUsd: calculateCost(inputTokens, outputTokens, model) } : {}),
    };
  };
}

function decisionRunner(request: ChatCompletionRequest, env: CallPolicyEnv, deps: CallPolicyDeps, modelId: string | undefined): PolicyRun {
  return async ({ timeoutMs }) => {
    const model = (await deps.models()).find(m => m.id === modelId);
    if (!model) throw new Error(`model ${modelId ?? '(none)'} not found`);
    if (!isDecisionModel(model)) throw new Error(`model ${model.id} is not a decision model`);
    const requirements = mergeRequirements(await deps.requirements(env.router), env.privacy);
    if (isActive(requirements)) {
      const { eligible, reasons } = evaluatePrivacy(model.effectivePrivacy, requirements);
      if (!eligible) throw new Error(`privacy_ineligible: ${model.id} (${reasons.join(', ')})`);
    }
    const outcome = await deps.decide(
      model,
      requestDigest(request),
      { complexity: { type: 'choice', instructions: 'How much reasoning effort does answering this request need?', criteria: { low: 'simple, factual or mechanical request', medium: 'some reasoning or several steps', high: 'hard problem, deep multi-step reasoning or long structured output' } } },
      { timeoutMs },
    );
    env.emit?.(decisionTraceEntry(model, outcome));
    if (!outcome.ok) throw Object.assign(new Error(outcome.error), outcome.timedOut ? { name: 'TimeoutError' } : {});
    const answer = outcome.result.answers['complexity'];
    if (answer?.type !== 'choice' || !(CALL_TIERS as readonly string[]).includes(answer.choice)) throw new Error('unusable answer (no tier)');
    const tier = answer.choice as CallTier;
    return {
      tier,
      points: pointsFromProbabilities(tier, answer.probabilities),
      model: model.id,
      inputTokens: outcome.result.inputTokens,
      outputTokens: outcome.result.outputTokens,
    };
  };
}

/**
 * Decides the tier of a request with the config's policies. Never throws and never waits longer than the
 * slowest policy deadline. `decision.fallback` is true when no policy gave a usable answer and the
 * mechanical tier was used as is.
 */
export async function decideCallConfig(
  request: ChatCompletionRequest,
  config: CallConfig,
  source: 'router' | 'profile',
  env: CallPolicyEnv,
): Promise<CallDecision> {
  const base = decideCallTier(request, config, source);
  const weighted = callPolicyWeights(effectiveCallPolicies(config));
  const deps: CallPolicyDeps = {
    models: listEffectiveModels,
    chat: llmChat,
    decide: decideSafe,
    requirements: resolvePrivacyRequirements,
    ...env.deps,
  };

  const outcomes: CallPolicyOutcome[] = await Promise.all(
    weighted.map(async ({ policy, weight }): Promise<CallPolicyOutcome> => {
      const t0 = Date.now();
      if (policy.type === 'tokens') {
        return { type: 'tokens', weight, status: 'ok', tier: base.tier, points: pointsForTier(base.tier), latencyMs: 0 };
      }
      const timeoutMs = policy.config?.timeoutMs ?? CALL_POLICY_DEFAULT_TIMEOUT_MS;
      const run = (policy.type === 'llm' ? llmRunner : decisionRunner)(request, env, deps, policy.config?.model);
      const limit = timeoutAfter(timeoutMs);
      try {
        const out = await Promise.race([run({ timeoutMs }), limit.promise]);
        return { type: policy.type, weight, status: 'ok', latencyMs: Date.now() - t0, ...out };
      } catch (err) {
        const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        const error = err instanceof Error ? err.message : String(err);
        env.log?.warn({ policy: policy.type, error, timedOut }, 'call-config: policy failed, left out of the decision');
        return {
          type: policy.type,
          weight,
          status: timedOut ? 'timeout' : 'failed',
          latencyMs: Date.now() - t0,
          ...(policy.config?.model ? { model: policy.config.model } : {}),
          error,
        };
      } finally {
        limit.cancel();
      }
    }),
  );

  const usable = outcomes.filter(o => o.status === 'ok' && o.points);
  let tier = base.tier;
  let scores: Record<string, number> | undefined;
  let abstained: string[] = [];
  const fallback = usable.length === 0;
  if (!fallback) {
    const mean = weightedPolicyMean(
      [...CALL_TIERS],
      usable.map(o => ({ type: o.type, weight: o.weight, routing: CALL_TIERS.map(t => ({ model: t, point: o.points![t] })) })),
    );
    abstained = mean.abstained;
    scores = Object.fromEntries(CALL_TIERS.map(t => [t, +(mean.scores.get(t) ?? 0.5).toFixed(4)]));
    const top = Math.max(...CALL_TIERS.map(t => mean.scores.get(t) ?? 0));
    const tied = CALL_TIERS.filter(t => Math.abs((mean.scores.get(t) ?? 0) - top) < 0.0001);
    // Deterministic tie-break (a tier must not depend on a coin toss): the most relevant policy's preference, then the mechanical tier.
    const lead = usable[0]!.points!;
    tier = [...tied].sort((a, b) => lead[b] - lead[a] || Number(b === base.tier) - Number(a === base.tier))[0]!;
  }
  return {
    ...base,
    tier,
    desired: config.tiers[tier] ?? {},
    policies: outcomes,
    ...(scores ? { scores } : {}),
    ...(abstained.length > 0 ? { abstained } : {}),
    ...(fallback ? { fallback: true } : {}),
  };
}
