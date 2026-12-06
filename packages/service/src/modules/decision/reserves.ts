import { isDecisionModel, type ModelConfig, type PrivacyRequirements, type RouterConfig, type RouterToken, type RoutingPurpose, type TraceEntry } from '@routerly/shared';
import { BudgetExceededError, checkBudget } from '../reverse-proxy/execute.js';
import { listEffectiveModels } from '../provider/list-effective.js';
import { evaluatePrivacy, isActive, mergeRequirements, PrivacyIneligibleError, resolvePrivacyRequirements } from '../routing/privacy.js';
import { trackUsage } from '../usage/tracker.js';
import { decideSafe, decisionErrorCode, decisionTraceEntry, recordDecisionOutcome } from './dispatch.js';
import { getResilienceStore } from '../resilience/index.js';
import { routingChain, timedBlock } from '../resilience/routing.js';
import { emitResilienceBlocked } from '../resilience/trace.js';
import type { DecisionQuestion, DecisionResult, SafeDecision } from './types.js';

/**
 * Why a decision model gave no usable answer, as a code the dashboard translates: `reason` keeps the raw words
 * (provider error, model id) for logs and the API, never for the operator's screen.
 */
export type DecisionFailureCode =
  | 'no_model' | 'not_found' | 'not_decision_model' | 'privacy_ineligible' | 'budget_exhausted' | 'cooldown'
  | 'timeout' | 'unreachable' | 'upstream_error' | 'unusable_answer';

/** One model tried by `decideWithReserves`, in order. */
export interface DecisionAttempt { model: string; status: 'ok' | 'failed' | 'timeout' | 'skipped'; code?: DecisionFailureCode; reason?: string; latencyMs: number }

export interface DecisionCallEnv {
  routerId: string;
  token?: RouterToken | undefined;
  traceId?: string | undefined;
  orchestratorId?: string | undefined;
  /** What the decision is for (`decision` when not given): the ranking and the call configuration share this path. */
  purpose?: RoutingPurpose | undefined;
}

/**
 * The one usage record of a decision call (`callType: 'routing'`: Routerly's own cost, never the client's spend).
 * An error, timeout or abort has no answer: 0 tokens. Never throws; callers do not await it, so the write never
 * eats into the time budget of an attempt.
 */
export async function trackDecisionCall(model: ModelConfig, outcome: SafeDecision, env: DecisionCallEnv, track: typeof trackUsage = trackUsage): Promise<void> {
  try {
    await track({
      routerId: env.routerId,
      model,
      inputTokens: outcome.ok ? outcome.result.inputTokens : 0,
      outputTokens: outcome.ok ? outcome.result.outputTokens : 0,
      latencyMs: outcome.ok ? outcome.result.latencyMs : outcome.latencyMs,
      outcome: outcome.ok ? 'success' : 'error',
      ...(outcome.ok ? {} : { errorMessage: outcome.error }),
      callType: 'routing',
      purpose: env.purpose ?? 'decision',
      ...(env.traceId !== undefined ? { traceId: env.traceId } : {}),
      token: env.token,
      ...(env.orchestratorId ? { orchestratorId: env.orchestratorId } : {}),
    });
  } catch {
    // A failed write of the record must never fail the client request.
  }
}

/** What the model's limits need to judge one decision call (the same context a chat call gets). */
export interface DecisionLimitsCtx {
  router: RouterConfig;
  token?: RouterToken | undefined;
  traceId?: string | undefined;
  emit?: ((entry: TraceEntry) => void) | undefined;
}

/**
 * The model's limits apply to decision calls as to chat calls (ROUT-1105): budget and privacy. A refused call is
 * recorded by checkBudget itself, so the caller must not record it again. Throws BudgetExceededError or
 * PrivacyIneligibleError when the call is refused.
 */
export async function checkDecisionLimits(model: ModelConfig, ctx: DecisionLimitsCtx): Promise<void> {
  await checkBudget(model, { routerId: ctx.router.id, router: ctx.router, ...(ctx.token ? { token: ctx.token } : {}), callType: 'routing', ...(ctx.traceId !== undefined ? { traceId: ctx.traceId } : {}), ...(ctx.emit ? { emit: ctx.emit } : {}) });
}

export interface DecideReservesEnv<T> {
  router: RouterConfig;
  token?: RouterToken | undefined;
  traceId?: string | undefined;
  privacy?: PrivacyRequirements | undefined;
  orchestratorId?: string | undefined;
  /** Recorded on trace and usage record; `decision` when not given. */
  purpose?: RoutingPurpose | undefined;
  /** Total wait for all the models together. */
  timeoutMs: number;
  emit?: ((entry: TraceEntry) => void) | undefined;
  log?: { warn: (obj: object, msg?: string) => void } | undefined;
  /** Turns the answers into what the caller needs; a refusal counts as a failed attempt and the next model is asked. */
  interpret: (result: DecisionResult) => { ok: true; value: T } | { ok: false; reason: string };
  /** Test seams. */
  deps?: {
    decide?: typeof decideSafe;
    models?: () => Promise<ModelConfig[]>;
    track?: typeof trackUsage;
    requirements?: typeof resolvePrivacyRequirements;
    limits?: typeof checkDecisionLimits;
  } | undefined;
}

export type DecideReservesOutcome<T> =
  | { ok: true; model: string; result: DecisionResult; value: T; attempts: DecisionAttempt[]; latencyMs: number }
  | { ok: false; code: DecisionFailureCode; message: string; attempts: DecisionAttempt[]; latencyMs: number };

/**
 * Asks a decision model, then its reserves in order: models not found, not decisional or not allowed by the privacy
 * requirements are skipped, the time budget is shared among the models left, every call is traced and recorded.
 * Never throws.
 */
export async function decideWithReserves<T>(
  ids: string[],
  state: string,
  questions: Record<string, DecisionQuestion>,
  env: DecideReservesEnv<T>,
): Promise<DecideReservesOutcome<T>> {
  const t0 = Date.now();
  const attempts: DecisionAttempt[] = [];
  let lastMessage = 'no decision model configured';
  let lastCode: DecisionFailureCode = 'no_model';
  try {
    const decide = env.deps?.decide ?? decideSafe;
    const all = await (env.deps?.models ?? listEffectiveModels)();
    const requirements = mergeRequirements(await (env.deps?.requirements ?? resolvePrivacyRequirements)(env.router), env.privacy);
    // Stored data may repeat a model: asking it twice would repeat the failure and waste time.
    // Resilience (ROUT-1086): a model in cooldown or lockout is not asked; a breaker-open one goes last.
    const store = getResilienceStore();
    const chain = routingChain(store, [...new Set(ids)].map(id => ({ id })), x => all.find(m => m.id === x.id));
    for (const { item, block } of chain.blocked) {
      emitResilienceBlocked(env.emit, item.id, 'routing', block);
      attempts.push({ model: item.id, status: 'skipped', code: 'cooldown', latencyMs: 0 });
      lastMessage = `model ${item.id} cooling down`;
      lastCode = 'cooldown';
    }
    const models = chain.callable.map(x => x.id);

    for (let i = 0; i < models.length; i++) {
      const remaining = env.timeoutMs - (Date.now() - t0);
      if (remaining <= 0) {
        // The budget ran out before this model could be asked: the operator sees a timeout, not the last skip.
        lastCode = 'timeout';
        break;
      }
      const a0 = Date.now();
      const id = models[i]!;
      const model = all.find(m => m.id === id);
      const blockedNow = model ? timedBlock(store, model) : undefined;
      if (model && blockedNow) {
        // Re-checked before each attempt: an earlier attempt may have just cooled this connection down.
        emitResilienceBlocked(env.emit, id, 'routing', blockedNow);
        lastMessage = `model ${id} cooling down`;
        lastCode = 'cooldown';
        attempts.push({ model: id, status: 'skipped', code: lastCode, latencyMs: 0 });
        continue;
      }
      if (!model || !isDecisionModel(model)) {
        lastMessage = model ? `model ${id} is not a decision model` : `model ${id} not found`;
        lastCode = model ? 'not_decision_model' : 'not_found';
        attempts.push({ model: id, status: 'skipped', code: lastCode, reason: lastMessage, latencyMs: 0 });
        continue;
      }
      if (isActive(requirements)) {
        const { eligible, reasons } = evaluatePrivacy(model.effectivePrivacy, requirements);
        if (!eligible) {
          lastMessage = `privacy_ineligible: ${model.id} (${reasons.join(', ')})`;
          lastCode = 'privacy_ineligible';
          attempts.push({ model: model.id, status: 'skipped', code: lastCode, reason: lastMessage, latencyMs: 0 });
          continue;
        }
      }
      try {
        await (env.deps?.limits ?? checkDecisionLimits)(model, { router: env.router, ...(env.token ? { token: env.token } : {}), traceId: env.traceId, emit: env.emit });
      } catch (err) {
        // A refusal by the budget or by the privacy limits of the model: the next model is asked.
        const code: DecisionFailureCode | undefined = err instanceof BudgetExceededError ? 'budget_exhausted' : err instanceof PrivacyIneligibleError ? 'privacy_ineligible' : undefined;
        if (!code) throw err;
        lastMessage = err instanceof Error ? err.message : String(err);
        lastCode = code;
        attempts.push({ model: model.id, status: 'skipped', code, reason: lastMessage, latencyMs: 0 });
        continue;
      }
      // Each attempt gets an equal share of what is left, so the client never waits longer than the whole budget.
      const attemptMs = Math.min(remaining, Math.max(500, Math.floor(remaining / (models.length - i))));
      const outcome = await decide(model, state, questions, { timeoutMs: attemptMs });
      env.emit?.(decisionTraceEntry(model, outcome, env.purpose));
      void trackDecisionCall(model, outcome, { routerId: env.router.id, token: env.token, traceId: env.traceId, orchestratorId: env.orchestratorId, purpose: env.purpose }, env.deps?.track);
      recordDecisionOutcome(model, outcome, env.router.id);
      if (!outcome.ok) {
        lastMessage = outcome.error;
        lastCode = decisionErrorCode(outcome);
        attempts.push({ model: model.id, status: outcome.timedOut ? 'timeout' : 'failed', code: lastCode, ...(outcome.timedOut ? {} : { reason: outcome.error }), latencyMs: Date.now() - a0 });
        env.log?.warn({ model: model.id, error: outcome.error }, 'decision model attempt failed');
        continue;
      }
      const read = env.interpret(outcome.result);
      if (!read.ok) {
        lastMessage = read.reason;
        lastCode = 'unusable_answer';
        attempts.push({ model: model.id, status: 'failed', code: lastCode, reason: lastMessage, latencyMs: Date.now() - a0 });
        continue;
      }
      attempts.push({ model: model.id, status: 'ok', latencyMs: Date.now() - a0 });
      return { ok: true, model: model.id, result: outcome.result, value: read.value, attempts, latencyMs: Date.now() - t0 };
    }
  } catch (err) {
    lastMessage = err instanceof Error ? err.message : String(err);
    lastCode = 'upstream_error';
  }
  return { ok: false, code: lastCode, message: lastMessage, attempts, latencyMs: Date.now() - t0 };
}
