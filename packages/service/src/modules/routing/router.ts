import { DEFAULT_RANKING_ALGORITHM, inertiaModeOf, quotaModelReason, activeCompactor, callConfigInactiveReason, isDecisionModel, isEmbeddingModel, servingKind, PASSTHROUGH_MODEL_ID, type AuxiliaryKind, type ChatCompletionRequest, type FallbackStrategyType, type ModelConfig, type RouterConfig, type RouterToken, type ResilienceStore, type RankingAlgorithmId, type RoutingCandidate, type RoutingProfile, type PrivacyRequirements, type PrivacyReason } from '@routerly/shared';
import { getTraceAuxiliary } from '../trace/store.js';
import { listEffectiveModels, listEffectiveModelsIncludingDisabled } from '../provider/list-effective.js';
import { readConfig } from '../config/loader.js';
import { applyPromotionGuard, COSTLIER_EXCLUDED, promotionGuardApplies, routerChatModels } from './promotion-guard.js';
import { isAllowed, getViolatedLimits } from '../budget/budget.js';
import { LimitsExceededError, limitNames } from './limit-block.js';
import type { LimitSnapshot } from '../budget/budget.js';
import { filterAvailable, isDeclaredPause, type ResilienceExclusion } from '../resilience/filter.js';
import { RoutingExhaustedError } from './exhausted.js';
import { ProviderLimitPausedError, retryAfterSeconds, type PausedCandidate } from '../resilience/provider-pause.js';
import type { CandidateModel } from './policies/types.js';
import { contextPolicy } from './policies/context.js';
import { cheapestPolicy } from './policies/cheapest.js';
import { healthPolicy } from './policies/health.js';
import { performancePolicy } from './policies/performance.js';
import { llmPolicy } from './policies/llm.js';
import { capabilityPolicy } from './policies/capability.js';
import { rateLimitPolicy } from './policies/rate-limit.js';
import { fairnessPolicy } from './policies/fairness.js';
import { budgetRemainingPolicy } from './policies/budget-remaining.js';
import { windowPacingPolicy } from './policies/window-pacing.js';
import { quotaThrottlePolicy } from './policies/quota-throttle.js';
import { inertiaPolicy, inertiaSettings, markTurnForInertia } from './policies/inertia.js';
import { semanticIntentPolicy } from './policies/semantic-intent.js';
import { modelPreferencePolicy } from './policies/model-preference.js';
import { quotaFirstPolicy } from './policies/quota-first.js';
import { quotaReservePolicy } from './policies/quota-reserve.js';
import { quotaChoiceEntry } from './quota-choice.js';
import { decisionPolicy } from './policies/decision.js';
import { POLICY_KIND, type PolicyFn, type PolicyOutput, type PolicyRoutingEntry } from './policies/types.js';
import { conversationTurnOf } from './conversationCache.js';
import { startAffinity, type AffinityStart } from './cache-affinity.js';
import type { TraceEntry } from '@routerly/shared';
import type { TracePanel } from '../trace/store.js';
import { CUSTOM_PROFILE_ID, resolveRoutingProfile } from './profiles/store.js';
import { evaluatePrivacy, isActive, mergeRequirements } from './privacy.js';
import { matchClientModel } from './client-model.js';
import { auxiliaryRuleOf } from './auxiliary-request.js';
import { RANKING_MAP, resolveRankingAlgorithm, weightedPolicyMean } from './ranking/index.js';
import { recallToolLoopRound, toolLoopState, toolLoopTask, type RememberedRound, type ToolLoopState } from './routingMemoryStore.js';
import { callConfigTraceDetails, decideCallTier, pickCallConfig, withTaskEffort, type CallDecision } from './call-config.js';
import { decideCallConfig } from './call-config-policies.js';

/** Extra fields a policy puts on a routing entry that the trace shows as they are (decision: score, confidence; quota-reserve: source, stale, window, extra cost; quota-first: quota_state, remaining, limit, resetsAt). */
const POLICY_EXTRA_KEYS = ['quota_source', 'stale', 'window', 'remainingPercent', 'reservePercent', 'priority', 'demoted', 'quotaCostPerMillion', 'payPerUseCostPerMillion', 'extraCostPerMillion', 'quota_state', 'remaining', 'limit', 'resetsAt', 'score', 'confidence'] as const;
function policyExtras(e: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(POLICY_EXTRA_KEYS.filter(k => k in e).map(k => [k, e[k]]));
}

function te(panel: TracePanel, message: string, details: Record<string, unknown>): TraceEntry {
  return { panel, message, details };
}

export interface RouteResult {
  models: RoutingCandidate[];
  trace: TraceEntry[];
  /** Fallback strategy of the resolved routing profile. */
  fallbackStrategy?: FallbackStrategyType;
  /** Present only when the resolved call configuration is enabled. */
  callDecision?: CallDecision;
  /** Candidates the resilience pre-filter removed (cooldown or lockout) before scoring; read by the exhaustion decision. */
  resilienceExcluded?: ResilienceExclusion[];
  /** Set when a tool-loop round was pinned to the model remembered for its turn (keepModelInToolLoop). */
  pinnedModel?: string;
}

/** Tool-loop input of one request: the precomputed state and the round remembered for its turn. */
interface LoopPin {
  continuation: boolean;
  /** Fingerprint of the task; absent when the request has no turn key (no anchor), so nothing can be remembered. */
  task?: string;
  remembered?: RememberedRound;
}

type Logger = {
  info: (obj: object, msg?: string) => void;
  warn: (obj: object, msg?: string) => void;
  error: (obj: object, msg?: string) => void;
};

const POLICY_MAP: Record<string, PolicyFn> = {
  context: contextPolicy,
  cheapest: cheapestPolicy,
  health: healthPolicy,
  performance: performancePolicy,
  llm: llmPolicy,
  capability: capabilityPolicy,
  'rate-limit': rateLimitPolicy,
  fairness: fairnessPolicy,
  'budget-remaining': budgetRemainingPolicy,
  'window-pacing': windowPacingPolicy,
  'quota-throttle': quotaThrottlePolicy,
  'semantic-intent': semanticIntentPolicy,
  'model-preference': modelPreferencePolicy,
  'quota-first': quotaFirstPolicy,
  'quota-reserve': quotaReservePolicy,
  decision: decisionPolicy,
  inertia: inertiaPolicy,
};

/**
 * Result of the pre-selector scoring pipeline, extracted from routeRequest so the
 * simulate endpoint can reuse the exact same policy scoring without forwarding. When
 * `bypass` is set, only one valid candidate existed and scoring never ran: the caller
 * must return `bypass` verbatim (all other fields are placeholder empties in that case).
 */
export interface ScoringResult {
  scoringCandidates: CandidateModel[];
  rankingAlgorithm: RankingAlgorithmId;
  successfulResults: { type: string; weight: number; routing: { model: string; point: number; priceUnknown?: boolean; detail?: Record<string, string | number | boolean> }[]; unscored?: { model: string; reason: string }[] }[];
  scoringIds: Set<string>;
  policyExcludes: Set<string>;
  /** Candidates moved last by policies (model id -> policy types); never removed, excludes win. */
  demoteReasons: Map<string, string[]>;
  excludeReasons: Map<string, string[]>;
  failedPolicies: { type: string; error: string | undefined }[];
  /** Prefix trace: promotion guard?, privacy?, resilience?, intake, policies, profile, per-policy results (matches routeRequest's returned trace before recap/result). */
  trace: TraceEntry[];
  bypass?: RouteResult;
  /** Candidates the resilience pre-filter removed (see RouteResult.resilienceExcluded). */
  resilienceExcluded: ResilienceExclusion[];
  /** Candidates valid for this request and the ids the client named: what `router:quota-selected` is told from (ROUT-1049). */
  choice: { candidates: CandidateModel[]; namedIds: string[] };
  /** `inertia` in `always` mode held this model: it goes first and no model decided the order (ROUT-1214). */
  heldModel?: string;
  /** Accessory request under the router's rule, ordered by the router itself (no preferred model served): the fields of the `auxiliary_request` note of `router:result` (ROUT-1221). */
  auxiliaryResult?: Record<string, unknown>;
}

/**
 * Hard excludes of the policies' results (phase 1). Yielding excludes (ROUT-895) apply only while some candidate survives them;
 * otherwise they are ignored, said in the trace (and streamed when `emit` is given).
 */
function collectExcludes(
  results: { type: string; excludes: string[]; yielding: boolean }[],
  valid: CandidateModel[],
  emit?: (entry: TraceEntry) => void,
): { policyExcludes: Set<string>; excludeReasons: Map<string, string[]>; yieldEntries: TraceEntry[] } {
  const policyExcludes = new Set<string>();
  const excludeReasons = new Map<string, string[]>();
  const addExcludes = (type: string, ids: string[]): void => {
    for (const id of ids) {
      policyExcludes.add(id);
      if (!excludeReasons.has(id)) excludeReasons.set(id, []);
      excludeReasons.get(id)!.push(type);
    }
  };
  for (const r of results) if (!r.yielding) addExcludes(r.type, r.excludes);
  const yieldEntries: TraceEntry[] = [];
  for (const r of results) {
    if (!r.yielding || r.excludes.length === 0) continue;
    if (valid.some(c => !policyExcludes.has(c.model.id) && !r.excludes.includes(c.model.id))) {
      addExcludes(r.type, r.excludes);
      continue;
    }
    const entry = te('router-response', 'router:excludes-ignored', { policy: r.type, models: r.excludes, reason: 'would_exclude_all' });
    yieldEntries.push(entry);
    emit?.(entry);
  }
  return { policyExcludes, excludeReasons, yieldEntries };
}

export async function scoreCandidates(
  request: ChatCompletionRequest,
  router: RouterConfig,
  profile: RoutingProfile,
  log?: Logger,
  emit?: (entry: TraceEntry) => void,
  token?: RouterToken,
  traceId?: string,
  conversationId?: string,
  store?: ResilienceStore,
  privacyExtra?: PrivacyRequirements,
  loop?: LoopPin,
  auxiliaryOverride?: AuxiliaryKind,
): Promise<ScoringResult> {
  // One instant for the whole ranking (ROUT-1323): a request never changes price window halfway.
  const at = new Date();
  const enabledPolicies = profile.policies.filter(p => p.enabled);
  const auxiliary = auxiliaryOverride ?? (traceId ? getTraceAuxiliary(traceId) : undefined);
  // The router's rule for accessory requests (ROUT-1221): no model decides, the router's preferred models serve first.
  const rule = auxiliaryRuleOf(router, auxiliary);
  // Without a preferred model to serve, only the policies that answer from local data order the targets; the positional weights are those of that list.
  const scoringPolicies = rule ? enabledPolicies.filter(p => POLICY_KIND[p.type as keyof typeof POLICY_KIND] === 'local') : enabledPolicies;

  // Peso posizionale per rank: la policy in posizione 1 vale N volte,
  // l'ultima vale 1. Formula: weight = total - idx (rank decrescente).
  // Nessuna costante hardcoded: il rapporto max:min cresce con N,
  // riflettendo naturalmente l'intenzione dell'utente nell'ordinarle.
  // Con 1 policy: weight=1. Con 3: 3,2,1. Con 5: 5,4,3,2,1.
  const inertiaPolicyEntry = enabledPolicies.find(p => p.type === 'inertia');
  const total = scoringPolicies.length;
  const policiesWithWeight = scoringPolicies.map((p, idx) => ({
    position: idx + 1,
    type: p.type,
    weight: total - idx,
    config: p.config,
  }));

  // Carica i ModelConfig completi per i modelli associati al progetto
  // routing must only consider models on enabled connections
  const allModels: ModelConfig[] = await listEffectiveModels();
  const missingModelIds: string[] = [];
  const decisionModelIds: string[] = [];
  const embeddingModelIds: string[] = [];
  let candidates: CandidateModel[] = router.models
    .filter(ref => ref.modelId !== PASSTHROUGH_MODEL_ID)
    .map(ref => {
      const model = allModels.find(m => m.id === ref.modelId);
      if (!model) {
        missingModelIds.push(ref.modelId);
        return null;
      }
      // A decision model answers predefined questions and cannot serve chat.
      if (isDecisionModel(model)) {
        decisionModelIds.push(ref.modelId);
        return null;
      }
      // An embedding model is kept in the router for /v1/embeddings clients: it never serves chat.
      if (isEmbeddingModel(model)) {
        embeddingModelIds.push(ref.modelId);
        return null;
      }
      return { model, ...(ref.prompt !== undefined ? { prompt: ref.prompt } : {}), ...(ref.thresholds !== undefined ? { thresholds: ref.thresholds } : {}) };
    })
    .filter((m): m is NonNullable<typeof m> => m !== null);

  if (missingModelIds.length > 0) {
    log?.warn(
      { routerId: router.id, missingModelIds },
      'routing: router references models not found in registry',
    );
  }

  if (decisionModelIds.length > 0) {
    log?.warn({ routerId: router.id, decisionModelIds }, 'routing: router references decision models, skipped');
  }

  if (candidates.length === 0 && embeddingModelIds.length > 0) {
    throw new Error(`no_models_available: router has only embedding models (${embeddingModelIds.join(', ')}); add a chat model to serve chat requests`);
  }

  if (candidates.length === 0) {
    // Message prefix `no_models_available` is pattern-matched by routing/index.ts's
    // passthrough fallback branch — reword it there too, or the fallback stops firing.
    throw new Error(`no_models_available: router has no resolvable models (referenced: [${router.models.map(m => m.modelId).join(', ')}])`);
  }

  // ── Modello richiesto (model-preference required) ────────────────────────
  // Opt-in della policy model-preference abilitata con config.required: il nome scelto dal client (picker)
  // e' servito cosi' com'e', senza lasciare la scelta alle policy. Un nome che non e' un modello del router e' un errore.
  // Message prefix `model_not_available` is pattern-matched by routing/index.ts.
  // The name may be the upstream name of a candidate (`claude-sonnet-5-5` for `anthropic-oauth/claude-sonnet-5-5`):
  // the same resolver as model-preference (ROUT-1029). Its ids go to the intake trace, before limits and privacy.
  const clientModelNamed = !!request.model && request.model !== 'routerly/ada';
  const clientModelIds = clientModelNamed
    ? matchClientModel(request.model, candidates).map(c => c.model.id)
    : undefined;
  // An accessory request under the rule never fails for a model the router does not have (ROUT-1221).
  const clientModelRequired = !rule && enabledPolicies.some(p => p.type === 'model-preference' && p.config?.required === true)
    && router.kind !== 'passthrough' && clientModelNamed;
  if (clientModelRequired) {
    const wanted = matchClientModel(request.model, candidates);
    if (wanted.length === 0) throw new Error(`model_not_available: ${request.model}`);
    candidates = wanted;
  }

  // ── Accessory requests: the preferred models (ROUT-1221) ─────────────────
  // The dedicated models (in order), then the model the client named resolved on the targets. A dedicated model need not be a
  // target: it joins the pool here and goes through the same filters as the targets below. Why one is left out is kept for the trace.
  const targetIds = new Set(candidates.map(c => c.model.id));
  const preferredIds: string[] = [];
  const notValid: Array<{ model: string; reason: string }> = [];
  if (rule) {
    const dedicated = rule.serveWith === 'models' ? [...new Set(rule.modelIds ?? [])] : [];
    const named = clientModelNamed ? matchClientModel(request.model, candidates).map(c => c.model.id) : [];
    preferredIds.push(...new Set([...dedicated, ...named]));
    for (const id of dedicated) {
      if (targetIds.has(id)) continue;
      const model = allModels.find(m => m.id === id);
      if (!model) notValid.push({ model: id, reason: 'unavailable' });
      else if (servingKind(model) !== 'chat') notValid.push({ model: id, reason: 'not_chat' });
      else candidates = [...candidates, { model }];
    }
  }

  // ── No promotion beyond the requested model (ROUT-1067) ──────────────────
  // Before every other filter, so no later step (policies, ranking, reserves, a resilience fallback)
  // can bring a costlier model back.
  let guardTraceEntry: TraceEntry | undefined;
  // Suffix of the refusals below when the rule had removed candidates, so the caller can say so.
  let guardSuffix = '';
  if (promotionGuardApplies(router, request.model)) {
    // A requested model that is switched off still sets the ceiling, or switching it off would open the promotion.
    const pool = missingModelIds.length > 0 ? await listEffectiveModelsIncludingDisabled() : allModels;
    const guard = applyPromotionGuard(request.model, routerChatModels(router, pool), candidates, at);
    candidates = guard.candidates;
    if (guard.trace) {
      guardTraceEntry = te('router-request', 'router:promotion-guard', { ...guard.trace });
      emit?.(guardTraceEntry);
      if (guard.trace.excluded.length > 0) guardSuffix = `: ${COSTLIER_EXCLUDED}`;
    }
    // Message prefix `no_models_available` is pattern-matched by routing/index.ts.
    if (candidates.length === 0) throw new Error(`no_models_available: ${COSTLIER_EXCLUDED}`);
  }

  // ── Pre-filtro privacy ───────────────────────────────────────────────────
  // Esclude i candidati la cui privacy dichiarata non soddisfa i requisiti effettivi
  // (router + profilo routing + orchestrator). Nessun requisito attivo: nessun effetto, nessuna trace.
  let privacyTraceEntry: TraceEntry | undefined;
  const privacyExcludedIds = new Set<string>();
  const privacyRequirements = mergeRequirements(router.privacyRequirements, profile.privacyRequirements, privacyExtra);
  if (isActive(privacyRequirements)) {
    const now = Date.now();
    const excluded: Array<{ model: string; reasons: PrivacyReason[] }> = [];
    candidates = candidates.filter((c) => {
      const { eligible, reasons } = evaluatePrivacy(c.model.effectivePrivacy, privacyRequirements, now);
      if (!eligible) { excluded.push({ model: c.model.id, reasons }); privacyExcludedIds.add(c.model.id); }
      return eligible;
    });
    privacyTraceEntry = te('router-request', 'router:privacy', {
      requirements: privacyRequirements,
      eligible: candidates.map((c) => c.model.id),
      excluded,
    });
    emit?.(privacyTraceEntry);
    if (candidates.length === 0) {
      // Not in routing/index.ts's NO_ELIGIBLE_CANDIDATE_PREFIXES on purpose: a privacy refusal
      // must never fall back to a passthrough raw-forward.
      throw new Error(`no_privacy_eligible_models: no destination of router ${router.id} satisfies its privacy requirements`);
    }
  }

  // ── Pre-filtro resilienza ────────────────────────────────────────────────
  // Esclude i candidati il cui circuito provider/connection/model è aperto,
  // in cooldown o in lockout, prima ancora del controllo limiti. store è
  // opzionale (container-resolved un livello sopra): se assente, nessun filtro.
  let resilienceTraceEntry: TraceEntry | undefined;
  let resilienceExcluded: ResilienceExclusion[] = [];
  if (store) {
    const { available, excluded } = filterAvailable(candidates, store);
    const before = candidates;
    candidates = available;
    resilienceExcluded = excluded;
    if (excluded.length > 0) {
      resilienceTraceEntry = te('router-request', 'resilience:excluded', { excluded });
      emit?.(resilienceTraceEntry);
    }
    // Every candidate is paused by a limit its provider declared (no last resort for those, ROUT-1089): nothing is called.
    if (candidates.length === 0 && excluded.length > 0 && excluded.every(isDeclaredPause)) {
      const connections = await readConfig('connections');
      const paused: PausedCandidate[] = excluded.map(e => {
        const model = before.find(c => c.model.id === e.modelId)?.model;
        const connectionId = (model as { connectionId?: string } | undefined)?.connectionId;
        return {
          modelId: e.modelId,
          connection: connections.find(x => x.id === connectionId)?.label ?? connectionId ?? model?.provider ?? e.modelId,
          until: e.until!,
          ...(e.limit?.window ? { window: e.limit.window } : {}),
          origin: e.limit!.origin!,
        };
      });
      const error = new ProviderLimitPausedError(paused);
      emit?.(te('router-response', 'resilience:exhausted', { code: 'provider_limit_paused', paused, retryAfter: retryAfterSeconds(paused), message: error.message.slice('provider_limit_paused: '.length) }));
      throw error;
    }
  }

  // ── Pre-filtro limiti ────────────────────────────────────────────────────
  // Esclude i modelli che hanno già superato uno o più limiti prima di
  // coinvolgere qualunque policy, così alle policy arrivano solo candidati
  // ancora validi.
  type LimitExclusion = { modelId: string; violated: LimitSnapshot[] };
  const excludedByLimits: LimitExclusion[] = [];
  let validCandidates: CandidateModel[] = [];

  // Outcomes are collected by index and folded in candidate order, so the order
  // declared in the router never depends on which limit check finishes first.
  const limitOutcomes = await Promise.all(
    candidates.map(async (c) => {
      const allowed = await isAllowed(c.model, router, token);
      if (allowed) return { c, violated: null as LimitSnapshot[] | null };
      return { c, violated: await getViolatedLimits(c.model, router, token) };
    }),
  );
  for (const o of limitOutcomes) {
    if (o.violated) excludedByLimits.push({ modelId: o.c.model.id, violated: o.violated });
    else validCandidates.push(o.c);
  }

  if (excludedByLimits.length > 0) {
    for (const exc of excludedByLimits) {
      log?.info(
        {
          modelId: exc.modelId,
          violated: exc.violated.map(v => ({
            metric: v.metric,
            window: v.window,
            limit: v.value,
            current: v.current,
            remaining: v.remaining,
            ...(v.group ? { group: v.group } : {}),
          })),
        },
        'routing: model excluded — limit exceeded',
      );
    }
  }

  // ── Emit intake subito ────────────────────────────────────────────────────
  const intakeEntry = te('router-request', 'router:intake', {
    model: request.model,
    ...(clientModelIds ? { resolvedModels: clientModelIds } : {}),
    messageCount: request.messages?.length ?? 0,
    routerId: router.id,
    ...(excludedByLimits.length > 0
      ? {
          excludedByLimits: excludedByLimits.map(e => ({
            model: e.modelId,
            violated: e.violated.map(v => ({
              metric: v.metric,
              window: v.window,
              limit: v.value,
              current: v.current,
              remaining: v.remaining,
              ...limitNames(v),
            })),
          })),
        }
      : {}),
  });
  emit?.(intakeEntry);

  // ── Accessory requests: who serves (ROUT-1221) ───────────────────────────
  // The first preferred model that is valid and not demoted by resilience (an open circuit) serves, without scoring;
  // the other preferred models and then the targets are its reserves. None: the targets alone, ordered by the local policies.
  let auxServed: CandidateModel | undefined;
  let auxEntry: TraceEntry | undefined;
  let auxResult: Record<string, unknown> | undefined;
  if (rule && auxiliary) {
    const costlier = new Set(((guardTraceEntry?.details?.['excluded'] ?? []) as Array<{ model: string }>).map(e => e.model));
    for (const id of preferredIds) {
      if (notValid.some(n => n.model === id)) continue; // already said: not in the registry, not a chat model
      const found = validCandidates.find(c => c.model.id === id);
      if (found?.resilienceDemoted) notValid.push({ model: id, reason: 'resilience' });
      else if (!found) {
        notValid.push({ model: id, reason: costlier.has(id) ? 'costlier' : privacyExcludedIds.has(id) ? 'privacy' : resilienceExcluded.some(e => e.modelId === id) ? 'resilience' : excludedByLimits.some(e => e.modelId === id) ? 'limit' : 'unavailable' });
      }
    }
    auxServed = preferredIds.map(id => validCandidates.find(c => c.model.id === id)).find(c => c !== undefined && !c.resilienceDemoted);
    const mode = rule.serveWith ?? 'client-model';
    auxEntry = te('router-request', 'router:auxiliary', {
      kind: auxiliary,
      mode,
      preferred: preferredIds,
      ...(auxServed ? { first: auxServed.model.id } : { reason: preferredIds.length === 0 ? 'no_match' : 'not_valid' }),
      ...(notValid.length > 0 ? { notValid } : {}),
    });
    emit?.(auxEntry);
    const dedicated = mode === 'models' ? (rule.modelIds ?? []) : [];
    auxResult = { note: 'auxiliary_request', auxiliary, mode, served: auxServed ? (dedicated.includes(auxServed.model.id) ? 'dedicated' : 'client') : 'router' };
    // Nothing preferred serves: only the targets are ordered, the models that joined the pool for this request leave it.
    if (!auxServed) validCandidates = validCandidates.filter(c => targetIds.has(c.model.id));
  }

  // After the intake entry, so the trace of a refused request still says which limit
  // (and which spend group) excluded every model.
  if (validCandidates.length === 0) {
    // Message `all_models_limits_exceeded` (set by LimitsExceededError) is pattern-matched by routing/index.ts's
    // passthrough fallback branch — reword it there too, or the fallback stops firing.
    // A limit that names no model (router, token, global) is the candidate's own.
    throw new LimitsExceededError(guardSuffix, excludedByLimits.flatMap(e => {
      const name = candidates.find(c => c.model.id === e.modelId)!.model.name;
      return e.violated.map(v => v.level || v.group ? v : { ...v, model: name });
    }));
  }

  // ── Loop di tool call (keepModelInToolLoop) ──────────────────────────────
  // Il client rimanda i risultati del tool: serve il modello scelto al primo round, senza scoring.
  // Il modello ricordato resta soggetto a privacy/resilienza/limiti (e' tra i validCandidates);
  // gli altri restano come fallback. Nessun modello ricordato o non piu' valido: scoring normale.
  let pinned: CandidateModel | undefined;
  if (router.keepModelInToolLoop && router.kind !== 'passthrough' && !rule && loop?.continuation) {
    const remembered = loop.remembered;
    // A remembered model whose connection breaker is open (ROUT-985) is not kept: normal routing sends it last.
    const found = remembered ? validCandidates.find(c => c.model.id === remembered.model) : undefined;
    pinned = found && !found.resilienceDemoted ? found : undefined;
    if (!pinned) {
      // Released: the next scoring is the normal one. The trace says why the turn lost its model.
      const reason = !loop.task ? 'no_anchor' : !remembered ? 'no_memory' : 'not_eligible';
      emit?.(te('router-response', 'router:tool-loop', { note: 'released', reason, ...(loop.task ? { task: loop.task } : {}), ...(remembered ? { model: remembered.model } : {}) }));
    }
  }

  // ── inertia, modalita' always (ROUT-1214) ────────────────────────────────
  // Il modello che ha servito la conversazione resta tale finche' puo' servirla: i filtri qui sopra (privacy, resilienza, limiti) hanno
  // gia' deciso se e' ancora candidato. Tool loop pinned e `required` hanno la precedenza (nessuna traccia di affinita').
  const inertiaConfig = inertiaPolicyEntry?.config;
  const affinityEntries: TraceEntry[] = [];
  let affinity: AffinityStart | undefined;
  let affinityTurn: ReturnType<typeof conversationTurnOf>;
  if (inertiaModeOf(inertiaConfig) === 'always' && router.kind !== 'passthrough' && !clientModelRequired && !pinned && !rule) {
    affinityTurn = conversationTurnOf(request, router.id, token?.id, conversationId);
    if (affinityTurn) markTurnForInertia(affinityTurn, inertiaSettings(inertiaConfig));
    affinity = startAffinity({
      turn: affinityTurn,
      valid: validCandidates,
      limited: new Set(excludedByLimits.map(e => e.modelId)),
      privacy: privacyExcludedIds,
      resilience: new Set(resilienceExcluded.map(e => e.modelId)),
      ...(enabledPolicies.some(p => p.type === 'model-preference') && clientModelIds ? { clientChoice: clientModelIds } : {}),
    });
    if (affinity.state === 'holding') {
      if (affinityTurn) affinityTurn.pin = { held: affinity.held };
    } else {
      const entry = te('router-response', 'router:cache-affinity', affinity.state === 'released'
        ? { note: 'released', reason: affinity.reason, model: affinity.held }
        : { note: 'not_applied', reason: affinity.reason });
      if (affinity.state === 'released' && affinityTurn) affinityTurn.pin = { held: affinity.held, released: affinity.reason };
      affinityEntries.push(entry);
      emit?.(entry);
    }
  }

  // ── Bypass diretto se rimane un solo candidato valido ────────────────────
  // Modello imposto dalla policy: nessuna policy gira, la trace dice perche'.
  // No local policy to order the targets of an accessory request: they stay in the order the router declares them.
  const auxDeclaredOrder = rule !== undefined && !auxServed && scoringPolicies.length === 0;
  if (clientModelRequired || pinned || auxServed || auxDeclaredOrder || validCandidates.length === 1) {
    // A connection whose breaker is open goes last here too (ROUT-985), in declared order within each group:
    // with `required` and two connections of the named model, the healthy one answers first.
    const demoted = validCandidates.filter(c => c.resilienceDemoted);
    // Accessory request served by a preferred model: the preferred ones first (in order), then the targets in declared order,
    // the models with an open circuit last (the preferred ones before the others).
    const isPreferred = (c: CandidateModel): boolean => preferredIds.includes(c.model.id);
    const preferredFirst = (list: CandidateModel[]): CandidateModel[] => [...preferredIds.flatMap(id => list.filter(c => c.model.id === id)), ...list.filter(c => !isPreferred(c))];
    const ordered = auxServed
      ? [...preferredFirst(validCandidates.filter(c => !c.resilienceDemoted)), ...preferredFirst(demoted)]
      : [...validCandidates.filter(c => !c.resilienceDemoted), ...demoted];
    let demotesEntry: TraceEntry | undefined;
    if (demoted.length > 0) {
      const demotedReasons = Object.fromEntries(demoted.map(c => [c.model.id, ['resilience']]));
      log?.info({ demoted: demotedReasons }, 'routing: models demoted by policies');
      demotesEntry = te('router-response', 'router:demotes', { demoted: demotedReasons });
      emit?.(demotesEntry);
    }
    const only = pinned ?? auxServed ?? ordered[0]!;
    log?.info(
      { modelId: only.model.id, totalCandidates: candidates.length },
      'routing: single valid model — bypassing policies, forwarding directly',
    );
    const singleResult: RoutingCandidate = { model: only.model.id, weight: 1, ...(only.prompt ? { prompt: only.prompt } : {}) };
    // A pinned tool loop keeps the others as fallback. `required` keeps the other connections that serve the
    // same requested model, in the router's declared order (ROUT-1029): another model is never a fallback.
    const fallbacks: RoutingCandidate[] = pinned || clientModelRequired || auxServed || auxDeclaredOrder
      ? ordered.filter(c => c !== only).map(c => ({ model: c.model.id, weight: 0.5, ...(c.prompt ? { prompt: c.prompt } : {}) }))
      : [];
    // `always` holding the only valid model: the trace says it is kept, as it does when policies run (ROUT-1214).
    const heldInBypass = affinity?.state === 'holding' && !clientModelRequired && !pinned && only.model.id === affinity.held;
    if (heldInBypass) {
      const entry = te('router-response', 'router:cache-affinity', { note: 'kept', model: only.model.id, skippedPolicies: enabledPolicies.filter(p => POLICY_KIND[p.type as keyof typeof POLICY_KIND] === 'remote').map(p => p.type) });
      affinityEntries.push(entry);
      emit?.(entry);
    }
    const bypassEntry = te('router-response', 'router:result', {
      final: [singleResult, ...fallbacks].map(r => ({ model: r.model, weight: r.weight, hasPrompt: !!r.prompt })),
      note: auxResult ? 'auxiliary_request' : clientModelRequired ? 'client_model_required' : pinned ? 'tool_loop_model_kept' : heldInBypass ? 'cache_affinity_kept' : 'single_candidate_bypass',
      ...(pinned && !clientModelRequired && loop?.task ? { task: loop.task } : {}),
      ...(auxResult ? { auxiliary: auxResult['auxiliary'], mode: auxResult['mode'], served: auxResult['served'] } : {}),
    });
    emit?.(bypassEntry);
    const bypass: RouteResult = {
      models: [singleResult, ...fallbacks],
      trace: [...(guardTraceEntry ? [guardTraceEntry] : []), ...(privacyTraceEntry ? [privacyTraceEntry] : []), ...(resilienceTraceEntry ? [resilienceTraceEntry] : []), intakeEntry, ...(auxEntry ? [auxEntry] : []), ...affinityEntries, ...(demotesEntry ? [demotesEntry] : []), bypassEntry],
      ...(pinned ? { pinnedModel: pinned.model.id } : {}),
    };
    return {
      scoringCandidates: [],
      rankingAlgorithm: DEFAULT_RANKING_ALGORITHM,
      successfulResults: [],
      scoringIds: new Set(),
      policyExcludes: new Set(),
      demoteReasons: new Map(),
      excludeReasons: new Map(),
      failedPolicies: [],
      trace: bypass.trace,
      bypass,
      resilienceExcluded,
      choice: { candidates: validCandidates, namedIds: clientModelIds ?? [] },
    };
  }

  // ── Emit policy config subito dopo ───────────────────────────────────────
  // Redact sensitive fields (API keys, tokens, secrets) from the trace.
  // A plural "...Tokens" key is a numeric setting (e.g. inertia fullStrengthTokens), not a credential.
  const redactConfig = (cfg: unknown): unknown => {
    if (!cfg || typeof cfg !== 'object') return cfg;
    if (Array.isArray(cfg)) return cfg.map(redactConfig);
    return Object.fromEntries(
      Object.entries(cfg as Record<string, unknown>).map(([k, v]) => {
        if (/key|secret|token(?!s$)|password/i.test(k)) return [k, '***'];
        if (v && typeof v === 'object') return [k, redactConfig(v)];
        return [k, v];
      }),
    );
  };
  const policiesEntry = te('router-request', 'router:policies', {
    policies: policiesWithWeight.map(({ type, weight, config }) => ({ type, weight, config: redactConfig(config) })),
    candidates: validCandidates.map(c => c.model.id),
  });
  emit?.(policiesEntry);

  // The ranking with a decision model asks a model: an accessory request under the rule is ranked by the default algorithm.
  const rankingAlgorithm = rule ? DEFAULT_RANKING_ALGORITHM : resolveRankingAlgorithm(profile.rankingAlgorithm, log);
  const profileEntry = te('router-request', 'router:profile', {
    profileId: profile.id,
    selector: profile.selector,
    fallbackStrategy: profile.fallbackStrategy,
    rankingAlgorithm,
  });
  emit?.(profileEntry);

  // The context policy keeps an over-window model alive only if the router compactor can act at all.
  const compactor = activeCompactor(router.compactor);
  const compactorActive = compactor !== undefined && compactor.mode !== 'never' && compactor.policies.some(p => p.enabled)
    // The compactor does not act on an accessory request under the rule (ROUT-1221): no model is kept alive on its account.
    && !rule;

  // The decision and llm policies' own entries (calls, outcome, abstention reason, attempts of the reserves) also go in the
  // returned trace, so route preview and simulation show them, not only the live stream of a real request (ROUT-1118).
  // The returned trace never passes through publishTrace, the only place the content opt-in is applied: the text of
  // the routing calls (system prompt, candidate guide, the user's messages) is dropped here, while the live stream
  // gets the whole entry and keeps honouring the router's opt-in.
  const decisionEntries: TraceEntry[] = [];
  const emitDecision = (entry: TraceEntry): void => {
    const { content: _content, ...metadata } = entry;
    decisionEntries.push(metadata);
    emit?.(entry);
  };

  // ── Esegue le policy in parallelo ─────────────────────────────────────────
  type PolicyRun = Awaited<ReturnType<typeof runPolicy>>;
  const runPolicy = async ({ type, weight, config }: (typeof policiesWithWeight)[number]) => {
      const fn = POLICY_MAP[type];
      if (!fn) {
        log?.info({ type }, 'routing: unknown policy type, skipping');
        return { type, weight, routing: [] as PolicyRoutingEntry[], excludes: [] as string[], yielding: false, unscored: [] as NonNullable<PolicyOutput['unscored']>, demotes: [] as string[], failed: true, error: 'unknown policy type' };
      }
      try {
        const out = await fn({ request, candidates: validCandidates, config, compactorActive, at, ...(log !== undefined ? { log } : {}), ...(type === 'decision' || type === 'llm' ? { emit: emitDecision } : emit !== undefined ? { emit } : {}), routerId: router.id, ...(token !== undefined ? { token } : {}), ...(traceId !== undefined ? { traceId } : {}), ...(conversationId !== undefined ? { conversationId } : {}), ...(auxiliary ? { auxiliary } : {}), ...(type === 'llm' && inertiaPolicyEntry ? { inertia: { config: inertiaPolicyEntry.config } } : {}), ...(isActive(privacyRequirements) ? { privacy: privacyRequirements } : {}) });
        return { type, weight, routing: out.routing, excludes: out.excludes ?? [], ...(out.excludedUntil ? { excludedUntil: out.excludedUntil } : {}), yielding: out.yieldingExcludes === true, unscored: out.unscored ?? [], demotes: out.demotes ?? [], failed: false, error: undefined as string | undefined };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        log?.info({ type, err: errMsg }, 'routing: policy failed');
        emit?.(te('router-response', `policy:error:${type}`, { type, error: errMsg }));
        return { type, weight, routing: [] as PolicyRoutingEntry[], excludes: [] as string[], yielding: false, unscored: [] as NonNullable<PolicyOutput['unscored']>, demotes: [] as string[], failed: true, error: errMsg };
      }
  };

  // `always` holding a model: only the policies that answer from local data run first. The ones that ask a model run later, and only if the
  // model is released (ROUT-1214); the positional weights are those of the whole list either way.
  const holding = affinity?.state === 'holding' ? affinity : undefined;
  const isRemote = (type: string): boolean => POLICY_KIND[type as keyof typeof POLICY_KIND] === 'remote';
  let policyResults: PolicyRun[] = await Promise.all(policiesWithWeight.filter(p => !holding || !isRemote(p.type)).map(runPolicy));
  let heldRelease: { reason: 'excluded_by_policy' } | { reason: 'demoted'; policies: string[] } | undefined;
  if (holding) {
    const demoters = policyResults.filter(r => r.demotes.includes(holding.held)).map(r => r.type);
    const excluded = collectExcludes(policyResults, validCandidates).policyExcludes.has(holding.held);
    heldRelease = excluded ? { reason: 'excluded_by_policy' } : demoters.length > 0 ? { reason: 'demoted', policies: demoters } : undefined;
    if (heldRelease) {
      const entry = te('router-response', 'router:cache-affinity', { note: 'released', model: holding.held, ...heldRelease });
      affinityEntries.push(entry);
      emit?.(entry);
      if (affinityTurn) affinityTurn.pin = { held: holding.held, released: heldRelease.reason };
      const later = await Promise.all(policiesWithWeight.filter(p => isRemote(p.type)).map(runPolicy));
      policyResults = [...policyResults, ...later].sort((x, y) => y.weight - x.weight);
    } else {
      const entry = te('router-response', 'router:cache-affinity', { note: 'kept', model: holding.held, skippedPolicies: policiesWithWeight.filter(p => isRemote(p.type)).map(p => p.type) });
      affinityEntries.push(entry);
      emit?.(entry);
    }
  }

  // A failed policy is dropped from the scoring (fail-open: the request is still served), but
  // never silently: say it in the trace and the log.
  const failedPolicies = policyResults.filter(r => r.failed);
  if (failedPolicies.length > 0) {
    log?.warn({ failed: failedPolicies.map(r => r.type) }, 'routing: policies failed, selection is not guided by them');
    emit?.(te('router-response', 'router:policies-failed', {
      policies: failedPolicies.map(r => ({ type: r.type, error: r.error })),
      allFailed: failedPolicies.length === policyResults.length,
    }));
  }

  // Emit risultato di ogni policy
  for (const r of policyResults) {
    if (!r.failed) {
      emit?.(te('router-response', `policy:result:${r.type}`, {
        type: r.type,
        weight: r.weight,
        routing: r.routing.map(e => ({
          model: e.model,
          point: typeof e.point === 'number' && !isNaN(e.point) ? e.point : 0.5,
          contribution: +((typeof e.point === 'number' && !isNaN(e.point) ? e.point : 0.5) * r.weight).toFixed(4),
          ...(e.priceUnknown === true ? { priceUnknown: true } : {}),
          ...policyExtras(e),
          ...(e.detail ? { detail: e.detail } : {}),
        })),
        ...(r.unscored.length > 0 ? { unscored: r.unscored } : {}),
        ...(r.excludes.length > 0 ? { excludes: r.excludes } : {}),
        ...(r.demotes.length > 0 ? { demotes: r.demotes } : {}),
      }));
    }
  }

  // ── Fase 1: raccolta esclusioni hard ──────────────────────────────────────
  const { policyExcludes, excludeReasons, yieldEntries } = collectExcludes(policyResults, validCandidates, emit);

  if (policyExcludes.size > 0) {
    log?.info(
      { excluded: Object.fromEntries(excludeReasons) },
      'routing: models excluded by policies',
    );
    emit?.(te('router-response', 'router:excludes', {
      excluded: Object.fromEntries(excludeReasons),
    }));
  }

  const scoringCandidates = validCandidates.filter(c => !policyExcludes.has(c.model.id));

  // Demotes (ROUT-573): excludes win; a demoted model stays a candidate, it only goes last.
  // The resilience pre-filter demotes a connection whose breaker is open (ROUT-985) under reason 'resilience'.
  const demoteReasons = new Map<string, string[]>();
  for (const r of policyResults) {
    for (const id of r.demotes) {
      if (policyExcludes.has(id)) continue;
      if (!demoteReasons.has(id)) demoteReasons.set(id, []);
      demoteReasons.get(id)!.push(r.type);
    }
  }
  for (const c of validCandidates) {
    if (!c.resilienceDemoted || policyExcludes.has(c.model.id)) continue;
    if (!demoteReasons.has(c.model.id)) demoteReasons.set(c.model.id, []);
    demoteReasons.get(c.model.id)!.push('resilience');
  }
  // Quota last resort (ROUT-1059): a model that draws on a quota goes after the others, as a demoted one,
  // unless the client names it. Never removed: when only quota models remain, they are served.
  if (router.quotaLastResort === true) {
    const connections = await readConfig('connections');
    for (const c of validCandidates) {
      // The model the client names, also by its upstream name (ROUT-1029), is not demoted.
      if (policyExcludes.has(c.model.id) || c.model.id === request.model || clientModelIds?.includes(c.model.id)) continue;
      const connectionId = (c.model as { connectionId?: string }).connectionId;
      const connection = connections.find(x => x.id === connectionId);
      const reason = quotaModelReason(connection);
      if (reason === null) continue;
      if (!demoteReasons.has(c.model.id)) demoteReasons.set(c.model.id, []);
      demoteReasons.get(c.model.id)!.push('quota-last-resort');
      emit?.(te('router-response', 'router:quota-model', { model: c.model.id, connection: connection?.id, reason }));
    }
  }
  if (demoteReasons.size > 0) {
    log?.info({ demoted: Object.fromEntries(demoteReasons) }, 'routing: models demoted by policies');
    emit?.(te('router-response', 'router:demotes', { demoted: Object.fromEntries(demoteReasons) }));
  }

  if (scoringCandidates.length === 0) {
    // Message `all_models_excluded_by_policies` is pattern-matched by routing/index.ts's
    // passthrough fallback branch — reword it there too, or the fallback stops firing.
    // A model is back with time only when every policy that excluded it says when (ROUT-1001).
    const recoverAt: number[] = [];
    for (const [id, types] of excludeReasons) {
      const untils = types.map(t => policyResults.find(r => r.type === t && r.excludes.includes(id))?.excludedUntil?.[id]);
      if (untils.every((u): u is number => u !== undefined)) recoverAt.push(Math.max(...untils));
    }
    throw new RoutingExhaustedError(`all_models_excluded_by_policies${guardSuffix}`, resilienceExcluded, Object.fromEntries(excludeReasons), recoverAt);
  }

  const scoringIds = new Set(scoringCandidates.map(c => c.model.id));
  const successfulResults = policyResults.filter(r => !r.failed);

  const trace: TraceEntry[] = [
    ...(guardTraceEntry ? [guardTraceEntry] : []),
    ...(privacyTraceEntry ? [privacyTraceEntry] : []),
    ...(resilienceTraceEntry ? [resilienceTraceEntry] : []),
    intakeEntry,
    ...(auxEntry ? [auxEntry] : []),
    policiesEntry,
    profileEntry,
    ...decisionEntries,
    ...yieldEntries,
    ...affinityEntries,
    ...successfulResults.map(r =>
      te('router-response', `policy:result:${r.type}`, {
        type: r.type,
        weight: r.weight,
        routing: r.routing
          .filter(e => scoringIds.has(e.model))
          .map(e => ({
            model: e.model,
            point: e.point,
            contribution: +(e.point * r.weight).toFixed(4),
            ...(e.priceUnknown === true ? { priceUnknown: true } : {}),
            ...policyExtras(e),
            ...(e.detail ? { detail: e.detail } : {}),
          })),
        ...(r.unscored?.some(u => scoringIds.has(u.model)) ? { unscored: r.unscored.filter(u => scoringIds.has(u.model)) } : {}),
      })
    ),
  ];

  return {
    scoringCandidates,
    rankingAlgorithm,
    successfulResults,
    scoringIds,
    policyExcludes,
    demoteReasons,
    excludeReasons,
    failedPolicies: failedPolicies.map(r => ({ type: r.type, error: r.error })),
    trace,
    resilienceExcluded,
    choice: { candidates: validCandidates, namedIds: clientModelIds ?? [] },
    ...(holding && !heldRelease ? { heldModel: holding.held } : {}),
    ...(auxResult ? { auxiliaryResult: auxResult } : {}),
  };
}

export async function routeRequest(
  request: ChatCompletionRequest,
  router: RouterConfig,
  log?: Logger,
  emit?: (entry: TraceEntry) => void,
  token?: RouterToken,
  traceId?: string,
  conversationId?: string,
  store?: ResilienceStore,
  privacyExtra?: PrivacyRequirements,
  toolLoop?: ToolLoopState,
  auxiliaryOverride?: AuxiliaryKind,
): Promise<RouteResult> {
  const profile = await resolveRoutingProfile(router);
  // Marked at ingress on the request's trace (ROUT-1110); the preview names it itself.
  const auxiliary = auxiliaryOverride ?? (traceId ? getTraceAuxiliary(traceId) : undefined);
  // The router's rule for accessory requests (ROUT-1221): no call configuration, no tool-loop pin, no model decides.
  const rule = auxiliaryRuleOf(router, auxiliary);
  const picked = rule ? undefined : pickCallConfig(profile);
  // Tool loop (keepModelInToolLoop): a continuation whose turn is remembered reuses the call decision of its
  // first round and asks no model again; it is decided normally when the remembered model is released.
  // Fixed effort per task (ROUT-1132) reads the same memory, with or without the model pin, and only on a request of the
  // proxy (its ingress computed `toolLoop`). Without it (route_preview) the memory is read for the pin, never slid.
  const keepLoop = router.keepModelInToolLoop === true && router.kind !== 'passthrough' && !rule;
  const fixedEffort = picked?.config.fixedEffortPerTask === true && router.kind !== 'passthrough' && toolLoop !== undefined;
  const loopState = keepLoop || fixedEffort ? (toolLoop ?? toolLoopState(request, router.id, token?.id)) : undefined;
  const remembered = loopState?.continuation ? await recallToolLoopRound(loopState.key, { touch: toolLoop !== undefined }) : undefined;
  // Only a remembered model can pin: an entry holding only the effort is "no memory" for the pin.
  const pinFrom = remembered?.model !== undefined ? remembered : undefined;
  const loop: LoopPin | undefined = loopState && keepLoop
    ? { continuation: loopState.continuation, ...(loopState.key ? { task: toolLoopTask(loopState.key) } : {}), ...(pinFrom ? { remembered: pinFrom } : {}) }
    : undefined;
  // Policies run in parallel with the routing policies: the (possibly slow) models are asked once, up front,
  // each with its own deadline; the decision never throws.
  const decideCall = (): Promise<CallDecision> | undefined => picked
    ? decideCallConfig(request, picked.config, picked.source, { router, log, emit, token, traceId, privacy: privacyExtra, auxiliary })
    : undefined;
  const callDecisionPromise = loop?.remembered ? undefined : decideCall();
  // Adds the call decision and its trace entry to a finished route (bypass and scored alike).
  const withCallConfig = async (result: RouteResult): Promise<RouteResult> => {
    result = { ...result, fallbackStrategy: profile.fallbackStrategy };
    let callDecision: CallDecision | undefined;
    const pinnedCall = result.pinnedModel ? loop?.remembered?.call : undefined;
    if (result.pinnedModel && loop?.remembered) {
      // Pinned round: the decision of the turn's first round, rebuilt from its remembered settings (mechanical part only).
      callDecision = pinnedCall && picked
        ? { ...decideCallTier(request, picked.config, picked.source), tier: pinnedCall.tier, source: pinnedCall.source, desired: pinnedCall.desired, ...(pinnedCall.valuesCombined ? { valuesCombined: true as const } : {}) }
        : undefined;
      if (callDecision && fixedEffort && loopState) {
        callDecision = withTaskEffort(callDecision, loopState, remembered);
        // The remembered effort is no longer admitted: the effort of the remembered tier's column as configured now.
        if (callDecision.effortReason === 'changed') {
          const { effort: _stale, ...rest } = callDecision.desired;
          const column = picked!.config.tiers[callDecision.tier]?.effort;
          callDecision = { ...callDecision, desired: column ? { ...rest, effort: column } : rest };
        }
      }
    } else {
      callDecision = await (callDecisionPromise ?? decideCall());
      if (callDecision && fixedEffort && loopState) callDecision = withTaskEffort(callDecision, loopState, remembered);
    }
    if (!callDecision) {
      // Enabled but no policy on (ROUT-306): say so in the trace; the request is not touched. Disabled: no event.
      if (!rule && profile.callConfig && callConfigInactiveReason(profile.callConfig) === 'no_policy') {
        const entry = te('router-response', 'router:call-config', { inactive: 'no_policy', source: profile.id === 'custom' ? 'router' : 'profile' });
        emit?.(entry);
        return { ...result, trace: [...result.trace, entry] };
      }
      return result;
    }
    const all = await listEffectiveModels();
    const entry = te('router-response', 'router:call-config', callConfigTraceDetails(
      callDecision,
      result.models.map(m => ({ id: m.model, model: all.find(x => x.id === m.model) })),
      request,
    ));
    emit?.(entry);
    return { ...result, trace: [...result.trace, entry], callDecision };
  };
  const sc = await scoreCandidates(request, router, profile, log, emit, token, traceId, conversationId, store, privacyExtra, loop, auxiliary);
  // Says in the trace that the chosen model draws on a quota, and why (ROUT-1049): bypass and scored alike.
  const withQuotaChoice = async (result: RouteResult): Promise<RouteResult> => {
    const entry = await quotaChoiceEntry({ router, chosen: result.models[0]?.model, ...sc.choice, pinnedModel: result.pinnedModel });
    if (!entry) return result;
    emit?.(entry);
    return { ...result, trace: [...result.trace, entry] };
  };
  if (sc.bypass) return withCallConfig(await withQuotaChoice({ ...sc.bypass, resilienceExcluded: sc.resilienceExcluded }));
  const { scoringCandidates, rankingAlgorithm, successfulResults, scoringIds, policyExcludes, demoteReasons, excludeReasons, failedPolicies, trace: preTrace } = sc;

  // The decision model (if any) is asked once, on the non-demoted group; the demoted are last-resort
  // fallbacks ranked with the deterministic default algorithm (no second model call).
  const rank = (cands: typeof scoringCandidates, algorithm: typeof rankingAlgorithm, withDecision: boolean) => RANKING_MAP[algorithm]({
    scoringCandidates: cands,
    successfulResults,
    selector: profile.selector,
    selectorCtx: {
      routerId: router.id,
      ...(conversationId !== undefined ? { conversationId } : {}),
    },
    ...(withDecision && profile.rankingDecision ? { decision: profile.rankingDecision } : {}),
    env: { request, router, ...(auxiliary ? { auxiliary } : {}), ...(token ? { token } : {}), ...(traceId ? { traceId } : {}), ...(emit ? { emit } : {}), ...(log ? { log } : {}), ...(privacyExtra ? { privacy: privacyExtra } : {}) },
  });
  // Demoted models are ranked apart and placed after the others: the winner is chosen among the
  // non-demoted ones, the demoted stay as the last fallbacks (all demoted = normal ranking).
  const reasonsOf = (id: string) => demoteReasons.get(id) ?? [];
  const isUnhealthy = (id: string) => reasonsOf(id).some(r => r === 'health' || r === 'resilience');
  // Quota throttle under quota last resort (ROUT-1349): every quota model is already demoted, so the
  // throttled ones go after the other quota models, only when one on another connection can take over.
  const connectionOf = (c: (typeof scoringCandidates)[number]) => (c.model as { connectionId?: string }).connectionId;
  const quotaCands = scoringCandidates.filter(c => !isUnhealthy(c.model.id) && reasonsOf(c.model.id).includes('quota-last-resort'));
  const isThrottled = (c: (typeof scoringCandidates)[number]) => reasonsOf(c.model.id).includes('quota-throttle');
  const throttledQuota = quotaCands.filter(isThrottled);
  const throttledConnections = new Set(throttledQuota.map(connectionOf));
  const throttled = new Set(
    quotaCands.some(c => !isThrottled(c) && !throttledConnections.has(connectionOf(c))) ? throttledQuota.map(c => c.model.id) : [],
  );
  const kept = scoringCandidates.filter(c => !demoteReasons.has(c.model.id));
  const main = kept.length > 0 ? kept
    : throttled.size > 0 ? scoringCandidates.filter(c => !throttled.has(c.model.id) && !isUnhealthy(c.model.id))
    : scoringCandidates;
  const apart = scoringCandidates.filter(c => !main.includes(c));
  const apartIds = new Set(apart.map(c => c.model.id));
  // A held model (inertia `always`) goes first: no model is asked to decide, the others stay as reserves in the order of the local policies.
  const heldModel = sc.heldModel;
  const first = await rank(main, rankingAlgorithm, !heldModel);
  const last = apart.length > 0 ? await rank(apart, DEFAULT_RANKING_ALGORITHM, false) : undefined;
  // With throttled models: other demoted, then throttled, then unhealthy. The sort is stable.
  const band = (id: string) => (isUnhealthy(id) ? 2 : throttled.has(id) ? 1 : 0);
  const lastModels = last && throttled.size > 0 ? [...last.models].sort((a, b) => band(a.model) - band(b.model)) : last?.models;
  // Each group is weighted on its own (n..1) and the candidate loop tries the heaviest first, so after
  // concatenating them the weights are reassigned by position: a demoted model can never outweigh a kept one.
  const merged = lastModels
    ? [...first.models, ...lastModels].map((c, idx, all) => ({ ...c, weight: all.length - idx }))
    : first.models;
  const heldFirst = heldModel
    ? [...merged.filter(c => c.model === heldModel), ...merged.filter(c => c.model !== heldModel)].map((c, idx, list) => ({ ...c, weight: list.length - idx }))
    : merged;
  const finalCandidates = heldFirst.map(c => (isUnhealthy(c.model) ? { ...c, unhealthy: true as const } : c));
  // Shown scores after a split: ranked alone, a group of one model makes every policy abstain (0.5 each),
  // so the recap uses the weighted mean over all candidates; a decision-model answer keeps its own scores.
  const all = last ? weightedPolicyMean(scoringCandidates.map(c => c.model.id), successfulResults) : undefined;
  const decided = !!first.decision && !first.decision.defaultApplied;
  const withAllMean = (list: typeof first.scored) => list.map(s => ({ ...s, score: +(all!.scores.get(s.model) ?? s.score).toFixed(4) }));
  const scored = last ? [...(decided ? first.scored : withAllMean(first.scored)), ...withAllMean(last.scored)] : first.scored;
  // Same reason for the abstained list: a policy is abstained only when it cannot tell any candidate apart.
  const abstained = all && !decided ? all.abstained : first.abstained;
  const rankingDecision = first.decision;

  if (abstained.length > 0) {
    log?.info({ abstained }, 'routing: policies abstained (no discriminating signal)');
    emit?.(te('router-response', 'router:abstained', { policies: abstained }));
  }

  const TIED_TOLERANCE = 0.0001;
  // A tie is among the winner's group only: a demoted model is never tied with the winner.
  const topScore = Math.max(0, ...first.scored.map(c => c.score));
  const tiedWinners = first.scored.filter(c => Math.abs(c.score - topScore) < TIED_TOLERANCE);
  const hasTie = !heldModel && tiedWinners.length > 1;

  log?.info(
    {
      policies: successfulResults.map(r => ({
        type: r.type,
        weight: r.weight,
        routing: r.routing
          .filter(e => scoringIds.has(e.model))
          .map(e => ({ model: e.model, point: e.point, contribution: +(e.point * r.weight).toFixed(4) })),
      })),
      rankingAlgorithm,
      final: finalCandidates,
      ...(hasTie ? { tied: tiedWinners.map(c => c.model) } : {}),
      ...(policyExcludes.size > 0 ? { excluded: Object.fromEntries(excludeReasons) } : {}),
    },
    'routing: result',
  );

  // ── Emit recap ────────────────────────────────────────────────────────────
  // recap's final[].score is the 0..1 weighted-mean probability (pre-selector),
  // not the selector's rank-based weight (that's resultEntry's `weight` field).
  const scoredByModel = new Map(scored.map(s => [s.model, s.score]));
  const recapEntry = te('router-response', 'router:recap', {
    rankingAlgorithm,
    rankingSource: profile.id === CUSTOM_PROFILE_ID ? 'router' : 'profile',
    ...(rankingDecision ? { decision: rankingDecision } : {}),
    policies: successfulResults.map(r => {
      const scorable = r.routing.filter(e => scoringIds.has(e.model));
      const sorted = [...scorable].sort((a, b) => b.point - a.point);
      const winner = sorted[0];
      return {
        type: r.type,
        weight: +r.weight.toFixed(3),
        winner: winner ? { model: winner.model, point: winner.point } : null,
        scores: sorted.map(s => ({ model: s.model, point: s.point })),
      };
    }),
    final: finalCandidates.map((c, rankIdx) => ({
      rank: rankIdx + 1,
      model: c.model,
      score: scoredByModel.get(c.model) ?? 0,
      ...(apartIds.has(c.model) ? { demoted: true } : {}),
    })),
    ...(hasTie ? { tie: { count: tiedWinners.length, models: tiedWinners.map(c => c.model) } } : {}),
    // No policy could tell the candidates apart: the scores above are placeholders, not a judgement.
    ...(!decided && (all?.allAbstained ?? first.allAbstained) ? { noScore: true } : {}),
    ...(policyExcludes.size > 0 ? { excluded: Object.fromEntries(excludeReasons) } : {}),
    ...(failedPolicies.length > 0 ? { failedPolicies } : {}),
  });
  emit?.(recapEntry);

  // ── Emit risultato finale ─────────────────────────────────────────────────
  const resultEntry = te('router-response', 'router:result', {
    final: finalCandidates.map(c => ({
      model: c.model,
      weight: c.weight,
      ...(apartIds.has(c.model) ? { demoted: true } : {}),
      ...(c.prompt
        ? { prompt: c.prompt.length > 120 ? c.prompt.slice(0, 120) + '…' : c.prompt }
        : {}),
    })),
    ...(hasTie ? { tiedWinners: tiedWinners.map(c => c.model) } : {}),
    ...(sc.auxiliaryResult ? sc.auxiliaryResult : heldModel ? { note: 'cache_affinity_kept' } : {}),
  });
  emit?.(resultEntry);

  const trace: TraceEntry[] = [...preTrace, recapEntry, resultEntry];

  return withCallConfig(await withQuotaChoice({ models: finalCandidates, trace, resilienceExcluded: sc.resilienceExcluded }));
}

