import { DEFAULT_RANKING_ALGORITHM, activeCompactor, callConfigInactiveReason, isDecisionModel, isEmbeddingModel, isQuotaBasedConnection, PASSTHROUGH_MODEL_ID, type ChatCompletionRequest, type FallbackStrategyType, type ModelConfig, type RouterConfig, type RouterToken, type ResilienceStore, type RankingAlgorithmId, type RoutingCandidate, type RoutingProfile, type PrivacyRequirements, type PrivacyReason } from '@routerly/shared';
import { listEffectiveModels } from '../provider/list-effective.js';
import { readConfig } from '../config/loader.js';
import { isAllowed, getViolatedLimits } from '../budget/budget.js';
import type { LimitSnapshot } from '../budget/budget.js';
import { filterAvailable } from '../resilience/filter.js';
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
import { semanticIntentPolicy } from './policies/semantic-intent.js';
import { modelPreferencePolicy } from './policies/model-preference.js';
import { quotaFirstPolicy } from './policies/quota-first.js';
import { quotaReservePolicy } from './policies/quota-reserve.js';
import { decisionPolicy } from './policies/decision.js';
import type { PolicyFn, PolicyRoutingEntry } from './policies/types.js';
import type { TraceEntry } from '@routerly/shared';
import type { TracePanel } from '../trace/store.js';
import { CUSTOM_PROFILE_ID, resolveRoutingProfile } from './profiles/store.js';
import { evaluatePrivacy, isActive, mergeRequirements } from './privacy.js';
import { RANKING_MAP, resolveRankingAlgorithm, weightedPolicyMean } from './ranking/index.js';
import { isToolLoopContinuation, recallToolLoopModel } from './routingMemoryStore.js';
import { callConfigTraceDetails, pickCallConfig, type CallDecision } from './call-config.js';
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
  'semantic-intent': semanticIntentPolicy,
  'model-preference': modelPreferencePolicy,
  'quota-first': quotaFirstPolicy,
  'quota-reserve': quotaReservePolicy,
  decision: decisionPolicy,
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
  /** Quota-based candidates when `quotaLastResort` is on (model id -> connection label), ROUT-1058. */
  quotaModels: Map<string, string>;
  excludeReasons: Map<string, string[]>;
  failedPolicies: { type: string; error: string | undefined }[];
  /** Prefix trace: privacy?, resilience?, intake, policies, profile, per-policy results (matches routeRequest's returned trace before recap/result). */
  trace: TraceEntry[];
  bypass?: RouteResult;
}

/**
 * Quota last resort (ROUT-1058): the trace entry of the one model served when it sits on a quota-based
 * connection and the router has the switch on; undefined otherwise.
 */
async function quotaServedEntry(router: RouterConfig, model: { id: string }): Promise<TraceEntry | undefined> {
  if (router.quotaLastResort !== true) return undefined;
  const connectionId = (model as { connectionId?: string }).connectionId;
  const connection = (await readConfig('connections')).find(c => c.id === connectionId && isQuotaBasedConnection(c));
  if (!connection) return undefined;
  return te('router-response', 'router:quota-model', { phase: 'chosen', models: [{ model: model.id, connection: connection.label, reason: 'only-quota-models' }] });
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
): Promise<ScoringResult> {
  const enabledPolicies = profile.policies.filter(p => p.enabled);

  // Peso posizionale per rank: la policy in posizione 1 vale N volte,
  // l'ultima vale 1. Formula: weight = total - idx (rank decrescente).
  // Nessuna costante hardcoded: il rapporto max:min cresce con N,
  // riflettendo naturalmente l'intenzione dell'utente nell'ordinarle.
  // Con 1 policy: weight=1. Con 3: 3,2,1. Con 5: 5,4,3,2,1.
  const total = enabledPolicies.length;
  const policiesWithWeight = enabledPolicies.map((p, idx) => ({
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
  const clientModelRequired = enabledPolicies.some(p => p.type === 'model-preference' && p.config?.required === true)
    && router.kind !== 'passthrough' && !!request.model && request.model !== 'routerly/ada';
  if (clientModelRequired) {
    const wanted = candidates.filter(c => c.model.id === request.model);
    if (wanted.length === 0) throw new Error(`model_not_available: ${request.model}`);
    candidates = wanted;
  }

  // ── Pre-filtro privacy ───────────────────────────────────────────────────
  // Esclude i candidati la cui privacy dichiarata non soddisfa i requisiti effettivi
  // (router + profilo routing + orchestrator). Nessun requisito attivo: nessun effetto, nessuna trace.
  let privacyTraceEntry: TraceEntry | undefined;
  const privacyRequirements = mergeRequirements(router.privacyRequirements, profile.privacyRequirements, privacyExtra);
  if (isActive(privacyRequirements)) {
    const now = Date.now();
    const excluded: Array<{ model: string; reasons: PrivacyReason[] }> = [];
    candidates = candidates.filter((c) => {
      const { eligible, reasons } = evaluatePrivacy(c.model.effectivePrivacy, privacyRequirements, now);
      if (!eligible) excluded.push({ model: c.model.id, reasons });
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
  if (store) {
    const { available, excluded } = filterAvailable(candidates, store);
    candidates = available;
    if (excluded.length > 0) {
      resilienceTraceEntry = te('router-request', 'resilience:excluded', { excluded });
      emit?.(resilienceTraceEntry);
    }
  }

  // ── Pre-filtro limiti ────────────────────────────────────────────────────
  // Esclude i modelli che hanno già superato uno o più limiti prima di
  // coinvolgere qualunque policy, così alle policy arrivano solo candidati
  // ancora validi.
  type LimitExclusion = { modelId: string; violated: LimitSnapshot[] };
  const excludedByLimits: LimitExclusion[] = [];
  const validCandidates: CandidateModel[] = [];

  await Promise.all(
    candidates.map(async (c) => {
      const allowed = await isAllowed(c.model, router, token);
      if (!allowed) {
        const violated = await getViolatedLimits(c.model, router, token);
        excludedByLimits.push({ modelId: c.model.id, violated });
      } else {
        validCandidates.push(c);
      }
    }),
  );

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
              ...(v.group ? { group: v.group } : {}),
            })),
          })),
        }
      : {}),
  });
  emit?.(intakeEntry);

  // After the intake entry, so the trace of a refused request still says which limit
  // (and which spend group) excluded every model.
  if (validCandidates.length === 0) {
    // Message `all_models_limits_exceeded` is pattern-matched by routing/index.ts's
    // passthrough fallback branch — reword it there too, or the fallback stops firing.
    throw new Error('all_models_limits_exceeded');
  }

  // ── Loop di tool call (keepModelInToolLoop) ──────────────────────────────
  // Il client rimanda i risultati del tool: serve il modello scelto al primo round, senza scoring.
  // Il modello ricordato resta soggetto a privacy/resilienza/limiti (e' tra i validCandidates);
  // gli altri restano come fallback. Nessun modello ricordato o non piu' valido: scoring normale.
  let pinned: CandidateModel | undefined;
  if (router.keepModelInToolLoop && router.kind !== 'passthrough' && isToolLoopContinuation(request)) {
    const remembered = recallToolLoopModel(router.id, token?.id, request);
    pinned = validCandidates.find(c => c.model.id === remembered);
  }

  // ── Bypass diretto se rimane un solo candidato valido ────────────────────
  // Modello imposto dalla policy: nessuna policy gira, la trace dice perche'.
  if (clientModelRequired || pinned || validCandidates.length === 1) {
     
    const only = pinned ?? validCandidates[0]!;
    log?.info(
      { modelId: only.model.id, totalCandidates: candidates.length },
      'routing: single valid model — bypassing policies, forwarding directly',
    );
    const singleResult: RoutingCandidate = { model: only.model.id, weight: 1, ...(only.prompt ? { prompt: only.prompt } : {}) };
    const fallbacks: RoutingCandidate[] = pinned
      ? validCandidates.filter(c => c !== pinned).map(c => ({ model: c.model.id, weight: 0.5, ...(c.prompt ? { prompt: c.prompt } : {}) }))
      : [];
    const bypassEntry = te('router-response', 'router:result', {
      final: [singleResult, ...fallbacks].map(r => ({ model: r.model, weight: r.weight, hasPrompt: !!r.prompt })),
      note: clientModelRequired ? 'client_model_required' : pinned ? 'tool_loop_model_kept' : 'single_candidate_bypass',
    });
    emit?.(bypassEntry);
    // Quota last resort (ROUT-1058): a lone candidate that is quota-based is the choice of the only model left.
    const quotaOnly = !clientModelRequired && !pinned ? await quotaServedEntry(router, only.model) : undefined;
    if (quotaOnly) emit?.(quotaOnly);
    const bypass: RouteResult = {
      models: [singleResult, ...fallbacks],
      trace: [...(privacyTraceEntry ? [privacyTraceEntry] : []), ...(resilienceTraceEntry ? [resilienceTraceEntry] : []), intakeEntry, bypassEntry, ...(quotaOnly ? [quotaOnly] : [])],
    };
    return {
      scoringCandidates: [],
      rankingAlgorithm: DEFAULT_RANKING_ALGORITHM,
      successfulResults: [],
      scoringIds: new Set(),
      policyExcludes: new Set(),
      demoteReasons: new Map(),
      quotaModels: new Map(),
      excludeReasons: new Map(),
      failedPolicies: [],
      trace: bypass.trace,
      bypass,
    };
  }

  // ── Emit policy config subito dopo ───────────────────────────────────────
  // Redact sensitive fields (API keys, tokens, secrets) from the trace.
  const redactConfig = (cfg: unknown): unknown => {
    if (!cfg || typeof cfg !== 'object') return cfg;
    if (Array.isArray(cfg)) return cfg.map(redactConfig);
    return Object.fromEntries(
      Object.entries(cfg as Record<string, unknown>).map(([k, v]) => {
        if (/key|secret|token|password/i.test(k)) return [k, '***'];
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

  const rankingAlgorithm = resolveRankingAlgorithm(profile.rankingAlgorithm, log);
  const profileEntry = te('router-request', 'router:profile', {
    profileId: profile.id,
    selector: profile.selector,
    fallbackStrategy: profile.fallbackStrategy,
    rankingAlgorithm,
  });
  emit?.(profileEntry);

  // The context policy keeps an over-window model alive only if the router compactor can act at all.
  const compactor = activeCompactor(router.compactor);
  const compactorActive = compactor !== undefined && compactor.mode !== 'never' && compactor.policies.some(p => p.enabled);

  // The decision policy's own entries (calls, outcome, abstention reason) also go in the returned trace, so
  // route preview and simulation show them, not only the live stream of a real request.
  const decisionEntries: TraceEntry[] = [];
  const emitDecision = (entry: TraceEntry): void => { decisionEntries.push(entry); emit?.(entry); };

  // ── Esegue le policy in parallelo ─────────────────────────────────────────
  const policyResults = await Promise.all(
    policiesWithWeight.map(async ({ type, weight, config }) => {
      const fn = POLICY_MAP[type];
      if (!fn) {
        log?.info({ type }, 'routing: unknown policy type, skipping');
        return { type, weight, routing: [] as PolicyRoutingEntry[], excludes: [] as string[], yielding: false, unscored: [] as { model: string; reason: string }[], demotes: [] as string[], failed: true, error: 'unknown policy type' };
      }
      try {
        const out = await fn({ request, candidates: validCandidates, config, compactorActive, ...(log !== undefined ? { log } : {}), ...(type === 'decision' ? { emit: emitDecision } : emit !== undefined ? { emit } : {}), routerId: router.id, ...(token !== undefined ? { token } : {}), ...(traceId !== undefined ? { traceId } : {}), ...(conversationId !== undefined ? { conversationId } : {}), ...(isActive(privacyRequirements) ? { privacy: privacyRequirements } : {}) });
        return { type, weight, routing: out.routing, excludes: out.excludes ?? [], yielding: out.yieldingExcludes === true, unscored: out.unscored ?? [], demotes: out.demotes ?? [], failed: false, error: undefined as string | undefined };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        log?.info({ type, err: errMsg }, 'routing: policy failed');
        emit?.(te('router-response', `policy:error:${type}`, { type, error: errMsg }));
        return { type, weight, routing: [] as PolicyRoutingEntry[], excludes: [] as string[], yielding: false, unscored: [] as { model: string; reason: string }[], demotes: [] as string[], failed: true, error: errMsg };
      }
    }),
  );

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
  const policyExcludes = new Set<string>();
  const excludeReasons = new Map<string, string[]>();
  const addExcludes = (type: string, ids: string[]): void => {
    for (const id of ids) {
      policyExcludes.add(id);
      if (!excludeReasons.has(id)) excludeReasons.set(id, []);
      excludeReasons.get(id)!.push(type);
    }
  };
  for (const r of policyResults) if (!r.yielding) addExcludes(r.type, r.excludes);
  // Yielding excludes (ROUT-895) apply only while some candidate survives them; otherwise they are ignored, said in the trace.
  const yieldEntries: TraceEntry[] = [];
  for (const r of policyResults) {
    if (!r.yielding || r.excludes.length === 0) continue;
    if (validCandidates.some(c => !policyExcludes.has(c.model.id) && !r.excludes.includes(c.model.id))) {
      addExcludes(r.type, r.excludes);
      continue;
    }
    const entry = te('router-response', 'router:excludes-ignored', { policy: r.type, models: r.excludes, reason: 'would_exclude_all' });
    yieldEntries.push(entry);
    emit?.(entry);
  }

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
  // Quota last resort (ROUT-1058): candidates on a quota-based connection go after every other one.
  // Same demotes mechanism as the policies: never removed, excludes win, and an explicit request never gets here.
  const quotaModels = new Map<string, string>();
  if (router.quotaLastResort === true) {
    const connections = await readConfig('connections');
    const quotaConnections = new Map(connections.filter(c => isQuotaBasedConnection(c)).map(c => [c.id, c.label] as const));
    for (const c of validCandidates) {
      const label = quotaConnections.get((c.model as { connectionId?: string }).connectionId ?? '');
      if (label === undefined || policyExcludes.has(c.model.id)) continue;
      quotaModels.set(c.model.id, label);
      if (!demoteReasons.has(c.model.id)) demoteReasons.set(c.model.id, []);
      demoteReasons.get(c.model.id)!.push('quota-last-resort');
    }
    if (quotaModels.size > 0) {
      const demoted = [...quotaModels].map(([model, connection]) => ({ model, connection, reason: 'quota-last-resort' }));
      log?.info({ demoted }, 'routing: quota-based models demoted (quotaLastResort)');
      emit?.(te('router-response', 'router:quota-model', { phase: 'demoted', models: demoted }));
    }
  }
  if (demoteReasons.size > 0) {
    log?.info({ demoted: Object.fromEntries(demoteReasons) }, 'routing: models demoted by policies');
    emit?.(te('router-response', 'router:demotes', { demoted: Object.fromEntries(demoteReasons) }));
  }

  if (scoringCandidates.length === 0) {
    // Message `all_models_excluded_by_policies` is pattern-matched by routing/index.ts's
    // passthrough fallback branch — reword it there too, or the fallback stops firing.
    throw new Error('all_models_excluded_by_policies');
  }

  const scoringIds = new Set(scoringCandidates.map(c => c.model.id));
  const successfulResults = policyResults.filter(r => !r.failed);

  const trace: TraceEntry[] = [
    ...(privacyTraceEntry ? [privacyTraceEntry] : []),
    ...(resilienceTraceEntry ? [resilienceTraceEntry] : []),
    intakeEntry,
    policiesEntry,
    profileEntry,
    ...decisionEntries,
    ...yieldEntries,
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
    quotaModels,
    excludeReasons,
    failedPolicies: failedPolicies.map(r => ({ type: r.type, error: r.error })),
    trace,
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
): Promise<RouteResult> {
  const profile = await resolveRoutingProfile(router);
  const picked = pickCallConfig(profile);
  // Policies run in parallel with the routing policies: the (possibly slow) models are asked once, up front,
  // each with its own deadline; the decision never throws.
  const callDecisionPromise = picked
    ? decideCallConfig(request, picked.config, picked.source, { router, log, emit, token, traceId, privacy: privacyExtra })
    : undefined;
  // Adds the call decision and its trace entry to a finished route (bypass and scored alike).
  const withCallConfig = async (result: RouteResult): Promise<RouteResult> => {
    result = { ...result, fallbackStrategy: profile.fallbackStrategy };
    const callDecision = await callDecisionPromise;
    if (!callDecision) {
      // Enabled but no policy on (ROUT-306): say so in the trace; the request is not touched. Disabled: no event.
      if (profile.callConfig && callConfigInactiveReason(profile.callConfig) === 'no_policy') {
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
  const sc = await scoreCandidates(request, router, profile, log, emit, token, traceId, conversationId, store, privacyExtra);
  if (sc.bypass) return withCallConfig(sc.bypass);
  const { scoringCandidates, rankingAlgorithm, successfulResults, scoringIds, policyExcludes, demoteReasons, quotaModels, excludeReasons, failedPolicies, trace: preTrace } = sc;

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
    env: { request, router, ...(token ? { token } : {}), ...(traceId ? { traceId } : {}), ...(emit ? { emit } : {}), ...(log ? { log } : {}), ...(privacyExtra ? { privacy: privacyExtra } : {}) },
  });
  // Demoted models are ranked apart and placed after the others: the winner is chosen among the
  // non-demoted ones, the demoted stay as the last fallbacks (all demoted = normal ranking).
  const kept = scoringCandidates.filter(c => !demoteReasons.has(c.model.id));
  const demotedCands = scoringCandidates.filter(c => demoteReasons.has(c.model.id));
  const first = await rank(kept.length > 0 ? kept : scoringCandidates, rankingAlgorithm, true);
  const last = kept.length > 0 && demotedCands.length > 0 ? await rank(demotedCands, DEFAULT_RANKING_ALGORITHM, false) : undefined;
  const isUnhealthy = (id: string) => demoteReasons.get(id)?.some(r => r === 'health' || r === 'resilience');
  // The lanes iterate candidates by descending weight, and the demoted group was ranked apart (its weights
  // can exceed the kept ones): cap them at the lowest kept weight (stable sort keeps kept ones first on ties).
  const keptFloor = Math.min(...first.models.map(c => c.weight));
  const capped = last ? last.models.map(c => (c.weight > keptFloor ? { ...c, weight: keptFloor } : c)) : [];
  const finalCandidates = (last ? [...first.models, ...capped] : first.models)
    .map(c => (isUnhealthy(c.model) ? { ...c, unhealthy: true as const } : c));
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
  const hasTie = tiedWinners.length > 1;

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
      ...(demoteReasons.has(c.model) && kept.length > 0 ? { demoted: true } : {}),
    })),
    ...(hasTie ? { tie: { count: tiedWinners.length, models: tiedWinners.map(c => c.model) } } : {}),
    ...(policyExcludes.size > 0 ? { excluded: Object.fromEntries(excludeReasons) } : {}),
    ...(failedPolicies.length > 0 ? { failedPolicies } : {}),
  });
  emit?.(recapEntry);

  // ── Emit risultato finale ─────────────────────────────────────────────────
  const resultEntry = te('router-response', 'router:result', {
    final: finalCandidates.map(c => ({
      model: c.model,
      weight: c.weight,
      ...(demoteReasons.has(c.model) && kept.length > 0 ? { demoted: true } : {}),
      ...(c.prompt
        ? { prompt: c.prompt.length > 120 ? c.prompt.slice(0, 120) + '…' : c.prompt }
        : {}),
    })),
    ...(hasTie ? { tiedWinners: tiedWinners.map(c => c.model) } : {}),
  });
  emit?.(resultEntry);

  // Quota last resort (ROUT-1058): the served model is quota-based only when no other candidate was left.
  const quotaChosen = finalCandidates[0] && quotaModels.get(finalCandidates[0].model);
  const quotaChosenEntry = quotaChosen !== undefined && kept.length === 0
    ? te('router-response', 'router:quota-model', { phase: 'chosen', models: [{ model: finalCandidates[0]!.model, connection: quotaChosen, reason: 'only-quota-models' }] })
    : undefined;
  if (quotaChosenEntry) emit?.(quotaChosenEntry);

  const trace: TraceEntry[] = [...preTrace, ...(quotaChosenEntry ? [quotaChosenEntry] : []), recapEntry, resultEntry];

  return withCallConfig({ models: finalCandidates, trace });
}

