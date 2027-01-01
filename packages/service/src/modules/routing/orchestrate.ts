import { DEFAULT_RANKING_ALGORITHM, type ChatCompletionRequest, type OrchestratorCandidateRef, type RankingAlgorithmId, type RankingDecisionConfig, type RouterConfig, type RoutingPolicy, type UsageRecord } from '@routerly/shared';
import type { ProcessorRegistry } from '../../core/index.js';
import type { ProxyContext } from '../reverse-proxy/context.js';
import { readUsageRecords } from '../usage/usageStore.js';
import { readConfig } from '../config/loader.js';
import { isOrchestratorCandidateAllowed, getOrchestratorCandidateLimitSnapshot, type LimitSnapshot } from '../budget/budget.js';
import { runCandidateLoop } from '../reverse-proxy/candidate-loop.js';
import { exhaustionOf } from '../reverse-proxy/exhaustion.js';
import { resolveRankingAlgorithm, weightedPolicyMean, type RankingDecisionTrace } from './ranking/index.js';
import { rankWithDecisionModel, type DecisionRankEnv } from './ranking/decision-model.js';
import { decayWeightedErrorScore, decayWeightedLatencyAverage, relativeLatencyScore, ratioScore, shareScore } from './policies/scoring.js';
import { privacyRefusal } from './privacy.js';
import { restoreInPlace } from '../optimizers/core.js';
import { applyProfiles } from './profiles/store.js';

// Same policy types, same config keys and defaults as the plain-Router policies these
// are adapted from (health.ts, rate-limit.ts, fairness.ts, performance.ts, and the
// headroom math behind budget-remaining.ts) — the Orchestrator's own `policies` array
// drives them exactly like a Router's does, just keyed by routerId instead of modelId.
// `enabled` defaults to true when the type is absent from the array, so an Orchestrator
// with no policies configured keeps today's always-on blend.
function findPolicy(policies: RoutingPolicy[] | undefined, type: RoutingPolicy['type']) {
  return policies?.find(p => p.type === type);
}

/** Error-rate score, 0..1, higher is healthier. No recent records -> 1.0 (no signal yet). */
function healthScore(ownRecords: UsageRecord[], now: number, config: Record<string, unknown> | undefined): number {
  const windowMs = ((config?.windowMinutes as number) ?? 20) * 60 * 1000;
  const halfLifeMs = ((config?.halfLifeMinutes as number) ?? 5) * 60 * 1000;
  const pseudoCounts = (config?.pseudoCounts as number) ?? 2;
  const circuitBreaker = (config?.circuitBreaker as number) ?? 0.9;

  const recent = ownRecords.filter(r => now - new Date(r.timestamp).getTime() <= windowMs && r.outcome !== 'blocked');
  return decayWeightedErrorScore(recent, now, halfLifeMs, pseudoCounts, circuitBreaker).point;
}

/**
 * Decay-weighted average latency for one candidate's own records against this
 * Orchestrator (AC4) — never the candidate Router's own global model-level usage.
 * Records outside the window, or with an error/timeout outcome, or a non-positive
 * latency, are excluded (same filtering `performance.ts` applies model-side).
 * Returns `null` below `minSamples`; `relativeLatencyScore` treats `null` as "no
 * signal yet" (neutral 1.0, EC1), same convention as the other three signals.
 */
function performanceScore(ownRecords: UsageRecord[], now: number, config: Record<string, unknown> | undefined): number | null {
  const windowMs = ((config?.windowMinutes as number) ?? 20) * 60 * 1000;
  const halfLifeMinutes = (config?.halfLifeMinutes as number) ?? 5;
  const halfLifeMs = halfLifeMinutes * 60 * 1000;
  const minSamples = (config?.minSamples as number) ?? 1;

  const recent = ownRecords.filter(r =>
    now - new Date(r.timestamp).getTime() <= windowMs &&
    r.outcome !== 'error' && r.outcome !== 'timeout' && r.latencyMs > 0,
  );
  if (recent.length < minSamples) return null;
  return decayWeightedLatencyAverage(recent, now, halfLifeMinutes > 0 ? halfLifeMs : 0);
}

/**
 * Min-headroom-across-limits for one candidate's own configured `limits` (AC5) — a
 * *soft* signal only. A candidate with no `limits` configured at all gets full
 * headroom (1.0, neutral) here (AC6); it is never excluded or penalized by this
 * score. Exclusion, when it happens, is `isOrchestratorCandidateAllowed`'s hard
 * gate — called independently in `forwardToRouter`, before/regardless of this
 * score (EC3) — never re-implemented here.
 */
function budgetRemainingScore(snapshots: LimitSnapshot[]): number {
  if (snapshots.length === 0) return 1.0;
  const minHeadroom = snapshots.reduce((min, s) => Math.min(min, s.value > 0 ? s.remaining / s.value : 1.0), 1.0);
  return Math.max(0, Math.min(1, minHeadroom));
}

export type OrchestratorScored = { candidate: OrchestratorCandidateRef; quality: number; index: number; signals: { name: string; value: number }[] };

/** What 'decision-model' needs to rank an orchestrator's candidates. */
export interface OrchestratorDecision { config: RankingDecisionConfig; env: DecisionRankEnv }

const byQuality = (scored: OrchestratorScored[]): OrchestratorScored[] => scored.sort((a, b) => {
  if (Math.abs(a.quality - b.quality) >= 0.0001) return b.quality - a.quality;
  return a.index - b.index; // AC3: earlier position in the input array wins the tie, always unique
});

/**
 * Orchestrator counterpart of ranking/index.ts RANKING_MAP: how the per-candidate quality becomes the order.
 * 'decision-model' arbitrates between the candidates' signals (health, rate, fairness, performance, budget);
 * with no usable answer the default order is used and the trace entry says why.
 */
const ORCHESTRATOR_RANKING: Record<RankingAlgorithmId, (scored: OrchestratorScored[], decision?: OrchestratorDecision, labels?: Map<string, string>) => Promise<{ ranked: OrchestratorScored[]; decision?: RankingDecisionTrace }>> = {
  default: async scored => ({ ranked: byQuality(scored) }),
  'decision-model': async (scored, decision, labels) => {
    const unavailable = (d: Omit<RankingDecisionTrace, 'defaultApplied'>) => ({ ranked: byQuality(scored), decision: { ...d, defaultApplied: true } });
    if (!decision) return unavailable({ reason: 'unavailable', code: 'no_model', message: 'no decision model configured', attempts: [], latencyMs: 0 });
    // Same abstention as the model ranking: a signal equal for every candidate router tells them nothing apart.
    const names = [...new Set(scored.flatMap(s => s.signals.map(x => x.name)))];
    const { abstained } = weightedPolicyMean(scored.map(s => s.candidate.routerId), names.map(name => ({
      type: name, weight: 1, routing: scored.map(s => ({ model: s.candidate.routerId, point: s.signals.find(x => x.name === name)?.value ?? 1 })),
    })));
    const out = await rankWithDecisionModel(
      scored.map(s => ({ id: s.candidate.routerId, label: labels?.get(s.candidate.routerId) ?? s.candidate.routerId, signals: s.signals.filter(x => !abstained.includes(x.name)) })),
      decision.config,
      decision.env,
    );
    if (!out.ok) return unavailable({ reason: out.reason, ...(out.code ? { code: out.code } : {}), ...(out.max !== undefined ? { max: out.max } : {}), message: out.message, ...(out.confidence !== undefined ? { confidence: out.confidence } : {}), attempts: out.attempts, latencyMs: out.latencyMs });
    const ranked = byQuality(scored.map(s => ({ ...s, quality: out.scores.get(s.candidate.routerId) ?? s.quality })));
    return { ranked, decision: { model: out.model, confidence: out.confidence, defaultApplied: false, attempts: out.attempts, latencyMs: out.latencyMs } };
  },
};

/** Decision settings of an orchestrator, with the call context the decision model call needs; undefined for other algorithms. */
function orchestratorDecision(orchestrator: RouterConfig, algorithm: RankingAlgorithmId, ctx: ProxyContext): OrchestratorDecision | undefined {
  if (algorithm !== 'decision-model' || !orchestrator.rankingDecision) return undefined;
  return {
    config: orchestrator.rankingDecision,
    env: {
      request: ctx.request as ChatCompletionRequest,
      router: orchestrator,
      orchestratorId: orchestrator.id,
      ...(ctx.auxiliary ? { auxiliary: ctx.auxiliary } : {}),
      ...(ctx.token ? { token: ctx.token } : {}),
      ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
      ...(ctx.emit ? { emit: ctx.emit } : {}),
      ...(ctx.log ? { log: ctx.log } : {}),
    },
  };
}

/**
 * Orders an Orchestrator's candidate Routers by a priority-position/health/rate-limit/
 * fairness/performance/budget-remaining blend, most-preferred first. Adapts the
 * *shape* of the plain-Router policy pipeline (`router.ts`'s
 * `scoreCandidates`/`routeRequest`, and the `health`/`rate-limit`/`fairness`/
 * `performance`/`budget-remaining` policies it wires in) to a candidate whose only
 * signals are its own position in the input `candidates` array plus usage-derived
 * health/recent-call-rate/fairness-share/latency/budget-headroom — keyed by
 * `routerId` instead of `modelId`. Each of those five signals is driven by the
 * Orchestrator's own `policies` array exactly like a Router's own policies drive
 * `scoreCandidates` — same config keys, same defaults, and `enabled: false` drops that
 * signal from the blend entirely. Deliberately never invokes any policy that is
 * structurally about a model's context window, capabilities or price
 * (`context`/`capability`/`cheapest`/`llm`/`semantic-intent`/`model-preference`), none
 * of which a Router candidate has of its own. This is true by construction — this
 * function simply never imports or calls them, not "invoked but no-op" (AC8).
 *
 * EC3 (read-side defense): a candidate is silently dropped, never throws, when its
 * `routerId` no longer resolves in `liveRouters` to a router of kind `'router'` — the
 * target may have been deleted, or repointed to another kind, since the Orchestrator's
 * candidate list was saved.
 *
 * Returns every surviving candidate ordered most-preferred first — an empty array
 * when no candidate survives. The health/rate-limit/fairness/performance/
 * budget-remaining blend is the primary ranking signal; when two candidates tie on
 * that (e.g. no usage history yet, or every signal disabled), the candidate's index
 * in the input array breaks the tie — earlier position (i.e. drag order) wins (AC3)
 * — which is always unique across the filtered array, so no further tie-break is
 * needed for a fully deterministic order (AC8). Task 3's `forwardToRouter` consumes
 * this array by trying candidates in order, falling back down the list.
 */
export async function scoreOrchestratorCandidates(
  orchestratorId: string,
  candidates: OrchestratorCandidateRef[],
  liveRouters: RouterConfig[],
  policies?: RoutingPolicy[],
  rankingAlgorithm: RankingAlgorithmId = DEFAULT_RANKING_ALGORITHM,
  onRanked?: (ranked: OrchestratorScored[], decision?: RankingDecisionTrace) => void,
  decision?: OrchestratorDecision,
): Promise<OrchestratorCandidateRef[]> {
  const liveRouterKind = new Map(liveRouters.map(r => [r.id, r.kind ?? 'router']));
  const valid = candidates.filter(c => liveRouterKind.get(c.routerId) === 'router');
  if (valid.length <= 1) return valid;

  const healthPolicy = findPolicy(policies, 'health');
  const rateLimitPolicy = findPolicy(policies, 'rate-limit');
  const fairnessPolicy = findPolicy(policies, 'fairness');
  const performancePolicy = findPolicy(policies, 'performance');
  const budgetRemainingPolicy = findPolicy(policies, 'budget-remaining');
  const healthEnabled = healthPolicy?.enabled ?? true;
  const rateLimitEnabled = rateLimitPolicy?.enabled ?? true;
  const fairnessEnabled = fairnessPolicy?.enabled ?? true;
  const performanceEnabled = performancePolicy?.enabled ?? true;
  const budgetRemainingEnabled = budgetRemainingPolicy?.enabled ?? true;
  const rateLimitWindowMs = ((rateLimitPolicy?.config?.windowMinutes as number) ?? 1) * 60 * 1000;
  const fairnessWindowMs = ((fairnessPolicy?.config?.windowMinutes as number) ?? 60) * 60 * 1000;

  const now = Date.now();
  const healthWindowMs = ((healthPolicy?.config?.windowMinutes as number) ?? 20) * 60 * 1000;
  const performanceWindowMs = ((performancePolicy?.config?.windowMinutes as number) ?? 20) * 60 * 1000;
  const widestWindowMs = Math.max(healthWindowMs, performanceWindowMs, rateLimitWindowMs, fairnessWindowMs);
  const records = await readUsageRecords({ sinceMs: now - widestWindowMs });
  const forThisOrchestrator = records.filter(r => r.orchestratorId === orchestratorId);

  const callCounts = new Map<string, number>();
  const successCounts = new Map<string, number>();
  for (const candidate of valid) {
    const ownRecords = forThisOrchestrator.filter(r => r.routerId === candidate.routerId);
    callCounts.set(candidate.routerId, ownRecords.filter(r => now - new Date(r.timestamp).getTime() <= rateLimitWindowMs).length);
    successCounts.set(
      candidate.routerId,
      ownRecords.filter(r => r.outcome === 'success' && now - new Date(r.timestamp).getTime() <= fairnessWindowMs).length,
    );
  }
  const totalSuccessCalls = [...successCounts.values()].reduce((sum, n) => sum + n, 0);
  const positiveCallCounts = [...callCounts.values()].filter(c => c > 0);
  const minCallCount = positiveCallCounts.length > 0 ? Math.min(...positiveCallCounts) : 0;

  // Both need a cross-candidate view before per-candidate scoring: latency is a relative
  // comparison across the whole pool (same as performance.ts model-side), and the budget
  // snapshot is an async per-candidate read (same as isOrchestratorCandidateAllowed).
  const performanceScores = performanceEnabled
    ? relativeLatencyScore(valid.map(c => performanceScore(forThisOrchestrator.filter(r => r.routerId === c.routerId), now, performancePolicy?.config)))
    : [];
  const budgetSnapshots = budgetRemainingEnabled
    ? await Promise.all(valid.map(c => getOrchestratorCandidateLimitSnapshot(orchestratorId, c)))
    : [];

  const scored = valid.map((candidate, index) => {
    const ownRecords = forThisOrchestrator.filter(r => r.routerId === candidate.routerId);
    const signals: { name: string; value: number }[] = [];
    if (healthEnabled) signals.push({ name: 'health', value: healthScore(ownRecords, now, healthPolicy?.config) });
    if (rateLimitEnabled) signals.push({ name: 'rate-limit', value: ratioScore(callCounts.get(candidate.routerId) ?? 0, minCallCount) });
    if (fairnessEnabled) signals.push({ name: 'fairness', value: shareScore(successCounts.get(candidate.routerId) ?? 0, totalSuccessCalls) });
    if (performanceEnabled) signals.push({ name: 'performance', value: performanceScores[index]! });
    if (budgetRemainingEnabled) signals.push({ name: 'budget-remaining', value: budgetRemainingScore(budgetSnapshots[index] ?? []) });
    const quality = signals.length > 0 ? signals.reduce((a, b) => a + b.value, 0) / signals.length : 1.0;
    return { candidate, quality, index, signals };
  });

  const labels = new Map(liveRouters.map(r => [r.id, r.name]));
  const { ranked, decision: decisionTrace } = await ORCHESTRATOR_RANKING[rankingAlgorithm](scored, decision, labels);
  onRanked?.(ranked, decisionTrace);

  return ranked.map(s => s.candidate);
}

/**
 * Sets `ctx.result` to a routing-failure error in the calling lane's own wire shape (EC1) —
 * never a silent fallback to any direct model call, and never a bare throw reaching Fastify.
 * The failures of every candidate router were recorded in the request's exhaustion log by the
 * lanes that ran them, so the answer is the same decision a lane takes (ROUT-1002), scoped to
 * "candidate routers" instead of "candidate models".
 */
function setOrchestratorExhausted(ctx: ProxyContext): void {
  const generic = ctx.protocol === 'anthropic'
    ? 'All orchestrator candidate routers are budget-exhausted or unavailable.'
    : 'All orchestrator candidate routers failed or are budget-exhausted.';
  const log = exhaustionOf(ctx);
  const answer = log.decide(ctx.protocol, generic);
  ctx.result = answer;
  // A child router paused by a declared provider limit leaves the usage error row of the orchestrator (ROUT-1089).
  if (log.hasPauses()) {
    ctx.noModelsError = 'provider_limit_paused';
    ctx.noModelsStatus = answer.status;
  }
}

/**
 * Context fields a candidate may change while it is processed. Saved before each candidate and put back when
 * the candidate fails, so the next candidate starts from what the orchestrator left (ROUT-943).
 */
const CANDIDATE_STATE_KEYS = [
  'piiMap', 'piiInput', 'piiOutput', 'piiJudge', 'piiRedacted','requestInjection', 'requestInjectionApplied', 'optimizerStats',
  'guardrailTriggered', 'blockedBy', 'blockedRouter', 'judgeOverBudget', 'compactorSnapshot', 'fallbackStrategy', 'sentPrefix', 'phase', 'conversationTurn', 'toolLoop',
] as const satisfies readonly (keyof ProxyContext)[];

interface CandidateState {
  fields: Pick<ProxyContext, (typeof CANDIDATE_STATE_KEYS)[number]>;
  /** Copies of the request contents: the candidate edits them in place (see restoreInPlace), so they are put back in place. */
  original: unknown;
  request?: unknown;
}

function saveCandidateState(ctx: ProxyContext): CandidateState {
  const fields = {} as Record<string, unknown>;
  for (const key of CANDIDATE_STATE_KEYS) fields[key] = ctx[key];
  return {
    fields: fields as CandidateState['fields'],
    original: structuredClone(ctx.original),
    ...(ctx.request === ctx.original ? {} : { request: structuredClone(ctx.request) }),
  };
}

function restoreCandidateState(ctx: ProxyContext, saved: CandidateState): void {
  restoreInPlace(ctx.original as ChatCompletionRequest, saved.original as ChatCompletionRequest);
  if (saved.request !== undefined) restoreInPlace(ctx.request, saved.request as ChatCompletionRequest);
  Object.assign(ctx, saved.fields);
}

/**
 * The context a candidate runs in: the same object as the orchestrator's, except that the router, its id and the
 * trace emitter are the candidate's. Everything else (request, original, PII map, usage counters) is shared, so the
 * candidate's phases see and change the request exactly as a direct call would. A block by the candidate records
 * the candidate as the router that blocked (ROUT-943).
 */
function candidateView(ctx: ProxyContext, candidate: RouterConfig, extra: Partial<ProxyContext> = {}): ProxyContext {
  const own: Partial<ProxyContext> = {
    router: candidate,
    routerId: candidate.id,
    // The candidate's own text is what it sends to its provider, so its entries are not withheld (see trace.ingress).
    withholdOriginals: false,
    emit: (entry) => ctx.emit?.({ ...entry, router: { id: candidate.id, name: candidate.name } }),
    ...extra,
  };
  return new Proxy(ctx, {
    get: (target, prop) => (prop in own ? own[prop as keyof ProxyContext] : Reflect.get(target, prop)),
    set(target, prop, value) {
      if (prop === 'blockedBy' && value !== undefined) target.blockedRouter = candidate;
      if (prop in own) {
        (own as Record<PropertyKey, unknown>)[prop] = value;
        return true;
      }
      return Reflect.set(target, prop, value);
    },
  });
}

/**
 * The response phase of the candidate that answered (ROUT-944): the same processors a direct call to it runs
 * (PII output, response guardrails, rewrite), on its view. The PII map is hidden from that view, so pii.restore
 * does nothing here and runs once, outside, after the Orchestrator's own response rules (runProxy).
 */
async function runCandidateResponse(ctx: ProxyContext, candidate: RouterConfig, pipeline: ProcessorRegistry<ProxyContext>): Promise<void> {
  const phaseBefore = ctx.phase;
  ctx.phase = 'response.postprocess';
  try {
    await pipeline.runPhase('response.postprocess', candidateView(ctx, candidate, { piiMap: undefined }));
  } finally {
    if (phaseBefore !== undefined) ctx.phase = phaseBefore;
    else delete ctx.phase;
  }
}

/** Injection text of the orchestrator and the candidate, both applied to the same request (ROUT-943). */
function joinInjections(first: string | null | undefined, second: string | null | undefined): string | undefined {
  const parts = [first, second].filter((x): x is string => !!x);
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

/**
 * Forwards a request through an Orchestrator to its best available candidate Router (task 3,
 * AC2/AC5/AC6/EC1/EC3). Scores candidates with `scoreOrchestratorCandidates`, then tries each in
 * order via the shared `runCandidateLoop` (same mechanism the plain-Router model loop uses).
 *
 * For each candidate, `isOrchestratorCandidateAllowed` (AC6 — the Orchestrator's own budget gate,
 * entirely separate from the candidate Router's own independent limit) gates the attempt. The
 * candidate then runs the same phases a direct call to it runs — `request.preprocess` (PII,
 * guardrails, optimizers), `routing.prepare`, `routing.execute` — through a view of the context that
 * swaps in its router (see `candidateView`). Nothing is copied from a plain-Router path: the same
 * processors run. A candidate that fails (exception, exhausted models, a budget refusal of its
 * guardrail judge, a privacy refusal) has its state put back, and the next candidate starts from
 * what the orchestrator left. A guardrail block by a candidate is final: the client gets it, and no
 * other candidate is tried, so the check cannot be sidestepped by a fallback (ROUT-943).
 * `ctx.orchestratorId` is set for the duration so the lanes' `cctx` construction threads it into
 * `trackUsage` (AC5).
 *
 * A candidate whose target no longer resolves to a live Router of kind `'router'` — deleted or
 * repointed since `scoreOrchestratorCandidates` read the router list — is treated exactly like any
 * other candidate failure: skipped, next candidate tried (EC3). Exhausting every candidate sets a
 * routing-failure `ctx.result`, never a fallback to any direct model call (EC1).
 */
export async function forwardToRouter(
  orchestrator: RouterConfig,
  ctx: ProxyContext,
  pipeline: ProcessorRegistry<ProxyContext>,
): Promise<void> {
  const liveRouters = await readConfig('routers');
  const liveById = new Map(liveRouters.map(r => [r.id, r]));
  const rankingAlgorithm = resolveRankingAlgorithm(orchestrator.rankingAlgorithm, ctx.log);
  const decision = orchestratorDecision(orchestrator, rankingAlgorithm, ctx);
  const ordered = await scoreOrchestratorCandidates(orchestrator.id, orchestrator.candidates ?? [], liveRouters, orchestrator.policies, rankingAlgorithm, (ranked, decisionTrace) => {
    ctx.emit?.({
      panel: 'router-response',
      message: 'orchestrator:recap',
      details: {
        rankingAlgorithm,
        ...(decisionTrace ? { decision: decisionTrace } : {}),
        final: ranked.map((r, i) => ({
          rank: i + 1,
          model: liveById.get(r.candidate.routerId)?.name ?? r.candidate.routerId,
          routerId: r.candidate.routerId,
          score: +r.quality.toFixed(4),
        })),
      },
    });
  }, decision);

  ctx.orchestratorId = orchestrator.id;
  // One log for the whole request: the candidate routers' lanes record into it through their views (ROUT-1002).
  exhaustionOf(ctx);

  // Candidates whose prepare ended on a privacy refusal, out of those actually tried: when they are all of
  // them, exhaustion says so instead of the generic "failed or budget-exhausted".
  let attempted = 0;
  let refusedForPrivacy = 0;
  // The candidate whose answer is delivered (ROUT-944): set only on a successful result, never on a block.
  const delivered: { candidate?: RouterConfig } = {}; // filled by the loop callback (TS does not track closures)

  /** A candidate after position `index` that the loop would actually try (ROUT-947): live, a plain router, within its orchestrator limits. */
  const laterRouterAvailable = async (index: number): Promise<boolean> => {
    for (const next of ordered.slice(index + 1)) {
      const live = liveById.get(next.routerId);
      if (live && (live.kind ?? 'router') === 'router' && await isOrchestratorCandidateAllowed(orchestrator.id, next)) return true;
    }
    return false;
  };

  await runCandidateLoop(ordered, async (candidate) => {
    const target = liveById.get(candidate.routerId);
    if (!target || (target.kind ?? 'router') !== 'router') return false; // EC3: gone/repointed since scoring
    if (!(await isOrchestratorCandidateAllowed(orchestrator.id, candidate))) return false; // AC6

    attempted++;
    delete ctx.privacyBlocked;
    const phaseBefore = ctx.phase;
    const saved = saveCandidateState(ctx);
    // The candidate's own switches and bound profiles decide what it does (ROUT-924, ROUT-943).
    const view = candidateView(ctx, await applyProfiles(target), { laterRouterAvailable: () => laterRouterAvailable(ordered.indexOf(candidate)) });
    const inherited = { requestInjection: ctx.requestInjection, optimizerStats: ctx.optimizerStats };
    try {
      // Its own injection and statistics are merged with the orchestrator's after its preprocess; the
      // injection is applied once more, to the candidate's request.
      delete view.requestInjection;
      delete view.optimizerStats;
      view.requestInjectionApplied = false;
      view.phase = 'request.preprocess';
      await pipeline.runPhase('request.preprocess', view);
      const injection = joinInjections(inherited.requestInjection, view.requestInjection);
      if (injection !== undefined) view.requestInjection = injection;
      else delete view.requestInjection;
      const stats = [...(inherited.optimizerStats ?? []), ...(view.optimizerStats ?? [])];
      if (stats.length > 0) view.optimizerStats = stats;
      else delete view.optimizerStats;

      if (!ctx.result) {
        view.phase = 'routing.prepare';
        await pipeline.runPhase('routing.prepare', view);
      }
      if (!ctx.result) {
        view.phase = 'routing.execute';
        await pipeline.runPhase('routing.execute', view);
      }
    } catch {
      // Never let one candidate Router's failure (e.g. its own no_models_available) reach
      // the client unhandled — same "skip, try next" contract as every other candidate fault.
      delete ctx.result;
      restoreCandidateState(ctx, saved);
      return false;
    } finally {
      if (phaseBefore !== undefined) ctx.phase = phaseBefore;
      else delete ctx.phase;
    }

    if (ctx.result?.kind === 'block') {
      // A guardrail rule of the candidate blocked the request, or its model refused it with "switch model on
      // moderation refusal" off (ROUT-947): that answer is final, the next candidate would get the same prompt.
      if ((ctx.blockedBy && ctx.blockedBy !== 'budget') || ctx.refusalFinal) return true;
      // The candidate Router exhausted its own models, or its guardrail judge was over its limit: a per-candidate
      // failure from the Orchestrator's point of view, not a response to return. Try the next candidate.
      if (ctx.privacyBlocked) refusedForPrivacy++;
      delete ctx.result;
      restoreCandidateState(ctx, saved);
      return false;
    }
    if (ctx.result === undefined) {
      restoreCandidateState(ctx, saved);
      return false;
    }
    delivered.candidate = view.router;
    // An earlier child's refusal (paused, no model) is not this request's outcome: no usage error row for it.
    delete ctx.noModelsError;
    delete ctx.noModelsStatus;
    return true; // success: json / stream / passthrough, byte-identical (AC2)
  }, () => {
    if (attempted > 0 && refusedForPrivacy === attempted) {
      ctx.result = { kind: 'block', ...privacyRefusal(ctx.protocol === 'anthropic' ? 'anthropic' : 'openai', 'orchestrator') };
      return;
    }
    setOrchestratorExhausted(ctx);
  }, { presorted: true }); // `ordered` is already quality-ranked — don't let the loop re-sort by raw weight

  // ROUT-944: the answer goes back through the response rules of the candidate that gave it, then runProxy runs
  // the Orchestrator's own. A block by a candidate's response rule is final, as on the request side.
  if (delivered.candidate && ctx.result && ctx.result.kind !== 'block') await runCandidateResponse(ctx, delivered.candidate, pipeline);
}
