/**
 * Centralized LLM executor.
 *
 * Ogni chiamata verso un modello — che sia per routing o per completion,
 * streaming o non-streaming — passa da qui. L'executor gestisce in modo
 * uniforme:
 *   • verifica del budget (token > router > global)
 *   • selezione dell'adapter del provider
 *   • misurazione TTFT e latenza totale
 *   • emissione di trace entries
 *   • tracciamento usage (trackUsage)
 *
 * Il chiamante non deve più occuparsi di nessuno di questi aspetti.
 */

import { billingOf } from '../trace/billing.js';
import { chatOutcome, messagesOutcome, StreamCallOutcome } from '../usage/call-outcome.js';
import { redactErrorInPlace, redactSecrets } from '../../lib/redact-secrets.js';
import type {
AuxiliaryKind,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ModelConfig,
  EffectiveModel,
  RouterConfig,
  StreamChunk,
  CallType,
  RoutingPurpose,
  MessagesRequest,
  MessagesResponse,
  CompactorCallStat,
  OptimizerCallStat,
  ResilienceFault,
} from '@routerly/shared';
import { createResponseAssembler, outputTokensPerSec, reasoningTextOf, reasoningUsage } from '@routerly/shared';
import { isOllamaProvider } from '../provider/ollama-detect.js';
import { getProviderAdapter } from '../provider/registry.js';
import { estimateTokens } from '../optimizers/messages.js';
import { isAllowed, isAllowedForRoutingModel, getLimitUsageSnapshot, getModelLimitStatus } from '../budget/budget.js';
import { spendLimitedUser } from '../budget/spend-limits.js';
import { recordProviderQuota, withQuotaPause, pauseContext } from '../budget/provider-quota.js';
import { trackUsage, type TrackUsageParams } from '../usage/tracker.js';
import type { RequestToken } from '../auth/request-token.js';
import { readCacheUsage, type CacheUsage } from '../../lib/cache-usage.js';
import { calculateCost, ratesFor } from '../../lib/cost.js';
import { emitEvent } from '../notifications/emitter.js';
import { readConfig } from '../config/loader.js';
import { resolveEffectiveModel } from '../provider/resolve.js';
import { evaluatePrivacy, isActive, mergeRequirements, PrivacyIneligibleError, resolvePrivacyRequirements } from '../routing/privacy.js';
import { getProviderDescriptor } from '../provider/descriptor.js';
import { resolveAnthropicOAuthCredential } from '../provider/anthropic-oauth.js';
import { resolveOpenAIOAuthCredential } from '../provider/openai-oauth.js';
import { resolveGithubCopilotCredential, type CopilotModel } from '../provider/github-copilot.js';
import { resolveAnthropicWebCredential } from '../provider/anthropic-web.js';
import { resolveOpenAIWebCredential } from '../provider/openai-web.js';
import type { AppliedCallConfig, PrivacyRequirements, RoutingMemoryStat, TraceEntry } from '@routerly/shared';
import type { TracePanel } from '../trace/store.js';
import { getResilienceStore } from '../resilience/index.js';
import { resilienceKeys } from '../resilience/keys.js';
import type { CallOptions } from '../provider/passthrough.js';
import type { ConversationTurn } from '../routing/conversationCache.js';
import { recordFault } from '../resilience/record.js';
import { classifyUpstreamError, type UpstreamResponse } from '../resilience/classifier.js';
import { toolUsageFlags } from '../routing/request-content.js';

// ─── Tipi ────────────────────────────────────────────────────────────────────

type Logger = {
  info: (obj: object, msg?: string) => void;
  warn: (obj: object, msg?: string) => void;
  error: (obj: object, msg?: string) => void;
};

/** Caller fields of a usage record, read from the call context: the one source for every write point (ROUT-1121). */
export type CallerUsageFields = Pick<TrackUsageParams, 'token' | 'callConfig' | 'endUserId' | 'sessionId' | 'tags' | 'guardrailTriggered' | 'piiRedacted' | 'optimizerStats' | 'compactor' | 'conversationTurn' | 'orchestratorId' | 'taskId' | 'auxiliary' | 'routingReserve' | 'routingMemory' | 'routedBy' | 'purpose'>;

export function callerUsageFields(ctx: LLMCallContext): CallerUsageFields {
  return {
    token: ctx.token,
    ...(ctx.callSettings ? { callConfig: ctx.callSettings } : {}),
    ...(ctx.endUserId ? { endUserId: ctx.endUserId } : {}),
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
    ...(ctx.tags ? { tags: ctx.tags } : {}),
    ...(ctx.guardrailTriggered ? { guardrailTriggered: ctx.guardrailTriggered } : {}),
    ...(ctx.piiRedacted && ctx.piiRedacted.length > 0 ? { piiRedacted: ctx.piiRedacted } : {}),
    ...(ctx.optimizerStats ? { optimizerStats: ctx.optimizerStats } : {}),
    ...(ctx.compactor ? { compactor: ctx.compactor } : {}),
    ...(ctx.conversationTurn ? { conversationTurn: ctx.conversationTurn } : {}),
    ...(ctx.orchestratorId ? { orchestratorId: ctx.orchestratorId } : {}),
    ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
    ...(ctx.auxiliary ? { auxiliary: ctx.auxiliary } : {}),
    ...(ctx.routingReserve ? { routingReserve: ctx.routingReserve } : {}),
    ...(ctx.routingMemory ? { routingMemory: ctx.routingMemory } : {}),
    ...(ctx.routedBy ? { routedBy: ctx.routedBy } : {}),
    ...(ctx.purpose ? { purpose: ctx.purpose } : {}),
  };
}

/**
 * Contesto condiviso per ogni chiamata LLM.
 * Deve essere popolato dal chiamante (route o policy).
 */
export interface LLMCallContext {
  routerId: string;
  router: RouterConfig;
  /** Token associato alla richiesta, per la gerarchia token > router > global */
  /** Token the request authenticated with (with its experiment attribution, if any). */
  token?: RequestToken;
  callType: CallType;
  traceId?: string;
  /** Turn of the client request; set on client calls only and stored on their usage record. */
  taskId?: string;
  /**
   * Kind of the accessory request this call belongs to (ROUT-1110). Needed on calls without a `traceId`, where the trace
   * cannot tell; passed with a `traceId` too when the caller knows it (guardrail judges, ROUT-1297).
   */
  auxiliary?: AuxiliaryKind;
  emit?: (entry: TraceEntry) => void;
  log?: Logger;
  /** Reserve that made this routing call: 1 = the first reserve, 0/absent = the main model (ROUT-1118). */
  routingReserve?: number;
  /** Routing calls with memory on: where the routing memory stood, recorded on the usage record (ROUT-1301). */
  routingMemory?: RoutingMemoryStat;
  /** Aborts the non-streaming upstream call (call-config policy attempt that ran out of time). */
  signal?: AbortSignal;
  /** End-user id from the OpenAI `user` field (#96) */
  endUserId?: string;
  /** Session id (#94) */
  sessionId?: string;
  /** Tags (#95) */
  tags?: Record<string, string>;
  /** Name of the guardrail rule that triggered on this request, if any (#77) */
  guardrailTriggered?: string;
  /** PII entity types redacted before forwarding (#76) */
  piiRedacted?: string[];
  /** What each optimizer step removed from this prompt (T63) */
  optimizerStats?: OptimizerCallStat[];
  /** What the compactor did to this attempt's request */
  compactor?: CompactorCallStat;
  /** Conversation the request belongs to (ROUT-1108): settled by the usage record of the answered call. */
  conversationTurn?: ConversationTurn;
  /** Set when this call was forwarded through an Orchestrator (RTR-02) — the Orchestrator's own id. */
  orchestratorId?: string;
  /** Privacy requirements that apply on top of the router's own (e.g. the effective set a routing policy was handed). */
  privacyExtra?: PrivacyRequirements;
  /** Set when a passthrough exception rule picked this model. */
  routedBy?: 'exception';
  /** Kind of routing policy behind a routing call (ROUT-1102): written on its trace entries and its usage record. */
  purpose?: RoutingPurpose;
  /** Client request headers to forward to the provider (OpenAI lane; already filtered). */
  forwardHeaders?: Record<string, string>;
  /** True once the client has dropped its connection; lets a stream's usage record say it was cut (ROUT-563). */
  clientGone?: () => boolean;
  /** Receives the provider's response headers for the call that answered. */
  onUpstreamHeaders?: (headers: Record<string, string>) => void;
  /**
   * Call configuration resolved for THIS attempt's model (tier, applied, skipped). Per attempt,
   * never stored on the request: each fallback candidate gets its own. Absent = nothing applied.
   */
  callSettings?: AppliedCallConfig;
}

/**
 * Errore specifico lanciato quando il budget è esaurito per il modello
 * richiesto. Il chiamante può catturarlo per passare al candidato successivo
 * senza dover ricontrollare il budget.
 */
export class BudgetExceededError extends Error {
  public readonly modelId: string;
  constructor(modelId: string) {
    super('budget_exceeded');
    this.name = 'BudgetExceededError';
    this.modelId = modelId;
  }
}

// ─── In-memory notification state ────────────────────────────────────────────

const WEB_PROVIDERS = new Set<string>(['openai-web', 'anthropic-web']);
const WEB_PROVIDER_MIN_TTFT_MS = 30_000;

/** Router timeout for one completion attempt (0/undefined = disabled); web providers keep their 30 s floor. */
function routerTimeoutMs(model: ModelConfig, ctx: LLMCallContext): number | undefined {
  const ms = ctx.callType === 'completion' ? ctx.router.timeoutMs : undefined;
  return ms && WEB_PROVIDERS.has(model.provider) ? Math.max(ms, WEB_PROVIDER_MIN_TTFT_MS) : ms;
}

function callOptions(ctx: LLMCallContext, model: ModelConfig, signal?: AbortSignal): CallOptions {
  const connectionId = (model as { connectionId?: string }).connectionId;
  return {
    ...(signal ? { signal } : {}),
    ...(ctx.forwardHeaders ? { headers: ctx.forwardHeaders } : {}),
    // Quota headers are read on every call (provider-reported limits), then forwarded as before.
    onResponseHeaders: (h) => { if (connectionId) recordProviderQuota(connectionId, h, model.id); ctx.onUpstreamHeaders?.(h); },
    ...(ctx.callSettings ? { callSettings: ctx.callSettings.applied } : {}),
    // Compat decisions of the provider profile (ROUT-1057, ROUT-1127) land in this call's trace, on the request panel.
    onCompat: ({ kind, ...details }) => ctx.emit?.({
      panel: getPanels(ctx.callType).req,
      message: `compat:${kind}`,
      details,
    }),
  };
}

/** Per-call copy of the request carrying the router's output token cap (the caller's request is never mutated). */
function withMaxOutputTokens(request: ChatCompletionRequest, ctx: LLMCallContext): ChatCompletionRequest {
  const cap = ctx.callSettings?.applied.maxOutputTokens;
  if (cap === undefined) return request;
  const { max_completion_tokens: _drop, ...rest } = request;
  return { ...rest, max_tokens: cap };
}

/** `model:request` detail for the call configuration applied to this attempt; empty when none was. */
function callSettingsDetail(ctx: LLMCallContext): Record<string, unknown> {
  const cs = ctx.callSettings;
  if (!cs) return {};
  return { callSettings: { applied: cs.applied, ...(cs.skipped ? { skipped: cs.skipped } : {}) } };
}

// Provider health tracking: keyed by model.id
const providerFailCounts = new Map<string, number>(); // consecutive failures
const providerDegraded   = new Set<string>();          // currently degraded model IDs

// Budget notification deduplication
const budgetExceededKeys = new Set<string>(); // "${routerId}:${modelId}[:${userId}]" — awaiting reset
const thresholdFiredKeys = new Set<string>(); // "${routerId}:${modelId}:[spend limit:]${window}" — threshold already fired
const quotaState = new Map<string, 'warned' | 'exhausted'>(); // "${modelId}:${metric}:${window}" — model quota alert already sent

/** Share of a model quota that triggers `budget.quota_threshold_reached`. */
const QUOTA_WARN_AT = 0.8;

/**
 * Alerts on a model's own limits (counted across routers, or read from the provider):
 * threshold, exhaustion and reset, each once per window. Only numbers go out: no
 * request content, no credential.
 */
export async function checkModelQuotaAlerts(model: ModelConfig, log?: LLMCallContext['log']): Promise<void> {
  const snaps = await getModelLimitStatus(model);
  for (const s of snaps) {
    const key = `${model.id}:${s.metric}:${s.window}`;
    const prev = quotaState.get(key);
    const used = s.value > 0 ? s.current / s.value : 1;
    const details = {
      modelId: model.id, metric: s.metric, window: s.window, current: s.current, limit: s.value,
      pct: Math.round(used * 100), source: s.source, ...(s.resetsAt ? { resetsAt: s.resetsAt } : {}),
    };
    const opts = log ? { log } : {};
    if (s.remaining <= 0) {
      if (prev !== 'exhausted') { quotaState.set(key, 'exhausted'); await emitEvent('budget.quota_exhausted', 'critical', details, opts); }
    } else if (used >= QUOTA_WARN_AT) {
      if (prev === 'exhausted') await emitEvent('budget.quota_reset', 'info', details, opts);
      if (prev !== 'warned') { quotaState.set(key, 'warned'); if (prev !== 'exhausted') await emitEvent('budget.quota_threshold_reached', 'warning', details, opts); }
    } else if (prev) {
      quotaState.delete(key);
      if (prev === 'exhausted') await emitEvent('budget.quota_reset', 'info', details, opts);
    }
  }
}

/** Test helper. */
export function resetQuotaAlertState(): void {
  quotaState.clear();
}

/** True for the SDK's own request-timeout error (model `timeout` elapsed, APIConnectionTimeoutError). */
function isUpstreamTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === 'APIConnectionTimeoutError' || err.name === 'TimeoutError' || /^request timed out/i.test(err.message) || /^response timeout after/i.test(err.message));
}

function isRateLimitError(err: unknown): boolean {
  return /429|rate.?limit|too many/i.test(err instanceof Error ? err.message : String(err));
}

/**
 * Extracts an UpstreamResponse-shaped view (status/headers/body) from a thrown provider SDK
 * error, for accurate resilience-fault classification. Both the OpenAI and Anthropic Node SDKs
 * throw an `APIError` exposing `.status`/`.headers`/`.error` (parsed JSON body) — this reads that
 * shared convention without importing either SDK's error class. Adapters may also throw a plain
 * Error with no such shape (network failure, timeout), in which case this returns undefined and
 * classifyUpstreamError falls back to Error-message sniffing.
 */
export function upstreamResponseFromError(err: unknown): UpstreamResponse | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { status?: unknown; headers?: unknown; error?: unknown; $metadata?: { httpStatusCode?: unknown }; message?: unknown };
  // AWS SDK errors (Bedrock) carry the HTTP status in `$metadata` and no parsed `error` body.
  const awsStatus = e.$metadata?.httpStatusCode;
  if (typeof e.status !== 'number' && typeof awsStatus === 'number') {
    return { status: awsStatus, ...(typeof e.message === 'string' ? { body: { error: { message: e.message } } } : {}) };
  }
  if (typeof e.status !== 'number') {
    // Plain-Error adapters (web, Bedrock "Bedrock error 403: {json}", Vertex "token exchange failed 401: ...") embed the status in the message: recover status and body.
    const m = typeof e.message === 'string' ? /\b(?:HTTP|error|failed) (\d{3})\b/.exec(e.message) : null;
    if (!m) return undefined;
    const msg = e.message as string;
    let body: unknown;
    try { body = wireErrorBody(JSON.parse(msg.slice(msg.indexOf('{', m.index)))); } catch { body = { error: { message: msg } }; }
    return { status: Number(m[1]), body };
  }
  // SDK versions differ: a plain record (Anthropic 0.39) or a Headers object (newer ones).
  const rawHeaders = e.headers;
  const headers = rawHeaders instanceof Headers ? Object.fromEntries(rawHeaders.entries()) : rawHeaders && typeof rawHeaders === 'object' ? (rawHeaders as Record<string, string>) : undefined;
  return { status: e.status, ...(headers ? { headers } : {}), ...(e.error !== undefined ? { body: wireErrorBody(e.error) } : {}) };
}

/**
 * The fault of a failed adapter call. The quota headers of the error answer are read like those of a success
 * (a 429 carries the account's windows), and a rate-limit also gets the end of its pause as the provider
 * declared it (ROUT-1199). `/passthrough` and `count_tokens` do not come through here: no model or no upstream call.
 */
export function faultFromError(model: ModelConfig, err: unknown): ResilienceFault {
  const response = upstreamResponseFromError(err);
  const connectionId = (model as { connectionId?: string }).connectionId;
  if (connectionId && response?.headers) recordProviderQuota(connectionId, response.headers, model.id);
  return withQuotaPause(classifyUpstreamError(err, response), response?.headers, pauseContext(model));
}

/**
 * HTTP status an upstream error carries, for the usage record (ROUT-1098). Undefined when it carries none
 * (dropped connection, SSE error event without status): the record then says "unknown", never a guess.
 */
export function errorStatusOf(err: unknown): { errorStatus: number } | Record<string, never> {
  const status = upstreamResponseFromError(err)?.status;
  return typeof status === 'number' ? { errorStatus: status } : {};
}

/**
 * The OpenAI/Azure SDK exposes only the inner error object (`{message,type,code}`) and Bedrock's
 * JSON carries `{message}` at top level: restore the `{error: {...}}` envelope every consumer
 * (classifier, moderation fallback, upstreamErrorBody) reads. Anthropic bodies already have it.
 */
function wireErrorBody(body: unknown): unknown {
  if (!body || typeof body !== 'object' || 'error' in body) return body;
  const b = body as Record<string, unknown>;
  return typeof b['message'] === 'string' || typeof b['code'] === 'string' ? { error: b } : body;
}

// ponytail: providerFailCounts/providerDegraded are now a thin event-dedup shim over the
// resilience store — the store (when wired) is the source of truth for availability, this Map/Set
// pair only prevents re-emitting provider.degraded/provider.recovered every single call while the
// store stays in the same state. Delete them once every provider.degraded/.recovered consumer
// reads the resilience snapshot directly instead of these notification events.
export function handleProviderResult(model: ModelConfig, success: boolean, fault: ResilienceFault | undefined, routerId: string, log: Logger | undefined): void {
  const modelId = model.id;
  const provider = model.provider;
  const store = getResilienceStore();
  const connectionKey = resilienceKeys(model).connection;

  if (success) {
    store?.recordSuccess(connectionKey);
    providerFailCounts.set(modelId, 0);
    if (providerDegraded.delete(modelId)) {
      emitEvent('provider.recovered', 'info', { modelId, provider, routerId }, log ? { log } : {}).catch(() => {});
    }
    return;
  }

  // Single authoritative fault recorder for every LLM path (SDK routing/guardrail + proxy lanes,
  // which all route their upstream calls through llmChat/llmStream → here). recordFault maps the
  // category to the correct level (connection/model); the lane loop no longer records, so
  // a given fault is recorded exactly once. The degraded/recovered events below key off the
  // CONNECTION breaker being open: a single 429 (cooldown) must not notify, a model-level lockout must not either.
  if (fault) recordFault(store, model, fault);
  const n = (providerFailCounts.get(modelId) ?? 0) + 1;
  providerFailCounts.set(modelId, n);
  // Drive "degraded" off the store's real breaker state when a store is wired (production);
  // fall back to the legacy 3-consecutive-failure heuristic when no store is present (keeps
  // every pre-existing test that builds an LLMCallContext directly, without bootstrapping the
  // resilience module, passing unmodified — see resilience/index.ts's getResilienceStore()).
  const isOpen = store
    ? store.snapshot().entries.some(e => e.key.level === 'connection' && e.key.id === connectionKey.id && e.state === 'open')
    : n >= 3;
  if (isOpen && !providerDegraded.has(modelId)) {
    providerDegraded.add(modelId);
    emitEvent('provider.degraded', 'warning', { modelId, provider, consecutiveErrors: n, routerId }, log ? { log } : {}).catch(() => {});
  }
}

/**
 * Risolve un id di modello (ModelInstance) nell'EffectiveModel pronto per l'adapter,
 * via instance + connection. Ritorna undefined se l'instance non esiste o la sua
 * connection è dangling.
 */
export async function loadEffectiveModel(id: string): Promise<EffectiveModel | undefined> {
  // ponytail: `?? []` guards against a bare `vi.fn()` test double resolving to
  // `undefined` — readConfig() itself always resolves to an array in production.
  const instances = (await readConfig('instances')) ?? [];
  const instance = instances.find((i) => i.id === id);
  if (instance) {
    const connections = (await readConfig('connections')) ?? [];
    const connection = connections.find((c) => c.id === instance.connectionId);
    if (connection) {
      const supportLevel = getProviderDescriptor(connection.providerId)?.supportLevel;
      // openai-oauth resolves its own credential (authFilePath / token pair) in lanes/openaiOAuthForward.ts.
      if (connection.providerId === 'github-copilot') {
        try {
          const { token, apiBase } = await resolveGithubCopilotCredential(connection);
          return resolveEffectiveModel(instance, {
            ...connection,
            endpoint: connection.endpoint || apiBase,
            credentials: { ...connection.credentials, apiKey: token },
          });
        } catch (err) {
          // Thrown by the adapter at call time, so health, trace, usage and fallback see it as a provider error.
          const failed: EffectiveModel & CopilotModel = { ...resolveEffectiveModel(instance, connection), credentialError: err as Error };
          return failed;
        }
      }
      if (supportLevel === 'oauth' && connection.providerId !== 'openai-oauth') {
        const liveToken = connection.providerId === 'anthropic-oauth'
          ? await resolveAnthropicOAuthCredential(connection)
          : await resolveOpenAIOAuthCredential(connection);
        return resolveEffectiveModel(instance, {
          ...connection,
          credentials: { ...connection.credentials, apiKey: liveToken },
        });
      }
      if (supportLevel === 'web') {
        if (connection.providerId === 'anthropic-web') {
          const sessionKey = await resolveAnthropicWebCredential(connection);
          return resolveEffectiveModel(instance, {
            ...connection,
            credentials: { ...connection.credentials, apiKey: sessionKey },
          });
        }
        const { accessToken, cfClearance } = await resolveOpenAIWebCredential(connection);
        return resolveEffectiveModel(instance, {
          ...connection,
          credentials: { ...connection.credentials, apiKey: accessToken, ...(cfClearance ? { cfClearance } : {}) },
        });
      }
      return resolveEffectiveModel(instance, connection);
    }
  }
  return undefined;
}

// ─── Helpers interni ─────────────────────────────────────────────────────────

/** Mappa callType → panel SSE per le trace entry */
function getPanels(callType: CallType): { req: TracePanel; res: TracePanel } {
  // guardrail judge calls share the router panels (internal, not the user completion).
  return callType === 'routing' || callType === 'guardrail' || callType === 'compaction' || callType === 'rewrite'
    ? { req: 'router-request', res: 'router-response' }
    : { req: 'request', res: 'response' };
}

/**
 * Privacy gate of every call that sends content to a model (completion, routing, guardrail judge,
 * embeddings, experiment judge): the router's effective requirements must be satisfied by the
 * model's declared privacy. Nothing is sent when they are not: the callers' existing "skip this
 * model, try the fallback" handling applies. No active requirement: no effect, no trace.
 */
async function checkPrivacy(model: ModelConfig, ctx: LLMCallContext): Promise<void> {
  const requirements = mergeRequirements(await resolvePrivacyRequirements(ctx.router, ctx.orchestratorId), ctx.privacyExtra);
  if (!isActive(requirements)) return;
  const { eligible, reasons } = evaluatePrivacy(model.effectivePrivacy, requirements);
  if (eligible) return;
  ctx.emit?.({
    panel: getPanels(ctx.callType).res,
    message: 'privacy:blocked',
    details: { modelId: model.id, callType: ctx.callType, reasons },
  });
  throw new PrivacyIneligibleError(model.id, reasons);
}

/**
 * Verifica il budget per `model` nel contesto dato.
 * Se il modello è tra i candidati del progetto usa isAllowed (gerarchia completa),
 * altrimenti usa isAllowedForRoutingModel (solo globalThresholds).
 * Se il budget è esaurito: traccia l'evento, emette la trace entry e lancia
 * BudgetExceededError.
 */
export async function checkBudget(model: ModelConfig, ctx: LLMCallContext): Promise<void> {
  await checkPrivacy(model, ctx);
  const { router, token, routerId, callType, traceId, emit } = ctx;
  const { res } = getPanels(callType);

  const isCandidate = router.models.some((m: { modelId: string }) => m.modelId === model.id);
  const allowed = isCandidate
    ? await isAllowed(model, router, token)
    : await isAllowedForRoutingModel(model, routerId, token);

  const budgetKey = `${routerId}:${model.id}`;
  // one user out of budget must not look reset because somebody else passes
  const limitedUser = await spendLimitedUser(token);
  const exceededKey = limitedUser ? `${budgetKey}:${limitedUser}` : budgetKey;

  if (!allowed) {
    const reason = 'budget_exhausted';
    emit?.({
      panel: res,
      message: 'model:skipped',
      details: { modelId: model.id, reason },
    });
    await trackUsage({
      ...callerUsageFields(ctx),
      routerId,
      model,
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 0,
      outcome: 'error',
      errorMessage: 'budget_exceeded',
      callType,
      ...(traceId !== undefined ? { traceId } : {}),
    }).catch(() => {});
    budgetExceededKeys.add(exceededKey);
    emitEvent('budget.exceeded', 'critical', { routerId, modelId: model.id, reason, ...(traceId !== undefined ? { traceId } : {}) }, { ...(ctx.log ? { log: ctx.log } : {}) }).catch(() => {});
    throw new BudgetExceededError(model.id);
  }

  // Budget is allowed — check if a previous period was exhausted (new period started)
  if (budgetExceededKeys.delete(exceededKey)) {
    // Clean up threshold dedup for this router:model so it fires again in new period
    for (const k of thresholdFiredKeys) {
      if (k.startsWith(budgetKey + ':')) thresholdFiredKeys.delete(k);
    }
    emitEvent('budget.reset', 'info', { routerId, modelId: model.id, ...(traceId !== undefined ? { traceId } : {}) }, ctx.log ? { log: ctx.log } : {}).catch(() => {});
  }


  // Check if usage is near threshold (≥80%) — only for user-facing completion calls
  if (callType === 'completion' && isCandidate) {
    getLimitUsageSnapshot(model, router, token).then(snapshots => {
      for (const snap of snapshots) {
        if (snap.value > 0 && snap.current / snap.value >= 0.8) {
          // each spend limit warns on its own, even with the same window as the router's or another user's
          const tKey = `${budgetKey}:${snap.level ? `${snap.level}:${snap.user ?? ''}:${snap.group ?? ''}:` : ''}${snap.window}`;
          if (!thresholdFiredKeys.has(tKey)) {
            thresholdFiredKeys.add(tKey);
            emitEvent('budget.threshold_reached', 'warning', {
              routerId, modelId: model.id, metric: snap.metric, window: snap.window,
              current: snap.current, limit: snap.value, pct: Math.round(snap.current / snap.value * 100),
              ...(traceId !== undefined ? { traceId } : {}),
            }, ctx.log ? { log: ctx.log } : {}).catch(() => {});
          }
        }
      }
    }).catch(() => {});
  }
}

/**
 * Settles with `call`, or rejects as soon as `signal` aborts. Adapters cancel their own request on the
 * signal; this holds the caller's time budget also for steps they cannot cancel (token exchange, web sessions).
 */
function abortable<T>(call: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return call;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    call.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

// ─── API pubblica ─────────────────────────────────────────────────────────────

/**
 * Chiamata LLM non-streaming con lifecycle completo.
 *
 * Flusso: checkBudget → chatCompletion → trackUsage (success|error)
 *
 * @throws BudgetExceededError  se il budget è esaurito
 * @throws Error                se la chiamata al provider fallisce
 */
export async function llmChat(
  request: ChatCompletionRequest,
  model: ModelConfig,
  ctx: LLMCallContext,
): Promise<ChatCompletionResponse> {
  const { routerId, callType, traceId, emit, log } = ctx;
  const { req, res } = getPanels(callType);

  model = (await loadEffectiveModel(model.id)) ?? model;

  // Ollama (ROUT-1333): always streamed upstream, so the router timeout bounds the first chunk (not a long
  // reasoning phase) and the record carries the TTFTs. llmStream does budget, trace, usage and breaker.
  if (isOllamaProvider(model.provider)) {
    const { chunks } = await llmStream(request, model, ctx);
    const assembler = createResponseAssembler();
    for await (const chunk of chunks) assembler.push(chunk);
    const { response } = assembler.result();
    if (response === undefined) throw new Error('Empty response from Ollama stream');
    return response as unknown as ChatCompletionResponse;
  }

  request = withMaxOutputTokens(request, ctx);

  await checkBudget(model, ctx);

  const adapter = getProviderAdapter(model);
  const t0 = Date.now();

  const isRouting = callType === 'routing';
  const isExtraCall = callType !== 'completion';
  const systemMsg = isRouting
    ? request.messages?.find((m: { role: string }) => m.role === 'system')
    : undefined;

  emit?.({
    panel: req,
    message: 'model:request',
    details: {
      modelId: model.id,
      ...(isExtraCall ? { callType } : {}),
      provider: model.provider,
      stream: false,
      messageCount: request.messages?.length ?? 0,
      ...(request.max_completion_tokens != null ? { maxTokens: request.max_completion_tokens } : {}),
      ...(request.max_tokens != null ? { maxTokens: request.max_tokens } : {}),
      ...(request.temperature != null ? { temperature: request.temperature } : {}),
      ...callSettingsDetail(ctx),
      ...(ctx.purpose ? { purpose: ctx.purpose } : {}),
    },
    // Prompt text: dropped by publishTrace unless the router opted in. Extra calls
    // (routing, guardrail, judge) carry their whole prompt; the main completion is
    // covered by the content:* phase snapshots.
    ...(systemMsg != null || isExtraCall
      ? {
          content: {
            ...(systemMsg != null ? { systemPrompt: (systemMsg as { role: string; content: string }).content } : {}),
            ...(isExtraCall && request.messages !== undefined ? { messages: request.messages } : {}),
          },
        }
      : {}),
  });

  // Non-streaming: first byte ≡ full response, so the router timeout bounds the whole attempt.
  // ponytail: the router timeout is a race only — the underlying fetch lives on until the SDK timeout.
  const chatTimeoutMs = routerTimeoutMs(model, ctx);
  let chatTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const call = adapter.chatCompletion(request, model, callOptions(ctx, model, ctx.signal));
    const bounded = chatTimeoutMs
      ? Promise.race([
          call,
          new Promise<never>((_, reject) => {
            chatTimer = setTimeout(() => reject(new Error(`Response timeout after ${chatTimeoutMs}ms`)), chatTimeoutMs);
          }),
        ]).finally(() => clearTimeout(chatTimer))
      : call;
    const response = await abortable(bounded, ctx.signal);
    const latencyMs = Date.now() - t0;
    const responseText = isExtraCall
      ? (response.choices?.[0]?.message?.content ?? undefined)
      : undefined;
    const responseJSON = isRouting ? response : undefined;

    const inputTokens = response.usage?.prompt_tokens ?? 0;
    const outputTokens = response.usage?.completion_tokens ?? 0;
    // Only what the provider reported: an absent cache field stays absent (ROUT-1135).
    const cache = readCacheUsage(response.usage);
    const cachedTokens = cache.cachedInputTokens ?? 0;
    // Calculate costs
    const cacheCreationTokens = cache.cacheCreationInputTokens ?? 0;
    const plainInput = inputTokens - cachedTokens - cacheCreationTokens;
    // ponytail: input/output splits below are display-only for the trace panel; the
    // authoritative total is calculateCost (single cost implementation, cache-creation aware).
    const rates = model.cost && ratesFor(model.cost, inputTokens, new Date(t0));
    const inputCostUsd = rates ? (plainInput / 1_000_000) * rates.inputPerMillion : undefined;
    const outputCostUsd = rates ? (outputTokens / 1_000_000) * rates.outputPerMillion : undefined;
    const totalCostUsd = calculateCost(inputTokens, outputTokens, model, new Date(t0), cachedTokens, cacheCreationTokens);
    const outcome = chatOutcome(response);
    // Reasoning tokens (ROUT-1330), same rule as a stream with characters of the returned text as units.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const message = response.choices?.[0]?.message as any;
    const answerText = typeof message?.content === 'string' ? message.content : '';
    const providerReasoning = response.usage?.completion_tokens_details?.reasoning_tokens;
    const reasoning = reasoningUsage({
      outputTokens, ...(providerReasoning !== undefined ? { providerReasoningTokens: providerReasoning } : {}),
      reasoningUnits: reasoningTextOf(message).length, answerUnits: answerText.length,
      zeroWhenAbsent: isOllamaProvider(model.provider), tokensUnknown: response.usage === undefined,
    });

    // ROUT-1336: same entry as a stream emits, so the call detail has the reasoning whatever `reasoningOutput` hides from the client.
    const reasoningText = reasoningTextOf(message);
    if (reasoningText) {
      emit?.({ panel: res, message: 'model:thinking', details: { modelId: model.id }, content: { text: reasoningText } });
    }

    emit?.({
      panel: res,
      message: 'model:success',
      details: {
        modelId: model.id,
        ...billingOf(model),
        ...(isExtraCall ? { callType } : {}),
        ...(ctx.purpose ? { purpose: ctx.purpose } : {}),
        ...outcome,
        // No usage from the provider: the trace says "unknown", never a measured 0 (ROUT-663).
        ...(response.usage === undefined
          ? { tokensUnknown: true }
          : { inputTokens, ...cache, outputTokens, inputCostUsd, outputCostUsd, totalCostUsd }),
        // Not streamed: no first token and no generation speed (ROUT-1297).
        latencyMs,
        ...reasoning,
        inputPerMillion: rates?.inputPerMillion,
        outputPerMillion: rates?.outputPerMillion,
      },
      // Answer text: dropped by publishTrace unless the router opted in.
      ...(responseText != null || responseJSON != null
        ? {
            content: {
              ...(responseText != null ? { responseText } : {}),
              ...(responseJSON != null ? { responseJSON } : {}),
            },
          }
        : {}),
    });

    await trackUsage({
      startedAt: t0,
      ...toolUsageFlags(request),
      ...callerUsageFields(ctx),
      routerId,
      model,
      inputTokens,
      outputTokens,
      ...(response.usage === undefined ? { tokensUnknown: true } : {}),
      ...cache,
      latencyMs,
      ...reasoning,
      outcome: 'success',
      callType,
      ...(traceId !== undefined ? { traceId } : {}),
      ...outcome,
    }).catch(() => {});

    handleProviderResult(model, true, undefined, routerId, log);
    checkModelQuotaAlerts(model, log).catch(() => {});
    return response;
  } catch (err: unknown) {
    const latencyMs = Date.now() - t0;
    redactErrorInPlace(err, [model.apiKey]);
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [model.apiKey]);

    log?.warn({ error: msg, modelId: model.id }, 'llm executor: chat call failed');
    emit?.({ panel: res, message: 'model:error', details: { modelId: model.id, ...billingOf(model), error: msg, latencyMs, ...(ctx.purpose ? { purpose: ctx.purpose } : {}) } });

    const provEvt = isRateLimitError(err) ? 'provider.rate_limited' : 'provider.error';
    emitEvent(provEvt, 'warning', { modelId: model.id, provider: model.provider, routerId, error: msg, ...(traceId !== undefined ? { traceId } : {}) }, log ? { log } : {}).catch(() => {});
    // Every call records its outcome, routing included (ROUT-1086): a 429 on a routing call cools the connection down
    // like a completion does. Our own deadline (the caller aborted the signal) says nothing about the provider: not recorded.
    const fault = faultFromError(model, err);
    if (ctx.signal?.aborted !== true) handleProviderResult(model, false, fault, routerId, log);

    await trackUsage({
      startedAt: t0,
      ...toolUsageFlags(request, fault),
      ...callerUsageFields(ctx),
      routerId,
      model,
      inputTokens: 0,
      outputTokens: 0,
      latencyMs,
      outcome: isUpstreamTimeout(err) ? 'timeout' : 'error',
      errorMessage: msg,
      ...errorStatusOf(err),
      ...(fault.category === 'content-safety' ? { moderationRefusal: true as const } : {}),
      callType,
      ...(traceId !== undefined ? { traceId } : {}),
    }).catch(() => {});

    throw err;
  }
}

/** Risultato di llmStream: TTFT già misurato + generator di chunk */
export interface StreamResult {
  /** Time-to-first-token in millisecondi */
  ttftMs: number;
  /**
   * AsyncGenerator che produce i chunk SSE.
   * Internamente gestisce il tracking di token, latenza e thinking.
   * Deve essere consumato sino alla fine; se interrotto, il finally
   * del generator garantisce comunque il tracciamento usage.
   */
  chunks: AsyncGenerator<StreamChunk>;
}

/**
 * An output chunk carries part of the answer: text, thinking, or a tool call (name or arguments). A role-only,
 * usage-only or stop chunk is not output. Same definition as `isOutputEvent` of the native Anthropic lane (ROUT-1297).
 */
export function isOutputChunk(chunk: StreamChunk): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const delta = (chunk as any)?.choices?.[0]?.delta as any;
  return !!delta && (isAnswerDelta(delta) || reasoningTextOf(delta) !== '');
}

/** The part of an output chunk that is the answer: text or a tool call (name or arguments), not reasoning (ROUT-1330). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isAnswerDelta(delta: any): boolean {
  return (typeof delta.content === 'string' && delta.content !== '')
    || (Array.isArray(delta.tool_calls) && delta.tool_calls.some((t: any) => t?.function?.name || t?.function?.arguments)); // eslint-disable-line @typescript-eslint/no-explicit-any
}

/**
 * Chiamata LLM streaming con lifecycle completo.
 *
 * Attende il primo chunk (misura TTFT), poi restituisce un generator
 * che emette tutti i chunk — incluso il primo. Il tracking viene
 * completato nel finally del generator (successo o errore mid-stream).
 *
 * @throws BudgetExceededError  se il budget è esaurito
 * @throws Error                se il primo chunk non arriva (errore pre-stream)
 */
export async function llmStream(
  request: ChatCompletionRequest,
  model: ModelConfig,
  ctx: LLMCallContext,
  opts: { injectUsage?: boolean } = {},
): Promise<StreamResult> {
  const { routerId, callType, traceId, emit, log } = ctx;
  const { req, res } = getPanels(callType);

  model = (await loadEffectiveModel(model.id)) ?? model;
  request = withMaxOutputTokens(request, ctx);

  await checkBudget(model, ctx);

  const adapter = getProviderAdapter(model);
  const t0 = Date.now();

  emit?.({
    panel: req,
    message: 'model:request',
    details: {
      modelId: model.id,
      provider: model.provider,
      stream: true,
      messageCount: request.messages?.length ?? 0,
      ...(request.max_completion_tokens != null ? { maxTokens: request.max_completion_tokens } : {}),
      ...(request.max_tokens != null ? { maxTokens: request.max_tokens } : {}),
      ...(request.temperature != null ? { temperature: request.temperature } : {}),
      ...callSettingsDetail(ctx),
      ...(ctx.purpose ? { purpose: ctx.purpose } : {}),
    },
  });

  // Inietta stream_options per ricevere i token usage nel chunk finale, solo quando il body
  // upstream non è quello del client (lane Anthropic). La lane OpenAI lo inoltra intatto.
  const streamRequest: ChatCompletionRequest = opts.injectUsage === false
    ? request
    : { ...request, stream_options: { include_usage: true } };

  // Aborted when the client drops mid-stream, so the upstream stops generating (ROUT-809).
  const upstream = new AbortController();
  const iter = adapter.streamCompletion(streamRequest, model, callOptions(ctx, model, upstream.signal))[Symbol.asyncIterator]();

  // Web providers run a multi-request handshake (sentinel/PoW, org + conversation setup) before
  // the first chunk (~4 s), so the router default would always time out. 0 stays "disabled".
  const ttftTimeoutMs = routerTimeoutMs(model, ctx);

  // Attende il primo chunk per poter misurare il TTFT.
  // Se fallisce qui il chiamante può tentare il candidato successivo.
  let firstChunk: IteratorResult<StreamChunk>;
  try {
    // timeoutMs 0 means "no TTFT timeout" and falls through to the untimed await.
    if (ttftTimeoutMs) {
      let timer: ReturnType<typeof setTimeout>;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`TTFT timeout after ${ttftTimeoutMs}ms`)), ttftTimeoutMs);
      });
      firstChunk = await Promise.race([iter.next(), timeoutPromise]).finally(() => clearTimeout(timer!));
    } else {
      firstChunk = await iter.next();
    }
  } catch (err: unknown) {
    void iter.return?.();
    const latencyMs = Date.now() - t0;
    redactErrorInPlace(err, [model.apiKey]);
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [model.apiKey]);
    const isTtftTimeout = msg.startsWith('TTFT timeout');
    log?.warn({ error: msg, modelId: model.id }, isTtftTimeout ? 'llm executor: TTFT timeout' : 'llm executor: stream failed before first chunk');
    emit?.({ panel: res, message: 'model:error', details: { modelId: model.id, ...billingOf(model), error: msg, latencyMs, ...(ctx.purpose ? { purpose: ctx.purpose } : {}) } });
    const provEvt = isRateLimitError(err) ? 'provider.rate_limited' : 'provider.error';
    emitEvent(provEvt, 'warning', { modelId: model.id, provider: model.provider, routerId, error: msg, ...(traceId !== undefined ? { traceId } : {}) }, log ? { log } : {}).catch(() => {});
    const fault = faultFromError(model, err);
    handleProviderResult(model, false, fault, routerId, log);
    await trackUsage({
      startedAt: t0,
      ...toolUsageFlags(request, fault),
      ...callerUsageFields(ctx),
      routerId, model, inputTokens: 0, outputTokens: 0, latencyMs,
      outcome: isTtftTimeout || isUpstreamTimeout(err) ? 'timeout' : 'error',
      errorMessage: msg,
      ...errorStatusOf(err),
      ...(fault.category === 'content-safety' ? { moderationRefusal: true as const } : {}),
      callType,
      ...(traceId !== undefined ? { traceId } : {}),
    }).catch(() => {});
    throw err;
  }

  const ttftMs = Date.now() - t0;

  // ── Generator interno ────────────────────────────────────────────────────
  async function* makeGenerator(): AsyncGenerator<StreamChunk> {
    let inputTokens = 0;
    let outputTokens = 0;
    let cache: CacheUsage = {};
    let thinkingAccum = '';
    let thinkingEmitted = false;
    let contentAccum = '';
    let usageSeen = false;
    let outcome: 'success' | 'error' = 'success';
    let streamErrorStatus: { errorStatus?: number } = {};
    let errorMessage: string | undefined;
    let moderationRefusal = false;
    // First output chunk and output chunk count, for the record's ttft and generation speed (ROUT-1297).
    let firstOutputAt: number | undefined;
    let outputChunks = 0;
    // A chunk with text or a tool call is an ANSWER chunk even when it also carries reasoning; a chunk with only
    // reasoning counts as reasoning. Together they are outputChunks (ROUT-1330).
    let firstAnswerAt: number | undefined;
    let answerChunks = 0;
    let reasoningChunks = 0;
    // completion_tokens_details.reasoning_tokens as the provider reported it; undefined = not reported.
    let providerReasoningTokens: number | undefined;
    const streamOutcome = new StreamCallOutcome();

    function processChunk(chunk: StreamChunk, at: number): void {
      streamOutcome.observe(chunk);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const delta = (chunk as any)?.choices?.[0]?.delta as any;
      const reasoningText = delta ? reasoningTextOf(delta) : '';
      if (delta && isAnswerDelta(delta)) {
        outputChunks++;
        answerChunks++;
        firstOutputAt ??= at;
        firstAnswerAt ??= at;
      } else if (reasoningText !== '') {
        outputChunks++;
        reasoningChunks++;
        firstOutputAt ??= at;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const u = (chunk as any).usage;
      if (u) {
        usageSeen = true;
        inputTokens = u.prompt_tokens ?? inputTokens;
        outputTokens = u.completion_tokens ?? outputTokens;
        providerReasoningTokens = u.completion_tokens_details?.reasoning_tokens ?? providerReasoningTokens;
        cache = { ...cache, ...readCacheUsage(u) };
      }
      thinkingAccum += reasoningText;
      if (typeof delta?.content === 'string' && delta.content !== '' && !thinkingEmitted && thinkingAccum) {
        emit?.({
          panel: res,
          message: 'model:thinking',
          details: { modelId: model.id },
          // Reasoning text: dropped by publishTrace unless the router opted in.
          content: { text: thinkingAccum },
        });
        thinkingEmitted = true;
      }
      if (delta?.content) {
        contentAccum += delta.content as string;
      }
    }

    try {
      if (!firstChunk.done) {
        processChunk(firstChunk.value, t0 + ttftMs);
        yield firstChunk.value;

        let next = await iter.next();
        while (!next.done) {
          processChunk(next.value, Date.now());
          yield next.value;
          next = await iter.next();
        }
      }

      // Emette thinking rimasto se il modello ha solo thought senza produrre testo
      if (thinkingAccum && !thinkingEmitted) {
        emit?.({
          panel: res,
          message: 'model:thinking',
          details: { modelId: model.id },
          // Reasoning text: dropped by publishTrace unless the router opted in.
          content: { text: thinkingAccum },
        });
      }
    } catch (err: unknown) {
      outcome = 'error';
      redactErrorInPlace(err, [model.apiKey]);
      errorMessage = redactSecrets(err instanceof Error ? err.message : String(err), [model.apiKey]);
      log?.error({ error: errorMessage, modelId: model.id }, 'llm executor: stream error mid-stream');
      emit?.({
        panel: res,
        message: 'model:error',
        details: { modelId: model.id, ...billingOf(model), error: errorMessage, latencyMs: Date.now() - t0, ...(ctx.purpose ? { purpose: ctx.purpose } : {}) },
      });
      const provEvt = isRateLimitError(err) ? 'provider.rate_limited' : 'provider.error';
      emitEvent(provEvt, 'warning', { modelId: model.id, provider: model.provider, routerId, error: errorMessage, ...(traceId !== undefined ? { traceId } : {}) }, log ? { log } : {}).catch(() => {});
      const fault = faultFromError(model, err);
      streamErrorStatus = errorStatusOf(err);
      if (fault.category === 'content-safety') moderationRefusal = true;
      handleProviderResult(model, false, fault, routerId, log);
      throw err;
    } finally {
      if (ctx.clientGone?.()) upstream.abort();
      const latencyMs = Date.now() - t0;
      // ponytail: chars/4 estimate when the provider sent no usage (client did not ask for it)
      // Web providers cannot report usage: the record says "unknown" rather than carrying an invented number.
      const tokensUnknown = outcome === 'success' && !usageSeen && getProviderDescriptor(model.provider)?.supportLevel === 'web';
      if (outcome === 'success' && !usageSeen && !tokensUnknown) {
        inputTokens = estimateTokens(JSON.stringify(request.messages ?? []));
        outputTokens = estimateTokens(contentAccum + thinkingAccum);
      }
      const outputTtftMs = firstOutputAt !== undefined ? firstOutputAt - t0 : undefined;
      // Reasoning the provider counted but did not stream as thinking came before the first output chunk.
      const hiddenReasoningTokens = !thinkingAccum && (providerReasoningTokens ?? 0) > 0 ? providerReasoningTokens! : 0;
      const streamed = outputTtftMs !== undefined
        ? {
            ttftMs: outputTtftMs, outputChunks, answerChunks,
            ...(firstAnswerAt !== undefined ? { answerTtftMs: firstAnswerAt - t0 } : {}),
            ...(hiddenReasoningTokens ? { hiddenReasoningTokens } : {}),
          }
        : {};
      // Reasoning tokens (ROUT-1330): a subset of outputTokens, measured on success only.
      const reasoning = outcome === 'success'
        ? reasoningUsage({ outputTokens, ...(providerReasoningTokens !== undefined ? { providerReasoningTokens } : {}), reasoningUnits: reasoningChunks, answerUnits: answerChunks, zeroWhenAbsent: isOllamaProvider(model.provider), tokensUnknown })
        : undefined;
      if (outcome === 'success') {
        const speed = outputTokensPerSec({ outputTokens, latencyMs, ...streamed, tokensUnknown, outcome });

        // Calculate costs
        const plainInput = inputTokens - (cache.cachedInputTokens ?? 0) - (cache.cacheCreationInputTokens ?? 0);
        const rates = model.cost && ratesFor(model.cost, inputTokens, new Date(t0));
        const inputCostUsd = rates ? (plainInput / 1_000_000) * rates.inputPerMillion : undefined;
        const outputCostUsd = rates ? (outputTokens / 1_000_000) * rates.outputPerMillion : undefined;
        const totalCostUsd = calculateCost(inputTokens, outputTokens, model, new Date(t0), cache.cachedInputTokens, cache.cacheCreationInputTokens);

        emit?.({
          panel: res,
          message: 'model:success',
          details: {
            modelId: model.id,
            ...billingOf(model),
            ...(ctx.purpose ? { purpose: ctx.purpose } : {}),
            ...streamOutcome.facts(),
            ...(tokensUnknown
              ? { tokensUnknown: true }
              : {
                  inputTokens,
                  ...cache,
                  outputTokens,
                  ...('value' in speed ? { tokensPerSec: speed.value } : {}),
                  inputCostUsd,
                  outputCostUsd,
                  totalCostUsd,
                }),
            latencyMs,
            ...streamed,
            ...reasoning,
            inputPerMillion: rates?.inputPerMillion,
            outputPerMillion: rates?.outputPerMillion,
          },
          // Streamed answer text: the only place a stream's answer is captured
          // (nothing is buffered on the client path). Dropped by publishTrace unless opted in.
          content: { responseText: contentAccum },
        });
      }
      if (outcome === 'success') handleProviderResult(model, true, undefined, routerId, log);
      await trackUsage({
        startedAt: t0,
        ...toolUsageFlags(request),
        ...callerUsageFields(ctx),
        routerId, model, inputTokens, outputTokens, latencyMs, ...streamed, ...reasoning,
        ...(tokensUnknown ? { tokensUnknown: true } : {}),
        ...cache,
        outcome,
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        ...streamErrorStatus,
        ...(moderationRefusal ? { moderationRefusal: true as const } : {}),
        ...(ctx.clientGone?.() ? { clientAborted: true as const } : {}),
        callType,
        ...(traceId !== undefined ? { traceId } : {}),
        ...(outcome === 'success' ? streamOutcome.facts() : {}),
      }).catch(() => {});
      if (outcome === 'success') checkModelQuotaAlerts(model, log).catch(() => {});
    }
  }

  return { ttftMs, chunks: makeGenerator() };
}

/**
 * Anthropic Messages API call with full lifecycle management.
 *
 * Works with any provider (native Anthropic or OpenAI via adapter):
 *   • checkBudget → adapter.messages() → trackUsage → return response
 *
 * @throws BudgetExceededError  if the budget is exhausted
 * @throws Error                if the adapter does not support messages() or the call fails
 */
export async function llmMessages(
  request: MessagesRequest,
  model: ModelConfig,
  ctx: LLMCallContext,
): Promise<MessagesResponse> {
  const { routerId, callType, traceId, emit, log } = ctx;
  const { req, res } = getPanels(callType);

  model = (await loadEffectiveModel(model.id)) ?? model;

  await checkBudget(model, ctx);

  const adapter = getProviderAdapter(model);
  if (!adapter.messages) {
    throw new Error(`Provider "${model.provider}" does not support the Anthropic messages API.`);
  }

  const t0 = Date.now();

  emit?.({
    panel: req,
    message: 'model:request',
    details: {
      modelId: model.id,
      provider: model.provider,
      stream: false,
      messageCount: request.messages?.length ?? 0,
      maxTokens: request.max_tokens,
    },
  });

  try {
    const response = await adapter.messages(request, model, callOptions(ctx, model));
    const latencyMs = Date.now() - t0;

    const cache = readCacheUsage(response.usage);
    const cachedInputTokens = cache.cachedInputTokens ?? 0;
    const cacheCreationInputTokens = cache.cacheCreationInputTokens ?? 0;
    // The Anthropic shape reports the input outside the cache: the record counts all of it.
    const inputTokens = response.usage.input_tokens + cachedInputTokens + cacheCreationInputTokens;
    const outputTokens = response.usage.output_tokens;

    const plainInput = inputTokens - cachedInputTokens - cacheCreationInputTokens;
    const rates = model.cost && ratesFor(model.cost, inputTokens, new Date(t0));
    const inputCostUsd = rates ? (plainInput / 1_000_000) * rates.inputPerMillion : undefined;
    const outputCostUsd = rates ? (outputTokens / 1_000_000) * rates.outputPerMillion : undefined;
    const totalCostUsd = calculateCost(inputTokens, outputTokens, model, new Date(t0), cachedInputTokens, cacheCreationInputTokens);
    const outcome = messagesOutcome(response);

    emit?.({
      panel: res,
      message: 'model:success',
      details: {
        modelId: model.id,
        ...billingOf(model),
        ...(ctx.purpose ? { purpose: ctx.purpose } : {}),
        ...outcome,
        inputTokens,
        ...cache,
        outputTokens,
        // Not streamed: no first token and no generation speed (ROUT-1297).
        latencyMs,
        inputCostUsd,
        outputCostUsd,
        totalCostUsd,
        inputPerMillion: rates?.inputPerMillion,
        outputPerMillion: rates?.outputPerMillion,
      },
    });

    await trackUsage({
      startedAt: t0,
      ...toolUsageFlags(request),
      ...callerUsageFields(ctx),
      routerId,
      model,
      inputTokens,
      outputTokens,
      ...cache,
      latencyMs,
      outcome: 'success',
      callType,
      ...(ctx.purpose ? { purpose: ctx.purpose } : {}),
      ...(traceId !== undefined ? { traceId } : {}),
      ...outcome,
    }).catch(() => {});

    // llmMessages never called handleProviderResult before Task 7 (no provider.degraded/.recovered
    // events on this path) — only wiring the success-side recordSuccess here (required so a
    // half-open breaker tripped by llmChat/llmStream failures can still close on an Anthropic
    // messages-API success against the same provider); a messages-API failure does NOT record a
    // fault, matching the pre-existing behavior of this function (out of Task 7's stated scope).
    getResilienceStore()?.recordSuccess(resilienceKeys(model).connection);

    return response;
  } catch (err: unknown) {
    const latencyMs = Date.now() - t0;
    redactErrorInPlace(err, [model.apiKey]);
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [model.apiKey]);
    log?.warn({ error: msg, modelId: model.id }, 'llm executor: messages call failed');
    emit?.({ panel: res, message: 'model:error', details: { modelId: model.id, ...billingOf(model), error: msg, latencyMs, ...(ctx.purpose ? { purpose: ctx.purpose } : {}) } });
    await trackUsage({
      startedAt: t0,
      ...toolUsageFlags(request, faultFromError(model, err)),
      ...callerUsageFields(ctx),
      routerId,
      model,
      inputTokens: 0,
      outputTokens: 0,
      latencyMs,
      outcome: isUpstreamTimeout(err) ? 'timeout' : 'error',
      errorMessage: msg,
      ...errorStatusOf(err),
      callType,
      ...(ctx.purpose ? { purpose: ctx.purpose } : {}),
      ...(traceId !== undefined ? { traceId } : {}),
    }).catch(() => {});
    throw err;
  }
}
