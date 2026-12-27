import {
  CALL_POLICY_DEFAULT_TIMEOUT_MS,
  CALL_TIERS,
  CALL_SETTINGS,
  CALL_LEVEL_RANK,
  callPolicyWeights,
  callValueRanges,
  combineCallValues,
  normalizeProposedValue,
  effectiveCallPolicies,
  isDecisionModel,
  type AuxiliaryKind,
  type CallConfig,
  type CallPolicyMode,
  type CallPolicyType,
  type CallSettingId,
  type CallSettings,
  type CallTier,
  type CallValueAdjust,
  type CallValueRanges,
  type ChatCompletionRequest,
  type ModelConfig,
  type PrivacyRequirements,
  type RouterConfig,
  type RouterToken,
  type TraceEntry,
} from '@routerly/shared';
import { calculateCost } from '../../lib/cost.js';
import { decideSafe, decisionTraceEntry, recordDecisionOutcome } from '../decision/dispatch.js';
import { checkDecisionLimits, trackDecisionCall } from '../decision/reserves.js';
import { listEffectiveModels } from '../provider/list-effective.js';
import { deterministicSampling, isTruncated, outputBudget } from '../provider/internal-call.js';
import { llmChat, type LLMCallContext } from '../reverse-proxy/execute.js';
import { decideCallTier, type CallDecision } from './call-config.js';
import { evaluatePrivacy, isActive, mergeRequirements, resolvePrivacyRequirements } from './privacy.js';
import { weightedPolicyMean } from './ranking/index.js';
import { trackUsage } from '../usage/tracker.js';
import { requestDigest } from './request-content.js';
import { getResilienceStore } from '../resilience/index.js';
import { routingChain, timedBlock } from '../resilience/routing.js';
import { emitResilienceBlocked } from '../resilience/trace.js';

/**
 * Call-configuration policies (ROUT-841). Same model as the routing policies: an ordered list, positional
 * weight (first = N, last = 1), each policy gives points per candidate (here: per tier), the points are
 * combined by the routing's weighted mean with abstention (`weightedPolicyMean`). All enabled policies run in
 * parallel, each with its own deadline; a policy that fails, times out or answers nonsense is left out.
 * Nothing here ever throws: with no usable answer the mechanical `tokens` tier is used.
 */

export interface CallPolicyAttempt {
  model: string;
  status: 'ok' | 'failed' | 'timeout' | 'skipped';
  /** `cooldown`: the model was not called, its connection or instance is cooling down or locked out (ROUT-1086). */
  code?: 'cooldown';
  reason?: string;
  latencyMs: number;
}

export interface CallPolicyOutcome {
  type: CallPolicyType;
  weight: number;
  /** `skipped`: a model policy that did not run because the request is accessory. */
  status: 'ok' | 'failed' | 'timeout' | 'skipped';
  /** `values` when the policy ran in values mode; absent = `tier`. */
  mode?: 'values';
  /** Values mode: the values the model proposed, after validation (clamped into the range, rejected ones dropped). */
  proposed?: CallSettings;
  /** Values mode: what was done to each proposed value that was not used as is. */
  adjusted?: Partial<Record<CallSettingId, CallValueAdjust>>;
  /** The tier this policy recommends (absent on failure). */
  tier?: CallTier;
  /** Points per tier, 0..1 (absent on failure). */
  points?: Record<CallTier, number>;
  latencyMs: number;
  /** The model that answered; on failure the main model. */
  model?: string;
  /** Every model tried, in order, when the policy has reserves (ROUT-865). */
  attempts?: CallPolicyAttempt[];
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
  /** Kind of an accessory request (ROUT-1110): the policies that call a model abstain. */
  auxiliary?: AuxiliaryKind | undefined;
  privacy?: PrivacyRequirements | undefined;
  /** Injection points for tests. */
  deps?: Partial<CallPolicyDeps>;
}
export interface CallPolicyDeps {
  models: () => Promise<ModelConfig[]>;
  chat: typeof llmChat;
  decide: typeof decideSafe;
  requirements: (router: RouterConfig) => Promise<PrivacyRequirements>;
  /** Records a decision call; the llm policy is recorded by `llmChat`. */
  track: typeof trackUsage;
  /** The model's limits (budget, privacy) judge a decision call before it is sent (ROUT-1105). */
  limits: typeof checkDecisionLimits;
}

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

function timeoutAfter(ms: number): { promise: Promise<never>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`no answer within ${ms} ms`), { name: 'TimeoutError' })), ms);
  });
  promise.catch(() => undefined); // a late loser must not become an unhandled rejection
  return { promise, cancel: () => clearTimeout(timer) };
}

type PolicyRun = (attempt: { timeoutMs: number; signal: AbortSignal }) => Promise<Omit<CallPolicyOutcome, 'type' | 'weight' | 'latencyMs' | 'status'>>;

const LEVELS = ['low', 'medium', 'high'] as const;
const levelsIn = (r: [number, number]): string[] => LEVELS.filter(l => CALL_LEVEL_RANK[l] >= r[0] && CALL_LEVEL_RANK[l] <= r[1]);

/** The JSON shape the llm policy must answer with, in values mode only the managed settings (with their range). */
function valuesSchemaText(ranges: CallValueRanges): string {
  const parts = ['"tier":"low"|"medium"|"high"'];
  if (ranges.effort) parts.push(`"effort":${levelsIn(ranges.effort).map(l => `"${l}"`).join('|')}`);
  if (ranges.maxOutputTokens) parts.push(`"maxOutputTokens":<integer from ${ranges.maxOutputTokens[0]} to ${ranges.maxOutputTokens[1]}>`);
  if (ranges.verbosity) parts.push(`"verbosity":${levelsIn(ranges.verbosity).map(l => `"${l}"`).join('|')}`);
  return `{${parts.join(',')}}`;
}

/** Validates every proposed value against the ranges; keys the model added on its own are ignored. */
function normalizeProposal(raw: Partial<Record<CallSettingId, unknown>>, ranges: CallValueRanges): Pick<CallPolicyOutcome, 'proposed' | 'adjusted'> {
  const proposed: Record<string, unknown> = {};
  const adjusted: Partial<Record<CallSettingId, CallValueAdjust>> = {};
  for (const setting of CALL_SETTINGS) {
    if (raw[setting] === undefined || raw[setting] === null) continue;
    const r = normalizeProposedValue(setting, raw[setting], ranges);
    if (r.value !== undefined) proposed[setting] = r.value;
    if (r.adjusted) adjusted[setting] = r.adjusted;
  }
  return { proposed: proposed as CallSettings, ...(Object.keys(adjusted).length > 0 ? { adjusted } : {}) };
}

function parseJsonObject(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== 'string') return undefined;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const v: unknown = JSON.parse(text.slice(start, end + 1));
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** A model whose privacy claims do not meet the router's requirements never receives the request content. */
async function assertPrivacyEligible(model: ModelConfig, env: CallPolicyEnv, deps: CallPolicyDeps): Promise<void> {
  const requirements = mergeRequirements(await deps.requirements(env.router), env.privacy);
  if (!isActive(requirements)) return;
  const { eligible, reasons } = evaluatePrivacy(model.effectivePrivacy, requirements);
  if (!eligible) throw new Error(`privacy_ineligible: ${model.id} (${reasons.join(', ')})`);
}

function llmRunner(request: ChatCompletionRequest, env: CallPolicyEnv, deps: CallPolicyDeps, modelId: string | undefined, mode: CallPolicyMode, ranges: CallValueRanges): PolicyRun {
  return async ({ signal }) => {
    const model = (await deps.models()).find(m => m.id === modelId);
    if (!model) throw new Error(`model ${modelId ?? '(none)'} not found`);
    if (isDecisionModel(model)) throw new Error(`model ${model.id} is a decision model, use the decision policy`);
    await assertPrivacyEligible(model, env, deps);
    const cctx: LLMCallContext = {
      signal,
      routerId: env.router.id,
      router: env.router,
      callType: 'routing',
      purpose: 'call-config',
      ...(env.token !== undefined ? { token: env.token } : {}),
      ...(env.traceId !== undefined ? { traceId: env.traceId } : {}),
      ...(env.emit !== undefined ? { emit: env.emit } : {}),
      ...(env.log !== undefined ? { log: env.log } : {}),
      ...(env.privacy !== undefined ? { privacyExtra: env.privacy } : {}),
    };
    const startedAt = new Date();
    const response = await deps.chat(
      {
        model: model.id,
        messages: [
          {
            role: 'system',
            content:
              mode === 'values'
                ? 'You decide how a model should be called to answer a request. NEVER answer the request. ' +
                  `${TIER_HELP} effort: how much the model should reason. maxOutputTokens: how long the answer may be. ` +
                  `verbosity: how detailed the answer should be. Reply with JSON only: ${valuesSchemaText(ranges)}.`
                : 'You classify how much reasoning effort a request needs. NEVER answer the request. ' +
                  `${TIER_HELP} Reply with JSON only: {"tier":"low"|"medium"|"high"}.`,
          },
          { role: 'user', content: requestDigest(request) },
        ],
        max_tokens: outputBudget(mode === 'values' ? 120 : 40),
        ...deterministicSampling(model),
      },
      model,
      cctx,
    );
    // A cut answer is never read, not even when a tier could be picked out of it.
    if (isTruncated(response)) throw new Error('unusable answer (cut at the output cap)');
    const content = response.choices?.[0]?.message?.content;
    let tier: CallTier | undefined;
    let values: Pick<CallPolicyOutcome, 'proposed' | 'adjusted'> = {};
    if (mode === 'values') {
      // Values mode needs a JSON object with a tier: anything else is a failed policy, left out of tier and values.
      const json = parseJsonObject(content);
      if (!json) throw new Error('unusable answer (invalid JSON)');
      tier = parseTier(typeof json['tier'] === 'string' ? json['tier'] : undefined);
      if (!tier) throw new Error('unusable answer (no tier)');
      values = normalizeProposal(json as Partial<Record<CallSettingId, unknown>>, ranges);
    } else {
      tier = parseTier(content);
      if (!tier) throw new Error('unusable answer (no tier)');
    }
    const inputTokens = response.usage?.prompt_tokens ?? 0;
    const outputTokens = response.usage?.completion_tokens ?? 0;
    return {
      tier,
      points: pointsForTier(tier),
      ...values,
      model: model.id,
      inputTokens,
      outputTokens,
      ...(response.usage ? (c => (c === null ? {} : { costUsd: c }))(calculateCost(inputTokens, outputTokens, model, startedAt)) : {}),
    };
  };
}

const LEVEL_CRITERIA: Record<'effort' | 'verbosity', Record<string, string>> = {
  effort: { low: 'little or no reasoning', medium: 'some reasoning', high: 'deep, careful reasoning' },
  verbosity: { low: 'terse, only the essential', medium: 'normal detail', high: 'thorough, detailed explanation' },
};
const LENGTH_CRITERIA = ['a line or two', 'a short paragraph', 'a few paragraphs', 'a long answer', 'a very long, structured answer'];

/** Score s (0..N-1, the TypeSafe spec and the decision policy: index of the criterion) to an output cap: linear between the range ends. */
export function capFromScore(score: number, range: [number, number], maxScore = LENGTH_CRITERIA.length - 1): number {
  // ponytail: linear scale, a logarithmic one if the model proves imprecise on high caps.
  const s = Math.min(maxScore, Math.max(0, score));
  return Math.round(range[0] + (s / maxScore) * (range[1] - range[0]));
}

function decisionRunner(request: ChatCompletionRequest, env: CallPolicyEnv, deps: CallPolicyDeps, modelId: string | undefined, mode: CallPolicyMode, ranges: CallValueRanges): PolicyRun {
  return async ({ timeoutMs, signal }) => {
    const model = (await deps.models()).find(m => m.id === modelId);
    if (!model) throw new Error(`model ${modelId ?? '(none)'} not found`);
    if (!isDecisionModel(model)) throw new Error(`model ${model.id} is not a decision model`);
    await assertPrivacyEligible(model, env, deps);
    // A refused call is recorded by the budget check itself, so it is not tracked again below.
    await deps.limits(model, { router: env.router, ...(env.token ? { token: env.token } : {}), traceId: env.traceId, emit: env.emit });
    const questions: Parameters<CallPolicyDeps['decide']>[2] = {
      complexity: { type: 'choice', instructions: 'How much reasoning effort does answering this request need?', criteria: { low: 'simple, factual or mechanical request', medium: 'some reasoning or several steps', high: 'hard problem, deep multi-step reasoning or long structured output' } },
    };
    if (mode === 'values') {
      for (const setting of ['effort', 'verbosity'] as const) {
        const r = ranges[setting];
        if (r) questions[setting] = { type: 'choice', instructions: setting === 'effort' ? 'How much should the model reason to answer?' : 'How detailed should the answer be?', criteria: Object.fromEntries(levelsIn(r).map(l => [l, LEVEL_CRITERIA[setting][l]!])) };
      }
      if (ranges.maxOutputTokens) questions['length'] = { type: 'score', instructions: 'How long should the answer be?', criteria: LENGTH_CRITERIA };
    }
    const outcome = await deps.decide(model, requestDigest(request), questions, { timeoutMs, signal });
    env.emit?.(decisionTraceEntry(model, outcome, 'call-config'));
    recordDecisionOutcome(model, outcome, env.router.id);
    // Recorded before the outcome is judged (also an aborted or unusable call was sent), and never awaited:
    // this runner races the attempt's deadline.
    void trackDecisionCall(model, outcome, { routerId: env.router.id, token: env.token, traceId: env.traceId, purpose: 'call-config' }, deps.track);
    if (!outcome.ok) throw Object.assign(new Error(outcome.error), outcome.timedOut ? { name: 'TimeoutError' } : {});
    const answer = outcome.result.answers['complexity'];
    if (answer?.type !== 'choice' || !(CALL_TIERS as readonly string[]).includes(answer.choice)) throw new Error('unusable answer (no tier)');
    const tier = answer.choice as CallTier;
    let values: Pick<CallPolicyOutcome, 'proposed' | 'adjusted'> = {};
    if (mode === 'values') {
      const a = outcome.result.answers;
      const raw: Partial<Record<CallSettingId, unknown>> = {};
      for (const setting of ['effort', 'verbosity'] as const) {
        const x = a[setting];
        if (ranges[setting]) raw[setting] = x?.type === 'choice' ? x.choice : x === undefined ? undefined : 'invalid';
      }
      const len = a['length'];
      if (ranges.maxOutputTokens && len !== undefined) {
        raw.maxOutputTokens = len.type === 'score' && Number.isFinite(len.score) ? capFromScore(len.score, ranges.maxOutputTokens) : 'invalid';
      }
      values = normalizeProposal(raw, ranges);
    }
    return {
      tier,
      points: pointsFromProbabilities(tier, answer.probabilities),
      ...values,
      model: model.id,
      inputTokens: outcome.result.inputTokens,
      outputTokens: outcome.result.outputTokens,
      ...(cost => (cost === null ? {} : { costUsd: cost }))(calculateCost(outcome.result.inputTokens, outcome.result.outputTokens, model, new Date(Date.now() - outcome.result.latencyMs))),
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
  const ranges = callValueRanges(config);
  const deps: CallPolicyDeps = {
    models: listEffectiveModels,
    chat: llmChat,
    decide: decideSafe,
    requirements: resolvePrivacyRequirements,
    track: trackUsage,
    limits: checkDecisionLimits,
    ...env.deps,
  };
  const store = getResilienceStore();
  // The resilience state is per connection and model: the catalogue is read once for the whole decision.
  const catalog = store ? await deps.models() : [];

  const outcomes: CallPolicyOutcome[] = await Promise.all(
    weighted.map(async ({ policy, weight }): Promise<CallPolicyOutcome> => {
      const t0 = Date.now();
      if (policy.type === 'tokens') {
        return { type: 'tokens', weight, status: 'ok', tier: base.tier, points: pointsForTier(base.tier), latencyMs: 0 };
      }
      if (env.auxiliary) {
        return { type: policy.type, weight, status: 'skipped', latencyMs: 0, error: `accessory request (${env.auxiliary}): its text is not sent to a model` };
      }
      const timeoutMs = policy.config?.timeoutMs ?? CALL_POLICY_DEFAULT_TIMEOUT_MS;
      const mode: CallPolicyMode = policy.config?.mode ?? 'tier';
      const modeField = mode === 'values' ? { mode: 'values' as const } : {};
      const runner = policy.type === 'llm' ? llmRunner : decisionRunner;
      const models = [policy.config?.model, ...(policy.config?.fallbackModelIds ?? [])];
      const attempts: CallPolicyAttempt[] = [];
      let lastError = '';
      // Resilience (ROUT-1086): a model in cooldown or lockout is not called, the next reserve is tried at once; a model
      // whose breaker is open goes last. Re-checked before each attempt. The budget is shared among the callable models only.
      const chain = routingChain(store, models.map(id => ({ id })), x => catalog.find(m => m.id === x.id));
      for (const { item, block } of chain.blocked) {
        const blockedId = item.id ?? '';
        emitResilienceBlocked(env.emit, blockedId, 'routing', block);
        attempts.push({ model: blockedId, status: 'skipped', code: 'cooldown', latencyMs: 0 });
        lastError = `${blockedId} cooling down`;
      }
      const queue = chain.callable;
      // `timeoutMs` is the policy's whole budget (the client never waits longer than with one model); each attempt gets
      // an equal share of what is left (at least 500 ms) and is aborted when it runs out, then the next model is tried.
      for (let i = 0; i < queue.length; i++) {
        const remaining = timeoutMs - (Date.now() - t0);
        if (remaining <= 0) break;
        const modelId = queue[i]!.id;
        const model = catalog.find(m => m.id === modelId);
        const block = model ? timedBlock(store, model) : undefined;
        if (model && block) {
          emitResilienceBlocked(env.emit, modelId ?? '', 'routing', block);
          attempts.push({ model: modelId ?? '', status: 'skipped', code: 'cooldown', latencyMs: 0 });
          lastError = `${modelId} cooling down`;
          continue;
        }
        const attemptMs = Math.min(remaining, Math.max(500, Math.floor(remaining / (queue.length - i))));
        const a0 = Date.now();
        const controller = new AbortController();
        const limit = timeoutAfter(attemptMs);
        try {
          const out = await Promise.race([runner(request, env, deps, modelId, mode, ranges)({ timeoutMs: attemptMs, signal: controller.signal }), limit.promise]);
          attempts.push({ model: modelId ?? '', status: 'ok', latencyMs: Date.now() - a0 });
          return { type: policy.type, weight, status: 'ok', latencyMs: Date.now() - t0, ...modeField, ...out, ...(models.length > 1 ? { attempts } : {}) };
        } catch (err) {
          const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
          lastError = err instanceof Error ? err.message : String(err);
          const skipped = lastError.startsWith('privacy_ineligible');
          if (timedOut) controller.abort();
          attempts.push({ model: modelId ?? '', status: skipped ? 'skipped' : timedOut ? 'timeout' : 'failed', ...(timedOut && !skipped ? {} : { reason: lastError }), latencyMs: Date.now() - a0 });
          env.log?.warn({ policy: policy.type, model: modelId, error: lastError, timedOut }, 'call-config: model attempt failed');
        } finally {
          limit.cancel();
        }
      }
      const allTimedOut = attempts.length > 0 && attempts.every(a => a.status === 'timeout');
      return {
        type: policy.type,
        weight,
        status: allTimedOut || attempts.length === 0 ? 'timeout' : 'failed',
        latencyMs: Date.now() - t0,
        ...modeField,
        ...(policy.config?.model ? { model: policy.config.model } : {}),
        ...(models.length > 1 ? { attempts } : {}),
        error: lastError || `no answer within ${timeoutMs} ms`,
      };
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
  // Values mode (Carlo, 22/11): with at least one values-mode answer the settings are combined with the same positional
  // weights. Every policy that answered contributes: values mode with what it proposed (a rejected value falls back to its
  // tier's column), the others with the column of the tier they chose. No values-mode answer = the tier's column, as before.
  let desired: CallSettings = config.tiers[tier] ?? {};
  const valuesCombined = usable.some(o => o.mode === 'values');
  if (valuesCombined) {
    desired = combineCallValues(
      usable.map(o => ({ weight: o.weight, values: { ...(config.tiers[o.tier!] ?? {}), ...(o.proposed ?? {}) } })),
      ranges,
    );
  }
  const warnings = tier === 'low' && desired.effort === 'high' ? (['low_tier_high_effort'] as const) : undefined;
  return {
    ...base,
    tier,
    desired,
    ...(valuesCombined ? { valuesCombined: true as const } : {}),
    ...(warnings ? { warnings: [...warnings] } : {}),
    policies: outcomes,
    ...(scores ? { scores } : {}),
    ...(abstained.length > 0 ? { abstained } : {}),
    ...(fallback ? { fallback: true } : {}),
  };
}
