import type { FastifyPluginAsync, FastifyReply, FastifyRequest, RouteHandlerMethod } from 'fastify';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import bcrypt from 'bcrypt';
import { v4 as uuidv4 } from 'uuid';
import { generateRouterToken, issueRouterToken } from '../tokens/router-token.js';
import { pingTelemetry } from '../telemetry/telemetry.js';
import { withBilling } from '../usage/billing.js';
import { readConfig, updateConfig, ConfigUpdateAbort, effectivePort } from '../config/loader.js';
import { CONFIG_PATHS } from '../../lib/paths.js';
import { checkPermissions, fixPermissions, isBypassActive } from '../config/permission-guard.js';
import { createSessionToken, verifyToken } from '../auth/jwt.js';
import { findByRefreshToken, issueRefreshToken, revokeAllRefreshTokens, rotateRefreshToken } from '../auth/refresh-tokens.js';
import { generateTotpSecret, verifyTotp, generateBackupCodes, hashBackupCode } from '../auth/totp.js';
import type { ModelTestResult } from '@routerly/shared';
import type { RankingAlgorithmId, RankingDecisionConfig, RouterConfig, RouterToken, RouterMember, UserConfig, RoleConfig, Permission, PricingTier, TokenCost, RoutingPolicy, TokenModelRef, Settings, Limit, ModelCapabilities, GuardrailConfig, PiiConfig, OptimizerConfig, CompactorConfig, RewriteConfig, AuxiliaryRequestsConfig, Message, UsageByModelEntry, TokenTotals, SavingsSummary, UsageSeries, CacheQuotaSummary, ChannelProvider, ProviderConnection, ModelInstance, EffectiveModel, CatalogField, CatalogDefaults, RouterKind, OrchestratorCandidateRef, PrometheusIntegration, Integration, IntegrationTestResult, CallConfig, PassthroughException, PrivacyMetadata, PrivacyRequirements, UsageAlertsConfig } from '@routerly/shared';
import type { UsageRecord as StoredUsageRecord } from '@routerly/shared';
import { detectedGatewayUrl, requestGatewayUrl } from '../../lib/public-url.js';
import { cacheTotals, uncachedInputTokens, outputTokensPerSec, streamedTtftMs, currentPrice, isSubscriptionModel } from '@routerly/shared';
import type { PriceWindow } from '@routerly/shared';
import { validateOrchestratorCandidates } from '../routing/validate-orchestrator.js';
import { validateOrchestratorPolicies } from '../routing/validate-orchestrator-policies.js';
import { validateRoutingModels } from '../routing/validate-routing-models.js';
import { modelNotSelectableBody } from './model-refs.js';
import { mergeRouterModelRows } from './router-model-rows.js';
import { parseRouterSwitches } from './router-switches.js';
import { tokenUserSchema, unknownUserBody } from './token-user.js';
import { toRouterResponse, routerResponseContext } from './router-response.js';
import { routerNameTaken, nameTakenAbort, cloneRouterConfig } from './router-clone.js';
import { validatePassthroughModels, validatePassthroughExceptions, normalizeExceptionIds, newExceptionId } from '../routing/validate-passthrough.js';
import { computeModelHealth } from '../resilience/model-health.js';
import { getProviderDescriptor } from '../provider/descriptor.js';
import { effectiveReasoning, supportsRoutingProfile, isSsoAccount, ssoProviderIdOf, ROUTING_POLICY_TYPES, isDecisionModel, isEmbeddingModel, servingKind, CHANNEL_SECRET_FIELDS, OPTIONAL_CHANNEL_SECRET_FIELDS, CLIENT_REGISTRY, DEFAULT_ROUTER_TIMEOUT_MS, PASSTHROUGH_MODEL_ID, MODEL_STATUSES, modelStatus, isCompletionCall, notificationCategory, normalizeUpdateChannel, normalizeCapabilities, isValidUpdateChannel, UPDATE_CHANNEL_ERROR, suggestRouterSlug, cloneName, sameNameScope, routerClonePermissions, suggestConnectionLabel, LOG_LEVELS, TIMELINE_EVENT_KINDS, SUPPORTED_LANGUAGE_CODES, OPTIMIZER_CATALOG, AUXILIARY_FILTERS, isAuxiliaryFilter, matchesAuxiliary, countAuxiliary } from '@routerly/shared';
import { capabilitiesSchema, toStoredCapabilities, resolveModelKind, instanceKind, reasoningRefusal } from './capabilities.js';
import { catalogFetcher, isProposable } from '../catalog/fetcher.js';
import { syncModelsFromCatalog, syncConnectionsFromCatalog, catalogListEntry, notifyAvailability } from '../catalog/sync.js';
import { z } from 'zod';
import { firstPrometheus, opensMetrics } from '../observability/metrics.js';
import { getTrace, getTraceRouterId, isTraceOpen } from '../trace/store.js';
import { stripStoredTraceContent, withStoredTraceContent, usageStats } from '../config/usageNdjson.js';
import { setTraceLogLevel } from '../trace/console.js';
import { resetTraceExportCache } from '../observability/traces-export.js';
import { encodeRemoteWrite, remoteWriteHeaders } from '../observability/remote-write.js';
import { otlpSignalUrl } from '../observability/otel.js';
import { loadEffectiveModel } from '../reverse-proxy/execute.js';
import { testModelConfig, classifyTestError } from '../provider/model-test.js';
import { mapLimit } from '../../lib/map-limit.js';
import { runConformance } from '../conformance/runner.js';
import { invokerFor } from '../conformance/invoker.js';
import { decisionPolicyFields, rankingAlgorithmSchema, rankingDecisionError, rankingDecisionSchema } from './ranking-decision.js';
import { buildCallSummary } from '../usage/call-summary.js';
import { listEffectiveModels, listEffectiveModelsIncludingDisabled, listOrphanModels } from '../provider/list-effective.js';
import { deleteInstances, findModelUsages } from './instance-delete.js';
import { updateModels, type ModelLists } from './model-store.js';

const ORPHAN_MESSAGE = 'The connection of this model no longer exists. The model cannot route: remove it.';
import { resolveEffectiveModel, defaultUpstreamModelId } from '../provider/resolve.js';
import { isOllamaProvider, refreshDetectedReasoning, refreshDetectedReasoningInBackground } from '../provider/ollama-detect.js';
import { sendTestNotification } from '../notifications/sender.js';
import { validateWebhookUrl } from '../notifications/url-guard.js';
import { emitEvent } from '../notifications/emitter.js';
import { isVisibleToUser, loadInboxScope, markInbox } from './inbox-access.js';
import { ALL_PERMISSIONS, BUILT_IN_ROLES, getEffectiveRoles, resolvePermissions } from '../auth/roles.js';
import { updateChecker } from '../update-checker/update-checker.js';
import { logAudit } from '../audit/logger.js';
import type { AuditEntry } from '../audit/logger.js';
import { ALL_MODULES } from '../index.js';
import { API_ROUTES } from '../../core/tokens.js';
import { connectionsRoutes, buildConnectionCredentials, validateLimits, oauthTokenWhitespaceBody, authFileProblem } from './connections.js';
import { inRouterScope, notAssigned } from './router-scope.js';
import { apiError, forbidden } from '../../lib/api-error.js';
import { limitSchema } from '../budget/limit-schema.js';
import { profilesRoutes } from './profiles.js';
import { experimentsRoutes } from './experiments.js';
import { spendGroupsRoutes, withAffectedSpendLimits } from './spend-groups.js';
import { spendLimitsRoutes } from './spend-limits.js';
import { configTransferRoutes } from '../config-transfer/routes.js';
import { mcpServersRoutes } from './mcp-servers.js';
import { mcpGatewaysRoutes } from './mcp-gateways.js';
import { mcpApiRoutes } from './mcp.js';
import { abortTokenCaller, accessTokenRoutes, limitExpiry, refuseTokenCaller, tokenForbidden } from '../tokens/routes.js';
import { PUBLIC_ROUTES, matchedRoute, routerIdOf, isAuthOptionalRoute, isClosedToTokens, isGuardExemptRoute, isMfaEnrolmentRoute, isPreAuthRoute } from './route-access.js';
import { ssoRoutes } from '../sso/routes.js';
import { ssoSessionExpired } from '../sso/mapping.js';
import { auditRecovery, localLoginDisabled } from '../sso/local-login.js';
import { planRevert, revertRequirements } from '../audit/revert.js';
import { assertRevision, memberRevision, routerRevision, takeRevision, tokenRevision } from './revision.js';
import { diffConfig, recordChange, revertConflictBody, expectedMismatch, ROUTER_CHANGE_FIELDS, SETTINGS_CHANGE_FIELDS, type AuthVia } from '../audit/config-changes.js';
import { authenticateToken, authenticateTokenById, rolePermissions, recordTokenUse, audienceOf, routerScope, type TokenAuth } from '../tokens/tokens.js';
import { consumeInternalKey, injectAsCaller, INTERNAL_KEY_PREFIX } from '../mcp/management-client.js';
import { assertIdFree, assertTokensFree, importFields, importToken, isRefusal, queueTokenWrite } from './config-import.js';
import { getOptimizerRegistry } from '../optimizers/registry.js';
import { routerCacheSettings } from '../optimizers/prompt-cache.js';
import { callConfigSchema, invalidCallConfigBody } from '../routing/call-config.js';
import { privacyMetadataSchema, privacyRequirementsSchema } from '../routing/privacy.js';
import { buildPrivacyDiagnostics } from '../routing/privacy-diagnostics.js';
import { guardrailConfigSchema, piiConfigSchema, optimizerConfigSchema, optimizerStepSchema, compactorConfigSchema, rewriteConfigSchema, auxiliaryRequestsSchema, policyConfigErrorBody, validationFailedBody, withFields, pricingScheduleError, quotaConsumptionAlertSchema, usageAlertsSchema, quotaConsumptionQuerySchema, usageAggregateQuerySchema } from './schemas.js';
import { runPreview } from '../optimizers/preview.js';
import { resolveOptimizerProfile, resolveSecurityProfile, applyProfiles, listProfiles, CUSTOM_PROFILE_ID } from '../routing/profiles/store.js';
import * as llmlingua2Model from '../optimizers/llmlingua2/model.js';
import { computeSavings, computeSeries, seriesBucket } from '../usage/savings.js';
import { cacheSwitchSummary, cacheSwitchSeries } from '../usage/cacheSwitch.js';
import { readActivity, activityStats } from '../usage/activity.js';
import { DEFAULT_TRACE_CONTENT_RETENTION_HOURS, getSweepStatus } from '../usage/sweep-status.js';
import { narrowedRetentionFields } from '../usage/retention-narrowing.js';
import { listInFlight } from '../trace/inflight.js';
import { getModelLimitStatus, modelLimits, startOfPeriod } from '../budget/budget.js';
import { groupTimeline, filterGroups, timelineTotals, requestSummary, knownCost, unpricedCalls, unknownCostCalls, unknownTokenCalls, subscriptionFields, emptyTokenTotals, addTokens, namesConfiguredModel } from '../usage/timeline.js';
import { HOUR_MS, quotaConsumption } from '../usage/quota-consumption.js';
import { cacheQuotaSummary } from '../usage/cache-metrics.js';
import { usageAlertsReadout } from '../usage/usage-alerts.js';
import { periodWindow, csvSet, tagFilters, filterWindow, filterModelTokenOutcome, filterTypes, filterUsage, experimentFilter, type UsageFilter } from '../usage/filter.js';
import { aggregateUsage, median, p95 } from '../usage/aggregate.js';
import { isClientConfiguratorEnabled } from '../clients/module.js';
import {
  isModuleEnabled,
  isAlwaysOn,
} from '../../core/modules/registry.js';

export { inRouterScope };

const { version: pkgVersion } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf-8')) as { version: string };

const GITHUB_OWNER = 'Inebrio';
const GITHUB_REPO  = 'Routerly';


/**
 * URLs the service is actually reachable at, derived from the configured bind
 * host. A wildcard bind expands to every IPv4 interface (loopback included);
 * any other host is reachable at that address only, so advertising the LAN
 * addresses there would be a lie.
 */
/** Advisory only: unregistered model ids may be valid (unmapped / externally managed), so they warn, never reject. */
async function unknownModelWarnings(models: { modelId: string }[]): Promise<string[] | undefined> {
  const all = await listEffectiveModelsIncludingDisabled();
  const known = new Set(all.map(m => m.id));
  const decision = new Set(all.filter(isDecisionModel).map(m => m.id));
  const ids = [...new Set(models.map(m => m.modelId))].filter(id => id !== PASSTHROUGH_MODEL_ID);
  const warnings = [
    ...ids.filter(id => !known.has(id)).map(id => `Model "${id}" is not in the model registry`),
    ...ids.filter(id => decision.has(id)).map(id => `Model "${id}" is a decision model and cannot serve chat requests`),
  ];
  return warnings.length ? warnings : undefined;
}

/** ROUT-553: a policy with an unknown `type` is a 400. */
function unknownPolicyTypeError(policies: { type: string }[] | undefined): string | undefined {
  const bad = (policies ?? []).filter(p => !(ROUTING_POLICY_TYPES as readonly string[]).includes(p.type)).map(p => p.type);
  return bad.length ? `Unknown routing policy type: ${bad.join(', ')} (valid: ${ROUTING_POLICY_TYPES.join(', ')})` : undefined;
}

/** Types of the routing fields of PUT /api/routers/:id (null already taken out as "clear"); extra keys on rows and policies are left to the checks after. */
const routerRoutingFieldsSchema = z.object({
  routingModelId: z.string().optional(),
  fallbackRoutingModelIds: z.array(z.string()).optional(),
  models: z.array(z.object({ modelId: z.string(), prompt: z.string().nullish() })).optional(),
  policies: z.array(z.object({ type: z.string(), enabled: z.boolean().optional() })).optional(),
});


/** ROUT-553: ids that are not in the registry (passthrough sentinel and ids already stored excluded) are rejected with 400. */
async function unknownModelError(models: { modelId: string }[], alreadyStored: string[] = []): Promise<string | undefined> {
  const known = new Set((await listEffectiveModelsIncludingDisabled()).map(m => m.id));
  const bad = [...new Set(models.map(m => m.modelId))].filter(id => id !== PASSTHROUGH_MODEL_ID && !known.has(id) && !alreadyStored.includes(id));
  return bad.length ? `Unknown model id: ${bad.join(', ')}` : undefined;
}

/** Validates a router's `rewrite` body: the shape, then that an enabled rewrite names a known model. */
async function parseRewrite(raw: unknown): Promise<{ data: RewriteConfig } | { error: Record<string, unknown> }> {
  const parsed = rewriteConfigSchema.safeParse(raw);
  if (!parsed.success) return { error: validationFailedBody('Invalid rewrite config', parsed.error) };
  const cfg = parsed.data as RewriteConfig;
  if (cfg.enabled && cfg.modelId) {
    const ids = new Set((await listEffectiveModelsIncludingDisabled()).map(m => m.id));
    if (!ids.has(cfg.modelId)) return { error: { error: 'validation_failed', message: `modelId "${cfg.modelId}" is not a known model`, fields: [{ path: 'modelId', message: 'unknown model' }] } };
    const bad = (cfg.fallbackModelIds ?? []).find(id => !ids.has(id));
    if (bad) return { error: { error: 'validation_failed', message: `fallback model "${bad}" is not a known model`, fields: [{ path: 'fallbackModelIds', message: 'unknown model' }] } };
  }
  return { data: cfg };
}

/** Validates a router's `auxiliaryRequests` body: the shape, the kind, then that every dedicated model is a known chat model. */
async function parseAuxiliaryRequests(raw: unknown, kind: RouterKind): Promise<{ data: AuxiliaryRequestsConfig } | { error: Record<string, unknown> }> {
  const parsed = auxiliaryRequestsSchema.safeParse(raw);
  if (!parsed.success) return { error: validationFailedBody('Invalid auxiliaryRequests', parsed.error, 'auxiliaryRequests') };
  const cfg = parsed.data as AuxiliaryRequestsConfig;
  const fail = (message: string, path: string, fieldMessage: string) => ({ error: { error: 'validation_failed', message, fields: [{ path, message: fieldMessage }] } });
  if (kind !== 'router') return fail('auxiliaryRequests only applies to routers of kind router', 'auxiliaryRequests', 'only routers of kind router route models');
  if (cfg.enabled && cfg.serveWith === 'models') {
    const models = new Map((await listEffectiveModelsIncludingDisabled()).map(m => [m.id, m]));
    for (const [i, id] of (cfg.modelIds ?? []).entries()) {
      const m = models.get(id);
      const path = `auxiliaryRequests.modelIds[${i}]`;
      if (!m) return fail(`Unknown model id: ${id}`, path, 'unknown model');
      if (servingKind(m) !== 'chat') return fail(`Model "${id}" is not a chat model`, path, 'not a chat model');
    }
  }
  return { data: cfg };
}

/** Validates a router's `compactor` body: the shape, then (only when on) that the llm-summary models name known models. */
async function parseCompactor(raw: unknown): Promise<{ data: CompactorConfig } | { error: Record<string, unknown> }> {
  const parsed = compactorConfigSchema.safeParse(raw);
  if (!parsed.success) return { error: validationFailedBody('Invalid compactor config', parsed.error, 'compactor') };
  const cfg = parsed.data as CompactorConfig;
  if (cfg.enabled && cfg.summaryModelId && cfg.policies.some(p => p.id === 'llm-summary' && p.enabled)) {
    const ids = new Set((await listEffectiveModelsIncludingDisabled()).map(m => m.id));
    if (!ids.has(cfg.summaryModelId)) return { error: { error: 'validation_failed', message: `summaryModelId "${cfg.summaryModelId}" is not a known model`, fields: [{ path: 'compactor.summaryModelId', message: 'unknown model' }] } };
    const bad = (cfg.summaryFallbackModelIds ?? []).find(id => !ids.has(id));
    if (bad) return { error: { error: 'validation_failed', message: `summary fallback model "${bad}" is not a known model`, fields: [{ path: 'compactor.summaryFallbackModelIds', message: 'unknown model' }] } };
  }
  return { data: cfg };
}


/** A usage record as the API returns it: the input outside the cache is derived here, absent when the cache was not measured (ROUT-1135). */
function withUncachedInput<T extends Pick<StoredUsageRecord, 'inputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens'>>(r: T): T & { uncachedInputTokens?: number } {
  const uncached = uncachedInputTokens(r);
  return uncached === undefined ? r : { ...r, uncachedInputTokens: uncached };
}

export function listeningAddresses(host: string, port: number): string[] {
  if (host !== '0.0.0.0' && host !== '::' && host !== '') return [`http://${host}:${port}`];
  const addresses = Object.values(networkInterfaces())
    .flat()
    .filter((n): n is NonNullable<typeof n> => n !== undefined && n.family === 'IPv4')
    .map(n => n.address);
  return [...new Set(['127.0.0.1', ...addresses])].map(a => `http://${a}:${port}`);
}

const BCRYPT_ROUNDS = 12;

const isValidTimeout = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;

const NESTED_COST_KEYS = ['inputPerMillion', 'outputPerMillion', 'cachePerMillion', 'cacheWritePerMillion', 'pricingTiers', 'pricingSchedule'] as const;

/**
 * ROUT-661: GET returns pricing as `cost: {...}`; accept the same shape on POST/PUT by hoisting it
 * onto the flat fields, so catalog pinning and merge logic stay unchanged. Returns the 400 body or null.
 */
function hoistNestedCost(body: Record<string, unknown>): { error: 'validation_failed'; message: string; fields: { path: string; message: string }[] } | null {
  const fail = (message: string, path: string) => ({ error: 'validation_failed' as const, message, fields: [{ path, message }] });
  if (body.cost === undefined) return null;
  const cost = body.cost;
  // `cost: null` = price not tracked (ROUT-547), the same state as a model without a stored cost.
  if (cost === null) { body.priceUntracked = true; delete body.cost; return null; }
  if (typeof cost !== 'object' || Array.isArray(cost)) return fail('cost must be an object', 'cost');
  for (const [key, value] of Object.entries(cost as Record<string, unknown>)) {
    if (!(NESTED_COST_KEYS as readonly string[]).includes(key)) return fail(`cost.${key} is not supported`, `cost.${key}`);
    if (key === 'pricingTiers' || key === 'pricingSchedule') {
      if (!Array.isArray(value)) return fail(`cost.${key} must be an array`, `cost.${key}`);
    } else if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      return fail(`cost.${key} must be a non-negative number`, `cost.${key}`);
    }
    if (body[key] !== undefined && JSON.stringify(body[key]) !== JSON.stringify(value)) {
      return fail(`${key} given both flat and in cost with different values`, `cost.${key}`);
    }
    body[key] = value;
  }
  delete body.cost;
  return null;
}

/**
 * The stored `cost` of a POST/PUT (ROUT-547). Absent cost = price not tracked, never 0. `cost: null` (hoisted to
 * `priceUntracked`) removes it. A price needs input AND output: one without the other (and none stored) is a 400
 * with `fields`. PUT merges onto the stored cost: an omitted field is unchanged, `cachePerMillion: null` removes it,
 * a full pricing body (input+output) replaces the tiers; time windows are kept unless `pricingSchedule` is sent
 * (`[]` removes them).
 */
export function buildCost(
  body: { inputPerMillion?: number; outputPerMillion?: number; cachePerMillion?: number | null; cacheWritePerMillion?: number; pricingTiers?: PricingTier[]; pricingSchedule?: PriceWindow[]; priceUntracked?: boolean },
  existing: ModelInstance | undefined,
): { cost: TokenCost | undefined } | { error: string; fields: string[] } {
  const priced = [body.inputPerMillion, body.outputPerMillion, body.cachePerMillion, body.cacheWritePerMillion, body.pricingTiers, body.pricingSchedule].some(v => v !== undefined);
  if (body.priceUntracked) {
    if (priced) return { error: 'cost: null (price not tracked) cannot be combined with price fields', fields: ['cost'] };
    return { cost: undefined };
  }
  const prev = existing?.cost;
  if (!priced) return { cost: prev };
  const input = body.inputPerMillion ?? prev?.inputPerMillion;
  const output = body.outputPerMillion ?? prev?.outputPerMillion;
  if (input === undefined || output === undefined) {
    return { error: 'A price needs inputPerMillion and outputPerMillion together', fields: [input === undefined ? 'inputPerMillion' : 'outputPerMillion'] };
  }
  const { cachePerMillion: _c, pricingTiers: _t, pricingSchedule: _s, ...rest } = prev ?? { inputPerMillion: input, outputPerMillion: output };
  const fullBody = body.inputPerMillion !== undefined && body.outputPerMillion !== undefined;
  const cache = body.cachePerMillion === undefined ? _c : body.cachePerMillion ?? undefined;
  const tiers = body.pricingTiers !== undefined ? body.pricingTiers : fullBody ? undefined : _t;
  // Unlike the tiers, a full price keeps the windows: only `[]` removes them, so a client that does not know
  // the field (an older dashboard or CLI sends input+output on every save) never drops them silently.
  const schedule = body.pricingSchedule !== undefined ? body.pricingSchedule : _s;
  const cacheWrite = body.cacheWritePerMillion ?? (rest as TokenCost).cacheWritePerMillion;
  return {
    cost: {
      inputPerMillion: input,
      outputPerMillion: output,
      ...(cache !== undefined ? { cachePerMillion: cache } : {}),
      ...(cacheWrite !== undefined ? { cacheWritePerMillion: cacheWrite } : {}),
      ...(tiers?.length || (!fullBody && tiers !== undefined) ? { pricingTiers: tiers } : {}),
      ...(schedule?.length ? { pricingSchedule: schedule } : {}),
    },
  };
}

/**
 * Catalog sync only skips fields pinned in fieldOverrides. A client that sends no `fieldOverrides`
 * (CLI, raw API) has set its explicit values on purpose: pin the ones that are new or differ from
 * `existing`. A client that sends `fieldOverrides` (dashboard) manages the pins itself.
 */
function inferFieldOverrides(
  body: {
    inputPerMillion?: number; outputPerMillion?: number; cachePerMillion?: number | null; cacheWritePerMillion?: number;
    pricingTiers?: PricingTier[]; pricingSchedule?: PriceWindow[]; contextWindow?: number;
    fieldOverrides?: Partial<Record<CatalogField, boolean>>;
  },
  existing?: ModelInstance,
  /** Capabilities the request sets (`value` undefined = cleared); omit when the request leaves them alone. */
  capabilities?: { value: ModelCapabilities | undefined },
): Partial<Record<CatalogField, boolean>> | undefined {
  if (body.fieldOverrides !== undefined) return body.fieldOverrides;
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const pinned: Partial<Record<CatalogField, boolean>> = {};
  if (body.inputPerMillion !== undefined && body.inputPerMillion !== existing?.cost?.inputPerMillion) pinned.inputPerMillion = true;
  if (body.outputPerMillion !== undefined && body.outputPerMillion !== existing?.cost?.outputPerMillion) pinned.outputPerMillion = true;
  if (body.cachePerMillion !== undefined && body.cachePerMillion !== existing?.cost?.cachePerMillion) pinned.cachePerMillion = true;
  if (body.cacheWritePerMillion !== undefined && body.cacheWritePerMillion !== existing?.cost?.cacheWritePerMillion) pinned.cacheWritePerMillion = true;
  if (body.pricingTiers?.length && !same(body.pricingTiers, existing?.cost?.pricingTiers)) pinned.pricingTiers = true;
  if (body.pricingSchedule?.length && !same(body.pricingSchedule, existing?.cost?.pricingSchedule)) pinned.pricingSchedule = true;
  if (body.contextWindow && body.contextWindow !== existing?.contextWindow) pinned.contextWindow = true;
  if (capabilities && !same(capabilities.value, existing?.capabilities && normalizeCapabilities(existing.capabilities))) pinned.capabilities = true;
  if (!Object.keys(pinned).length) return existing?.fieldOverrides;
  return { ...existing?.fieldOverrides, ...pinned };
}

/** A write that sets the model kind pins its capabilities, even when the client manages its own pins (ROUT-1106). */
function pinKind(overrides: Partial<Record<CatalogField, boolean>> | undefined, pin: boolean): Partial<Record<CatalogField, boolean>> | undefined {
  return pin ? { ...overrides, capabilities: true } : overrides;
}

/**
 * Non-secret EffectiveModel/ModelConfig fields safe to serialize in /api/models responses.
 * resolveEffectiveModel spreads connection.credentials verbatim into the model (adapters
 * need the ciphertext/plaintext at runtime), so ANY credential field for ANY provider
 * (current or future — aws/azure/vertex/oauth/web ciphertext, plaintext apiKey, etc.) could
 * otherwise leak. Allowlisting is the only approach that can't silently regress when a new
 * provider adds its own credential field name: anything not in this list is dropped.
 */
const MODEL_SAFE_FIELDS = [
  'id', 'name', 'provider', 'connectionId', 'endpoint', 'upstreamModelId',
  'cost', 'contextWindow', 'limits', 'globalThresholds', 'capabilities', 'timeout',
  'fieldOverrides', 'catalogDefaults', 'detectedDefaults', 'privacy', 'effectivePrivacy', 'enabled', 'source', 'isNew', 'unavailable', 'unavailableBy', 'orphan', 'conformance', 'connectionEnabled',
  // Non-secret connection config fields (identifiers/region/resource names, not credentials)
  'awsAccessKeyId', 'awsRegion', 'azureResourceName', 'azureDeploymentId', 'azureApiVersion',
  'vertexProjectId', 'vertexLocation',
] as const satisfies readonly (keyof EffectiveModel)[];

/** `stored` = the instance's capabilities before the runtime clamp (the effective model's are already clamped). */
function redactModelSecrets(model: EffectiveModel, stored: ModelCapabilities | undefined = model.capabilities): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of MODEL_SAFE_FIELDS) {
    if (model[f] !== undefined) out[f] = model[f];
  }
  // What the upstream declares about reasoning (ROUT-1324): `detected` is the probe's answer, `effective` the one shared reading of it.
  delete out['detectedDefaults'];
  if (model.detectedDefaults !== undefined) out['detected'] = model.detectedDefaults;
  out['effective'] = effectiveReasoning({
    stored,
    detectedDefaults: model.detectedDefaults,
    catalogCapabilities: model.catalogDefaults?.capabilities,
    capabilitiesPinned: model.fieldOverrides?.capabilities === true,
  });
  out['enabled'] = model.enabled !== false;
  // Only subscription models say so (ROUT-1337); a pay-per-use model has no field.
  if (isSubscriptionModel(model)) out['billing'] = 'subscription';
  // Undeclared capabilities are `null`, like the other optional values a PUT can clear (ROUT-413).
  out['capabilities'] = model.capabilities ?? null;
  const price = currentPrice(model.cost, new Date());
  if (price) out['currentPrice'] = price;
  // What the model is for (ROUT-1106), read from the capability flags and the upstream id: never stored.
  out['kind'] = servingKind({ id: model.upstreamModelId || model.id, capabilities: model.capabilities });
  // Flat aliases of the last conformance run (ROUT-723); `conformance` stays the full record.
  if (model.conformance) {
    out.verifiedCapabilities = model.conformance.verified;
    out.verifiedAt = model.conformance.verifiedAt;
  }
  return out;
}

const modelStateBodySchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(1000)
    .refine(ids => new Set(ids).size === ids.length, { message: 'ids must be unique' }),
  enabled: z.boolean(),
});

const CATALOG_FIELDS: readonly CatalogField[] = [
  'inputPerMillion', 'outputPerMillion', 'cachePerMillion', 'cacheWritePerMillion', 'pricingTiers', 'pricingSchedule', 'contextWindow', 'capabilities',
];

/**
 * A field that goes from pinned to unpinned takes the catalog value (or is removed if the catalog lacks it) right away (not at the next sync),
 * unless the same request sets it explicitly. Mutates `instance`.
 */
function applyCatalogReset(
  instance: ModelInstance,
  existing: ModelInstance,
  overrides: Partial<Record<CatalogField, boolean>> | undefined,
  body: Record<string, unknown>,
): void {
  const defaults = instance.catalogDefaults;
  if (!defaults) return;
  for (const f of CATALOG_FIELDS) {
    if (existing.fieldOverrides?.[f] !== true || overrides?.[f] === true) continue;
    if (body[f] !== undefined) continue;
    // Same rule as the sync: a field the catalog does not carry is removed (contextWindow: 0 = unknown).
    if (f === 'contextWindow') instance.contextWindow = defaults[f] ?? 0;
    else if (f === 'capabilities') {
      // The catalog never carries the default reasoning level: kept, as the sync keeps it (ROUT-1322).
      const level = instance.capabilities?.thinkingLevel;
      const caps = level ? { ...defaults[f], thinkingLevel: level } : defaults[f];
      if (caps === undefined) delete instance.capabilities; else instance.capabilities = caps;
    }
    else {
      const cost = { ...instance.cost } as Record<string, unknown>;
      if (defaults[f] === undefined) delete cost[f];
      else cost[f] = defaults[f];
      // No price left (input/output not published by the catalog): price not tracked, never 0.
      if (cost.inputPerMillion === undefined || cost.outputPerMillion === undefined) delete instance.cost;
      else instance.cost = cost as unknown as TokenCost;
    }
  }
}

/** The router an audit entry is about, when it is a router action (details.id), else undefined. */
function auditRouterId(e: AuditEntry): string | undefined {
  const id = e.details?.['id'] ?? e.details?.['routerId'];
  return typeof id === 'string' && e.action.startsWith('router:') ? id : undefined;
}

function auditChangesVisible(req: FastifyRequest, e: AuditEntry): boolean {
  const rid = auditRouterId(e);
  return rid === undefined || inRouterScope(req, rid);
}

function withoutChanges(e: AuditEntry): AuditEntry {
  if (!e.details || !('changes' in e.details)) return e;
  const { changes: _c, ...details } = e.details;
  return { ...e, details };
}

function auditActor(req: FastifyRequest): { id: string; email: string; endpoint: string } {
  return { id: req.dashUser?.id ?? 'unknown', email: req.dashUser?.email ?? 'unknown', endpoint: `${req.method} ${req.url}` };
}

/** A date-time without a zone (`2026-12-01T10:00:00`) is UTC, like every other instant of the API, not the server's local time (ROUT-1097). Date-only values are left alone. */
// ── Notification channel validation (U5) ──────────────────────────────────────
const CHANNEL_PROVIDERS = [
  'smtp', 'ses', 'sendgrid', 'azure', 'google',
  'webhook', 'slack', 'teams', 'pagerduty', 'discord', 'dashboard',
] as const;

const channelTargetsSchema = z.object({
  roles:       z.array(z.string()).max(200).optional(),
  permissions: z.array(z.enum(ALL_PERMISSIONS as [string, ...string[]])).max(200).optional(),
  users:       z.array(z.string()).max(200).optional(),
}).strict();

/**
 * Validates a NotificationChannel: enforces a known provider, optional events
 * and targets, and a string id/name. Provider-specific fields (host, apiKey…)
 * pass through unvalidated — they are exercised by the channel's own sender.
 */
const notificationChannelSchema = z.object({
  id:              z.string().min(1).optional(),
  name:            z.string().optional(),
  provider:        z.enum(CHANNEL_PROVIDERS),
  events:          z.array(z.string()).max(50).optional(),
  cooldownSeconds: z.number().int().min(0).optional(),
  routers:        z.array(z.string()).optional(),
  targets:         channelTargetsSchema.optional(),
}).passthrough();

const notificationsConfigSchema = z.object({
  channels: z.array(notificationChannelSchema).max(100).optional(),
}).passthrough();

const REDACT_MARKER = '********';

export const INTEGRATION_TEST_TIMEOUT_MS = 10_000;

/** AbortController + setTimeout, not AbortSignal.timeout: fake timers can drive it in tests. */
async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INTEGRATION_TEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}



/** SSRF guard on the delivery URL of a channel; returns the error message, or null when fine. */
function channelUrlError(channel: Record<string, unknown>): string | null {
  const url = channel['provider'] === 'webhook' ? channel['url'] : channel['webhookUrl'];
  if (!['webhook', 'teams', 'discord'].includes(channel['provider'] as string) || typeof url !== 'string' || !url) return null;
  try { validateWebhookUrl(url); return null; } catch (e) { return (e as Error).message; }
}

/**
 * Returns a shallow copy of the channel with all non-empty secret fields
 * replaced by REDACT_MARKER. Fields absent or empty in the stored config
 * are omitted from the copy (they carry no info anyway).
 */
function redactChannel(channel: Record<string, unknown>): Record<string, unknown> {
  const provider = channel['provider'] as ChannelProvider | undefined;
  if (!provider) return { ...channel };
  const secrets = CHANNEL_SECRET_FIELDS[provider] ?? [];
  const out: Record<string, unknown> = { ...channel };
  for (const field of secrets) {
    const v = out[field];
    if (v && typeof v === 'string' && v.length > 0) {
      out[field] = REDACT_MARKER;
    } else if (v === undefined || v === '') {
      delete out[field];
    }
  }
  return out;
}

/** Settings safe to send to clients: channel secrets and the metrics token are masked. */
function redactSettings<T extends Settings>(settings: T): T {
  const out: T = { ...settings };
  if (out.notifications?.channels) {
    out.notifications = {
      ...out.notifications,
      channels: out.notifications.channels.map(c => redactChannel(c as unknown as Record<string, unknown>)) as unknown as typeof out.notifications.channels,
    };
  }
  if (out.prometheusAuthToken) out.prometheusAuthToken = REDACT_MARKER;
  return out;
}

/**
 * Inverse of redactChannel for round-trips: secret fields still carrying
 * REDACT_MARKER take the stored value of the channel with the same id
 * (dropped when there is none).
 */
function restoreChannelSecrets(incoming: Array<Record<string, unknown>>, stored: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return incoming.map(ch => {
    const secrets = CHANNEL_SECRET_FIELDS[ch['provider'] as ChannelProvider] ?? [];
    const old = stored.find(s => s['id'] === ch['id']);
    const out = { ...ch };
    for (const field of secrets) {
      if (out[field] !== REDACT_MARKER) continue;
      if (typeof old?.[field] === 'string' && old[field]) out[field] = old[field];
      else delete out[field];
    }
    return out;
  });
}

async function hashPassword(p: string): Promise<string> {
  return bcrypt.hash(p, BCRYPT_ROUNDS);
}

/**
 * Verifies a plaintext password against a stored hash.
 * Handles legacy unsalted SHA-256 hashes transparently and returns an upgraded
 * bcrypt hash so the caller can persist the migration on the fly.
 */
async function verifyPassword(
  plain: string,
  stored: string,
): Promise<{ ok: boolean; upgradedHash?: string }> {
  if (stored.startsWith('$2b$') || stored.startsWith('$2a$')) {
    return { ok: await bcrypt.compare(plain, stored) };
  }
  // Legacy: unsalted SHA-256
  const legacy = createHash('sha256').update(plain).digest('hex');
  if (legacy === stored) {
    return { ok: true, upgradedHash: await bcrypt.hash(plain, BCRYPT_ROUNDS) };
  }
  return { ok: false };
}


/** Router fields the PUT clears when sent as null (ROUT-1205); the object ones (guardrails, callConfig...) already did. */
const CLEARABLE_ROUTER_FIELDS = ['routingModelId', 'fallbackRoutingModelIds', 'policies', 'rankingAlgorithm', 'rankingDecision', 'traceContent', 'moderationFallback', 'quotaPriority', 'quotaLastResort', 'keepModelInToolLoop', 'auxiliaryRequests', 'reasoningOutput'] as const;

/** RLY-702: the error of `forwardUnreadableRequests`, on POST and PUT. */
const forwardUnreadableBody = (message: string) =>
  ({ error: 'validation_failed', message: 'Invalid forwardUnreadableRequests', fields: [{ path: 'forwardUnreadableRequests', message }] });
const FORWARD_UNREADABLE_KIND = 'only routers of kind router and passthrough forward requests';

/** ROUT-1340: `reasoningOutput` is 'standard' or 'hide' (null clears it on PUT, ignored on POST). */
const reasoningOutputInvalid = (v: unknown): { error: string; message: string; fields: { path: string; message: string }[] } | undefined =>
  v === undefined || v === null || v === 'standard' || v === 'hide' ? undefined
    : { error: 'validation_failed', message: 'Invalid reasoningOutput', fields: [{ path: 'reasoningOutput', message: "expected 'standard' or 'hide'" }] };
/** Optional settings the PUT clears when sent as null (ROUT-1205). Required ones (port, host, dashboardEnabled, logLevel) and channel keep rejecting null with 400. */
const CLEARABLE_SETTINGS: (keyof Settings)[] = ['metricsEnabled', 'publicUrl', 'requireMfa', 'providerRepos', 'usageRetention', 'traceContentRetentionHours'];

// ── Module augmentation ───────────────────────────────────────────────────────
declare module 'fastify' {
  interface FastifyRequest {
    dashUser: { id: string; email: string; roleId: string; permissions: Permission[]; routerIds: Set<string> | null } | null;
    /** Set only when the request authenticated with a management-API token. */
    tokenExpiresAt?: string;
    /** How the caller authenticated, for the audit trail (ROUT-1204). Absent = a dashboard session. */
    authVia?: AuthVia;
    /** Set only on a creation call of the configuration import (ROUT-1316, see injectForImport). */
    configImport?: boolean;
  }
}

/** Anti-escalation: caller may only grant/touch permissions it holds itself (admin holds all). */
function requireCovers(req: FastifyRequest, needed: Permission[], reply: FastifyReply): boolean {
  const have = req.dashUser?.permissions ?? [];
  const missing = needed.filter(p => !have.includes(p));
  if (missing.length === 0) return true;
  reply.status(403).send(apiError('permission_not_held', { permissions: missing.join(', ') }));
  audit(req, 'privilege-escalation', 'forbidden', { missing });
  return false;
}

function audit(req: FastifyRequest, action: string, result: AuditEntry['result'], details?: Record<string, unknown>): void {
  void logAudit({
    userId: req.dashUser?.id ?? 'unknown',
    email: req.dashUser?.email ?? 'unknown',
    endpoint: `${req.method} ${req.url}`,
    action,
    result,
    ...(details !== undefined ? { details } : {}),
  });
}

/**
 * Captured prompt/answer text leaves the API only for a holder of `trace:read`
 * (ROUT-439); every other caller gets the same trace without it. Viewing text is audited.
 */
function traceForViewer<E extends { content?: unknown }>(req: FastifyRequest, entries: E[] | undefined, id: string): E[] | undefined {
  if (!entries) return entries;
  if (!entries.some(e => e.content)) return entries;
  if (req.dashUser?.permissions.includes('trace:read')) {
    audit(req, 'trace:content-view', 'success', { id });
    return entries;
  }
  return entries.map(({ content: _content, ...e }) => e as E);
}

/** TTFT timeout accepts any non-negative integer; 0 disables the timeout entirely. */
function rejectInvalidTimeout(timeoutMs: number | undefined, reply: FastifyReply): boolean {
  if (timeoutMs === undefined || (Number.isInteger(timeoutMs) && timeoutMs >= 0)) return false;
  reply.status(400).send({ error: 'timeoutMs must be a non-negative integer in milliseconds (0 disables the timeout)' });
  return true;
}

/** Token metadata of a router is listed only for callers who can read or manage tokens. */
function showsTokens(req: FastifyRequest): boolean {
  return (['token:read', 'token:write', 'router:write'] as Permission[]).some(p => req.dashUser?.permissions.includes(p));
}

/** 400 of an enabled quota consumption alert on a router that serves no model itself (ROUT-1062). */
const quotaAlertKindBody = () => ({ error: 'validation_failed', message: 'quotaConsumptionAlert only applies to routers of kind router', fields: [{ path: 'quotaConsumptionAlert.enabled', message: 'only routers of kind router serve models' }] });

/** 400 of an enabled consumption alert on a router that serves no model itself (ROUT-1275). */
const usageAlertsKindBody = () => ({ error: 'validation_failed', message: 'usageAlerts only applies to routers of kind router', fields: [{ path: 'usageAlerts', message: 'only routers of kind router serve models' }] });
type UsageAlertsInput = z.infer<typeof usageAlertsSchema> | UsageAlertsConfig | null | undefined;
const anyUsageAlertOn = (a: UsageAlertsInput) => a?.quotaRate?.enabled === true || a?.cacheWrites?.enabled === true;
/** `{}` and alerts on a router of another kind are stored as no alerts. */
const storedUsageAlerts = (a: UsageAlertsInput, kind: RouterKind) =>
  kind === 'router' && a && (a.quotaRate || a.cacheWrites) ? { usageAlerts: a as UsageAlertsConfig } : {};

/** Message of the 422 `data_loss_unconfirmed` (ROUT-1243). */
const DATA_LOSS_MSG = 'This retention is stricter than the current one: records beyond the new limit are deleted within a minute and undoing the change does not bring them back. Send confirmDataLoss: true to confirm.';

/** Message of the 422 `security_disable_unconfirmed` (ROUT-924). */
const SECURITY_OFF_MSG = 'Turning security off stops guardrails and PII on this router. Send confirmDisableSecurity: true to confirm.';

/** Usage records of the routers the caller may reach (ROUT-596). */
async function scopedUsage(req: FastifyRequest) {
  const ids = req.dashUser?.routerIds;
  const records = await readConfig('usage');
  const [instances, connections] = await Promise.all([readConfig('instances'), readConfig('connections')]);
  return withBilling(ids ? records.filter(r => ids.has(r.routerId)) : records, { instances, connections });
}

function requirePerm(req: FastifyRequest, perm: Permission, reply: FastifyReply, alsoAllowed: Permission[] = []): boolean {
  if (![perm, ...alsoAllowed].some(p => req.dashUser?.permissions.includes(p))) {
    forbidden(reply, perm);
    audit(req, perm, 'forbidden');
    return false;
  }
  return true;
}

/**
 * Email-provider channels need a recipient to test against. When the caller
 * supplies none, default to the requesting user's own email so a one-click
 * test works. Native/webhook/dashboard providers ignore the recipient.
 */
const EMAIL_TEST_PROVIDERS = new Set(['smtp', 'ses', 'sendgrid', 'azure', 'google']);
function resolveTestRecipient(provider: string, to: string | undefined, fallback: string): string {
  if (to && to.trim()) return to.trim();
  return EMAIL_TEST_PROVIDERS.has(provider) ? fallback : '';
}

const createModelBodySchema = z.object({
  id: z.string().min(1),
  provider: z.string().min(1),
});

const previewBodySchema = z.object({
  routerId: z.string().optional(),
  // Model the sample is addressed to. Only `headroom` reads it, to size its
  // budget against that model's context window exactly as it would live.
  model: z.string().optional(),
  sampleMessages: z.array(z.any()).min(1),
  // Omitted: the service runs the pipeline the router really uses (its assigned
  // optimizer profile, else its saved custom steps). Sent: those exact steps,
  // so unsaved custom edits can be previewed.
  steps: z.array(optimizerStepSchema).optional(),
});

// Security assignment to preview, same grammar as PUT /api/routers/:id/profiles:
// omitted = what the router uses now, a string = that profile, null = profile
// mode with no profile, { mode: 'custom' } = the router's saved inline rules.
const securityPreviewBodySchema = z.object({
  routerId: z.string().min(1),
  security: z.union([z.string(), z.null(), z.object({ mode: z.literal('custom') })]).optional(),
});

/** Refusal of a `/metrics` change that gives new access (see `opensMetrics`): its bearer never expires. */
const METRICS_FROM_SESSION = 'API tokens cannot open /metrics or set its bearer: use a signed-in session';

/** Unsafe file set already announced to operators; reset once the files are safe again. */
let announcedUnsafe = '';

export const apiRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.decorateRequest('dashUser', null);

  // A route's `updateConfig` mutator throws this to abort the write and reply
  // with a specific status/body (B2 fix) — one place to unwrap it, instead of
  // a try/catch at every call site. `proper-lockfile`'s ELOCKED (retry budget
  // exhausted under heavy concurrent write load) is turned into a clean,
  // retryable 503 instead of leaking as a raw unhandled 500.
  fastify.setErrorHandler(async (err, _req, reply) => {
    if (err instanceof ConfigUpdateAbort) return reply.status(err.status).send(err.body);
    if ((err as NodeJS.ErrnoException).code === 'ELOCKED') {
      return reply.status(503).send(apiError('config_busy'));
    }
    throw err;
  });

  // ─── Permission hard-block (RTR-04, ROUT-793) ─────────────────────────────
  // Re-stats the secrets files on every /api/* request (except the exempt routes,
  // see route-access.ts) and hard-blocks while any is unsafe. Pre-auth routes are blocked in an
  // `onRequest` hook with 423. Everything else is blocked after the auth `preHandler`:
  // anonymous callers get 401 (no file names), callers who cannot fix the problem
  // (no settings:write) get 403 without the file list, the others 423.
  const guardBlocked = async (req: FastifyRequest, reply: FastifyReply) => {
    if (isGuardExemptRoute(matchedRoute(req))) return;

    if (isBypassActive()) {
      fastify.log.warn(`[permission-guard] ROUTERLY_SKIP_PERMISSION_CHECK is set — skipping permission check for ${req.method} ${req.url}.`);
      return;
    }

    const status = await checkPermissions();
    if (!status.blocked) {
      announcedUnsafe = '';
      return;
    }

    const files = status.unsafe.filter(u => u.severity === 'secret').map(u => u.file);
    if (files.join(',') !== announcedUnsafe) {
      announcedUnsafe = files.join(',');
      void emitEvent('system.permissions_unsafe', 'critical', { files }, { log: req.log });
    }
    fastify.log.warn(`[permission-guard] Blocking ${req.method} ${req.url} — unsafe permissions on secrets file(s): ${files.join(', ')}.`);
    if (req.dashUser && !req.dashUser.permissions.includes('settings:write')) {
      return forbidden(reply, 'settings:write');
    }
    // `files` also stays at the top level: the dashboard's permission modal reads it.
    return reply.status(423).send({ ...apiError('unsafe_permissions', { files: files.join(', ') }), files });
  };

  // Routes the auth preHandler does not authenticate: guarded here, before it.
  fastify.addHook('onRequest', async (req, reply) => {
    if (isPreAuthRoute(matchedRoute(req))) return guardBlocked(req, reply);
  });

  await fastify.register(connectionsRoutes);
  await fastify.register(profilesRoutes);
  await fastify.register(experimentsRoutes);
  await fastify.register(spendGroupsRoutes);
  await fastify.register(spendLimitsRoutes);
  await fastify.register(configTransferRoutes);
  await fastify.register(mcpServersRoutes);
  await fastify.register(mcpGatewaysRoutes);
  await fastify.register(mcpApiRoutes);
  await fastify.register(accessTokenRoutes);
  await fastify.register(ssoRoutes);

  // Mount routes contributed via the API_ROUTES registry (e.g. resilience/routes.ts).
  // tryResolve, not resolve: the registry is only present once apiModule has registered
  // through the kernel — tests that mount apiRoutes on a bare Fastify() without decorating
  // `fastify.kernel` (e.g. connections.test.ts) must keep working with zero contributed routes.
  const contributedRoutes = fastify.kernel?.container.tryResolve(API_ROUTES);
  for (const route of contributedRoutes?.ordered() ?? []) {
    // RouteContribution['handler'] is typed with `unknown` params/return for module-boundary
    // decoupling (contributors don't import fastify types); Fastify's real handler signature is
    // structurally narrower, so a cast is required here.
    fastify.route({ method: route.method, url: route.url, handler: route.handler as RouteHandlerMethod });
  }

  // Initialize catalog fetcher with configured repos on startup
  readConfig('settings').then((s: Settings) => {
    if (s.providerRepos?.length) catalogFetcher.setRepos(s.providerRepos);
  }).catch(() => {});

  /**
   * Locked change of one account (ROUT-607): `change` gets the current record and list, so every
   * check it makes holds for what is written. It throws ConfigUpdateAbort to refuse; returning the
   * record it was given writes nothing. `change` must not mutate its arguments.
   */
  async function updateUser(userId: string, change: (user: UserConfig, users: UserConfig[]) => UserConfig): Promise<UserConfig> {
    let result!: UserConfig;
    await updateConfig('users', (users) => {
      const user = users.find(u => u.id === userId);
      if (!user) throw new ConfigUpdateAbort(404, apiError('user_not_found'));
      result = change(user, users);
      return result === user ? users : users.map(u => (u === user ? result : u));
    });
    return result;
  }

  // ─── POST /api/auth/login ────────────────────────────────────────────────────
  fastify.post<{ Body: { email: string; password: string } }>('/api/auth/login', async (req, reply) => {
    const { email, password } = req.body;
    if (await localLoginDisabled()) return reply.status(403).send(apiError('local_login_disabled'));
    const [users, customRoles] = await Promise.all([readConfig('users'), readConfig('roles')]);
    const userIndex = users.findIndex(u => u.email === email);
    if (userIndex === -1 || !users[userIndex]!.passwordHash) return reply.status(401).send(apiError('invalid_credentials')); // SSO accounts have no password
    const { ok, upgradedHash } = await verifyPassword(password, users[userIndex]!.passwordHash);
    if (!ok) {
      void emitEvent('auth.login_failed', 'warning', { email, userId: users[userIndex]!.id }, { log: req.log });
      return reply.status(401).send(apiError('invalid_credentials'));
    }
    const user = users[userIndex]!;

    // Not awaited: an audit entry that cannot be written must not stop the login an emergency recovery is for.
    void auditRecovery().catch((err: unknown) => req.log.warn({ err }, 'password login recovery not audited'));

    // Migrate legacy hash on the fly
    if (upgradedHash) {
      // Locked update: a plain write of this read would drop a session issued meanwhile (ROUT-827).
      // Only while the hash is still the one verified: a password changed meanwhile stays.
      await updateConfig('users', (all) => (all.some((u) => u.id === user.id && u.passwordHash === user.passwordHash)
        ? all.map((u) => (u.id === user.id ? { ...u, passwordHash: upgradedHash } : u))
        : all));
    }

    // If 2FA is enabled, defer JWT issuance
    if (user.totpEnabled) {
      return reply.status(202).send({ requiresTotp: true, userId: user.id });
    }

    const allRoles = getEffectiveRoles(customRoles);
    const permissions = resolvePermissions(user.roleId, allRoles);
    const token = createSessionToken(user.id, user.roleId);
    // Issue a permanent refresh token and persist its hash
    const { refreshToken } = await issueRefreshToken(user.id);
    return reply.send({ token, refreshToken, user: { id: user.id, email: user.email, role: user.roleId, permissions, totpEnabled: !!user.totpEnabled, ...(user.language ? { language: user.language } : {}) } });
  });

  // ─── POST /api/auth/2fa/verify ───────────────────────────────────────────────
  fastify.post<{ Body: { userId: string; token?: string; backupCode?: string } }>('/api/auth/2fa/verify', async (req, reply) => {
    const { userId, token: totpToken, backupCode } = req.body;
    if (!userId || (!totpToken && !backupCode)) {
      return reply.status(400).send(apiError('required_fields', { fields: 'userId, token, backupCode' }, [{ path: 'userId', message: 'required, with token or backupCode' }]));
    }
    if (await localLoginDisabled()) return reply.status(403).send(apiError('local_login_disabled'));
    const [users, customRoles] = await Promise.all([readConfig('users'), readConfig('roles')]);
    const userIndex = users.findIndex(u => u.id === userId);
    if (userIndex === -1) return reply.status(401).send(apiError('invalid_credentials'));
    const user = users[userIndex]!;
    if (!user.totpEnabled || !user.totpSecret) {
      return reply.status(400).send(apiError('two_factor_not_enabled'));
    }

    let verified = false;

    if (totpToken) {
      verified = verifyTotp(user.totpSecret, totpToken);
    } else if (backupCode) {
      const hash = hashBackupCode(backupCode);
      // Consume the backup code (one-time use), checked and removed under the same lock.
      await updateConfig('users', (all) => all.map((u) => {
        if (u.id !== user.id || !u.backupCodes?.includes(hash)) return u;
        verified = true;
        return { ...u, backupCodes: u.backupCodes.filter((c) => c !== hash) };
      }));
    }

    if (!verified) return reply.status(401).send(apiError('totp_invalid'));

    const allRoles = getEffectiveRoles(customRoles);
    const permissions = resolvePermissions(user.roleId, allRoles);
    const sessionToken = createSessionToken(user.id, user.roleId);
    const { refreshToken } = await issueRefreshToken(user.id);
    return reply.send({ token: sessionToken, refreshToken, user: { id: user.id, email: user.email, role: user.roleId, permissions, totpEnabled: true, ...(user.language ? { language: user.language } : {}) } });
  });

  // ─── POST /api/auth/refresh ─────────────────────────────────────────────────
  fastify.post<{ Body: { refreshToken?: string } }>('/api/auth/refresh', async (req, reply) => {
    const { refreshToken } = req.body ?? {};
    if (!refreshToken) return reply.status(401).send(apiError('refresh_token_required'));

    const [users, customRoles] = await Promise.all([readConfig('users'), readConfig('roles')]);
    const user = findByRefreshToken(users, refreshToken);
    if (!user) return reply.status(401).send(apiError('refresh_token_invalid'));
    if (user.suspendedAt) return reply.status(401).send(apiError('account_suspended'));
    // SSO accounts go back to the IdP when their system is off or gone, or the last IdP login is older than its sessionMaxHours (ROUT-626).
    if (isSsoAccount(user)) {
      const provider = (await readConfig('ssoProviders')).find((p) => p.id === ssoProviderIdOf(user));
      if (ssoSessionExpired(user, provider)) {
        await revokeAllRefreshTokens(user.id);
        return reply.status(401).send(apiError('sso_reauth_required'));
      }
    } else if (await localLoginDisabled()) {
      return reply.status(401).send(apiError('local_login_disabled'));
    }
    const allRoles = getEffectiveRoles(customRoles);
    const permissions = resolvePermissions(user.roleId, allRoles);
    const token = createSessionToken(user.id, user.roleId);

    // Rotate this client's refresh token: the other sessions of the account keep theirs
    const newRefreshToken = await rotateRefreshToken(user.id, refreshToken);
    if (!newRefreshToken) return reply.status(401).send(apiError('refresh_token_invalid'));

    return reply.send({ token, refreshToken: newRefreshToken, user: { id: user.id, email: user.email, role: user.roleId, permissions } });
  });

  // ─── POST /api/auth/2fa/setup ────────────────────────────────────────────────
  fastify.post('/api/auth/2fa/setup', async (req, reply) => {
    if (refuseTokenCaller(req, reply)) return reply;
    const secret = generateTotpSecret();
    const { plain, hashed } = generateBackupCodes();

    // Store secret and hashed backup codes — NOT enabled yet (requires confirm).
    // An account with two-factor on keeps its secret: it is changed by disable (which asks for a code) first.
    const user = await updateUser(req.dashUser!.id, u => {
      if (u.totpEnabled) throw new ConfigUpdateAbort(409, apiError('two_factor_already_enabled'));
      return { ...u, totpSecret: secret, backupCodes: hashed, totpEnabled: false };
    });
    const qrUrl = `otpauth://totp/Routerly:${encodeURIComponent(user.email)}?secret=${secret}&issuer=Routerly`;

    return reply.send({ secret, qrUrl, backupCodes: plain });
  });

  // ─── POST /api/auth/2fa/confirm ──────────────────────────────────────────────
  fastify.post<{ Body: { token: string } }>('/api/auth/2fa/confirm', async (req, reply) => {
    if (refuseTokenCaller(req, reply)) return reply;
    const { token: totpToken } = req.body;
    if (!totpToken) return reply.status(400).send(apiError('required_fields', { fields: 'token' }, [{ path: 'token', message: 'required' }]));

    await updateUser(req.dashUser!.id, user => {
      if (!user.totpSecret) throw new ConfigUpdateAbort(400, apiError('two_factor_setup_not_started'));
      if (!verifyTotp(user.totpSecret, totpToken)) throw new ConfigUpdateAbort(400, apiError('totp_invalid'));
      return { ...user, totpEnabled: true };
    });
    return reply.send({ ok: true });
  });

  // ─── POST /api/auth/2fa/disable ──────────────────────────────────────────────
  fastify.post<{ Body: { token?: string; backupCode?: string } }>('/api/auth/2fa/disable', async (req, reply) => {
    if (refuseTokenCaller(req, reply)) return reply;
    const { token: totpToken, backupCode } = req.body;
    if (!totpToken && !backupCode) return reply.status(400).send(apiError('required_fields', { fields: 'token, backupCode' }, [{ path: 'token', message: 'token or backupCode is required' }]));

    await updateUser(req.dashUser!.id, user => {
      if (!user.totpEnabled || !user.totpSecret) throw new ConfigUpdateAbort(400, apiError('two_factor_not_enabled'));
      const verified = totpToken
        ? verifyTotp(user.totpSecret, totpToken)
        : (user.backupCodes ?? []).includes(hashBackupCode(backupCode!));
      if (!verified) throw new ConfigUpdateAbort(401, apiError('totp_invalid'));
      const { totpSecret: _s, totpEnabled: _e, backupCodes: _b, ...rest } = user;
      return rest;
    });
    return reply.send({ ok: true });
  });

  // ─── GET /api/auth/2fa/backup-codes ─────────────────────────────────────────
  fastify.post<{ Body: { token: string } }>('/api/auth/2fa/backup-codes', async (req, reply) => {
    if (refuseTokenCaller(req, reply)) return reply;
    const { token: totpToken } = req.body;
    if (!totpToken) return reply.status(400).send(apiError('required_fields', { fields: 'token' }, [{ path: 'token', message: 'required' }]));

    const { plain, hashed } = generateBackupCodes();
    await updateUser(req.dashUser!.id, user => {
      if (!user.totpEnabled || !user.totpSecret) throw new ConfigUpdateAbort(400, apiError('two_factor_not_enabled'));
      if (!verifyTotp(user.totpSecret, totpToken)) throw new ConfigUpdateAbort(401, apiError('totp_invalid'));
      return { ...user, backupCodes: hashed };
    });
    return reply.send({ backupCodes: plain });
  });

  // ─── Setup endpoints (public, no auth required) ─────────────────────────────
  fastify.get('/api/setup/status', async (_req, reply) => {
    const users = await readConfig('users');
    const hasAdmin = users.some(u => u.roleId === 'admin');
    return reply.send({ needsSetup: !hasAdmin });
  });

  fastify.post<{ Body: { email: string; password: string } }>('/api/setup/first-admin', async (req, reply) => {
    const hasAdmin = (users: UserConfig[]) => users.some(u => u.roleId === 'admin');
    const alreadyDone = apiError('setup_already_completed');
    // Checked here too: a public route must not pay for a password hash once setup is done.
    if (hasAdmin(await readConfig('users'))) return reply.status(403).send(alreadyDone);
    const { email, password } = req.body;
    if (!email || !password) {
      const fields = [...(email ? [] : ['email']), ...(password ? [] : ['password'])];
      return reply.status(400).send(apiError('required_fields', { fields: fields.join(', ') }, fields.map(path => ({ path, message: 'required' }))));
    }
    const user: UserConfig = {
      id: uuidv4(),
      email,
      passwordHash: await hashPassword(password),
      roleId: 'admin',
      routerIds: [],
    };
    await updateConfig('users', users => {
      if (hasAdmin(users)) throw new ConfigUpdateAbort(403, alreadyDone);
      return [...users, user];
    });
    const token = createSessionToken(user.id, user.roleId);
    return reply.status(201).send({ token, user: { id: user.id, email: user.email, role: user.roleId } });
  });

  // ─── Auth middleware for every route of this plugin not listed as public ─────
  const authenticate = async (req: FastifyRequest, reply: FastifyReply) => {
    const route = matchedRoute(req);
    if (PUBLIC_ROUTES.has(route)) return;
    const unauth = () => (isAuthOptionalRoute(route) ? undefined : reply.status(401).send(apiError('unauthorized')));
    const suspended = () => reply.status(401).send(apiError('account_suspended'));

    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return unauth();
    }
    const jwtToken = authHeader.slice(7);

    // A user assigned to specific routers cannot touch the others (ROUT-596). An unknown id stays a 404.
    const outsideAssignment = async () => {
      const id = routerIdOf(req);
      return id !== undefined && !inRouterScope(req, id) && (await readConfig('routers')).some(p => p.id === id);
    };

    // A request authenticated by a personal token: an API token, or an MCP tool calling in-process.
    // It acts with scope ∩ owner's role and may not mint tokens, change credentials or touch 2FA.
    // Answers true when the request may go on; otherwise the refusal has been sent.
    const refused = (auth: { reason: string }) => (auth.reason === 'suspended' ? suspended() : unauth());
    const actAsToken = async (auth: Extract<TokenAuth, { ok: true }>, via: AuthVia['via']): Promise<boolean> => {
      if (isClosedToTokens(req.method, route)) {
        tokenForbidden(reply);
        return false;
      }
      req.dashUser = { id: auth.user.id, email: auth.user.email, roleId: auth.user.roleId, permissions: auth.permissions, routerIds: routerScope(auth.user, await readConfig('routers')) };
      if (await outsideAssignment()) {
        notAssigned(reply);
        return false;
      }
      if (auth.token.expiresAt) req.tokenExpiresAt = auth.token.expiresAt;
      req.authVia = { via, tokenId: auth.token.id };
      return true;
    };

    if (jwtToken.startsWith(INTERNAL_KEY_PREFIX)) {
      // MCP in-process call (ROUT-1093). The use of the token is already recorded at the MCP entry.
      const call = consumeInternalKey(jwtToken, req.method, req.url);
      if (!call) return unauth();
      if (call.configImport) req.configImport = true;
      if (!call.tokenId) {
        // An undo called by a dashboard session (ROUT-1205): acts as the user, with the role's permissions.
        const user = (await readConfig('users')).find(u => u.id === call.userId);
        if (!user) return unauth();
        if (user.suspendedAt) return suspended();
        req.dashUser = { id: user.id, email: user.email, roleId: user.roleId, permissions: await rolePermissions(user), routerIds: routerScope(user, await readConfig('routers')) };
        if (await outsideAssignment()) return notAssigned(reply);
        return;
      }
      const auth = await authenticateTokenById(call.userId, call.tokenId);
      if (!auth.ok) return refused(auth);
      return (await actAsToken(auth, call.via === 'session' ? 'mcp' : call.via)) ? undefined : reply;
    }

    if (audienceOf(jwtToken) === 'api') {
      const auth = await authenticateToken(jwtToken, 'api');
      if (!auth.ok) return refused(auth);
      if (!(await actAsToken(auth, 'api_token'))) return reply;
      void recordTokenUse(`${req.method} ${req.url}`, auth.user, auth.token);
      return;
    }

    const payload = verifyToken(jwtToken);
    if (!payload) return unauth();

    const userId = payload['sub'] as string;
    const [users, customRoles] = await Promise.all([readConfig('users'), readConfig('roles')]);
    const user = users.find(u => u.id === userId);
    if (!user) return unauth();
    if (user.suspendedAt) return suspended(); // SSO login refused (ROUT-626)

    const allRoles = getEffectiveRoles(customRoles);
    req.dashUser = { id: userId, email: user.email, roleId: user.roleId, permissions: resolvePermissions(user.roleId, allRoles), routerIds: routerScope(user, await readConfig('routers')) };

    if (await outsideAssignment()) return notAssigned(reply);

    // requireMfa: a user without 2FA may only reach identity + 2FA enrolment routes.
    if (!user.totpEnabled && !isSsoAccount(user) && !isMfaEnrolmentRoute(route)) {
      const settings = await readConfig('settings');
      if (settings?.requireMfa === true) {
        return reply.status(403).send(apiError('mfa_required'));
      }
    }
  };
  fastify.addHook('preHandler', async (req, reply) => {
    await authenticate(req, reply);
    if (reply.sent || isPreAuthRoute(matchedRoute(req))) return;
    return guardBlocked(req, reply);
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // MODULES
  // ══════════════════════════════════════════════════════════════════════════════

  fastify.get('/api/modules', async (req, reply) => {
    if (!requirePerm(req, 'modules:read', reply)) return;
    const records = await readConfig('modules');
    const list = ALL_MODULES.map((m) => ({
      id: m.manifest.id,
      version: m.manifest.version,
      enabled: isModuleEnabled(records, m.manifest.id),
      alwaysOn: isAlwaysOn(m.manifest.id),
      dependsOn: Object.keys(m.manifest.dependsOn ?? {}),
    }));
    return reply.send(list);
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // MODELS
  // ══════════════════════════════════════════════════════════════════════════════

  fastify.get<{ Querystring: { status?: string } }>('/api/models', async (req, reply) => {
    if (!requirePerm(req, 'model:read', reply)) return;
    const { status } = req.query;
    if (status !== undefined && !(MODEL_STATUSES as readonly string[]).includes(status)) {
      const message = `status must be one of: ${MODEL_STATUSES.join(', ')}`;
      return reply.status(400).send({ error: 'validation_failed', message, fields: [{ path: 'status', message }] });
    }
    const models = await listEffectiveModelsIncludingDisabled();
    // Orphans (connection gone) are listed too, so they can be seen and removed.
    const orphans = await listOrphanModels();
    // Strip secrets before sending to client (use /api/models/:id/apikey to retrieve)
    const all = [...models, ...orphans];
    const stored = new Map((await readConfig('instances')).map(i => [i.id, i.capabilities]));
    const listed = (status === undefined ? all : all.filter(m => modelStatus(m) === status)).map(m => redactModelSecrets(m, stored.get(m.id)));
    return reply.send(await withAffectedSpendLimits(req, 'modelId', listed));
  });

  // One model, same shape as the list entry (ROUT-1324). An orphan is shown too, like in the list.
  fastify.get<{ Params: { id: string } }>('/api/models/:id', async (req, reply) => {
    if (!requirePerm(req, 'model:read', reply)) return;
    const model = (await loadEffectiveModel(req.params.id)) ?? (await listOrphanModels()).find(m => m.id === req.params.id);
    if (!model) return reply.status(404).send({ error: 'Not found' });
    const stored = (await readConfig('instances')).find(i => i.id === req.params.id)?.capabilities;
    return reply.send((await withAffectedSpendLimits(req, 'modelId', [redactModelSecrets(model, stored)]))[0]);
  });

  // Runs the Ollama reasoning probe again for one model (ROUT-1324). Writes `detectedDefaults` only, never the capabilities.
  fastify.post<{ Params: { id: string } }>('/api/models/:id/detect', async (req, reply) => {
    if (!requirePerm(req, 'model:write', reply)) return;
    const id = req.params.id;
    const instance = (await readConfig('instances')).find(i => i.id === id);
    if (!instance) return reply.status(404).send({ error: 'Not found' });
    const connection = (await readConfig('connections')).find(c => c.id === instance.connectionId);
    if (!connection) return reply.status(409).send({ error: ORPHAN_MESSAGE });
    if (!isOllamaProvider(connection.providerId)) {
      return reply.status(400).send({ error: 'validation_failed', message: 'Reasoning detection is available for Ollama models only', fields: [{ path: 'id', message: 'not an Ollama model' }] });
    }
    if (connection.enabled === false) return reply.status(409).send({ error: 'The connection of this model is disabled: enable it to probe the model' });
    const summary = await refreshDetectedReasoning({ modelIds: [id] });
    const failure = summary.failed.find(f => f.modelId === id);
    if (failure) {
      audit(req, 'model:detect', 'error', { id, reason: failure.reason });
      return reply.status(502).send({ error: 'detect_failed', reason: failure.reason, message: `Ollama did not answer the reasoning probe (${failure.reason}); the previous detected value is kept` });
    }
    const updated = (await readConfig('instances')).find(i => i.id === id) ?? instance;
    audit(req, 'model:detect', 'success', { id, changed: summary.detected.includes(id) });
    return reply.send({
      changed: summary.detected.includes(id),
      detected: updated.detectedDefaults ?? null,
      effective: effectiveReasoning({
        stored: updated.capabilities,
        detectedDefaults: updated.detectedDefaults,
        catalogCapabilities: updated.catalogDefaults?.capabilities,
        capabilitiesPinned: updated.fieldOverrides?.capabilities === true,
      }),
    });
  });

  // Bulk enable/disable. Acting on a model clears its `isNew` mark. All-or-nothing: one unknown id writes nothing.
  fastify.post<{ Body: unknown }>('/api/models/state', async (req, reply) => {
    if (!requirePerm(req, 'model:write', reply)) return;
    const parsed = modelStateBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });
    const { ids, enabled } = parsed.data;
    const target = new Set(ids);
    const updated = await updateConfig('instances', (instances) => {
      const known = new Set(instances.map(i => i.id));
      const unknown = ids.filter(id => !known.has(id));
      if (unknown.length) throw new ConfigUpdateAbort(404, { error: `Unknown model(s): ${unknown.join(', ')}`, unknown });
      return instances.map(i => {
        if (!target.has(i.id)) return i;
        const { isNew: _acted, autoDisabled: _manual, ...rest } = i;
        return { ...rest, enabled };
      });
    });
    audit(req, enabled ? 'model:enable' : 'model:disable', 'success', { ids });
    const connections = new Map((await readConfig('connections')).map(c => [c.id, c]));
    const models = updated.filter(i => target.has(i.id) && connections.has(i.connectionId))
      .map(i => resolveEffectiveModel(i, connections.get(i.connectionId)!));
    const stored = new Map(updated.map(i => [i.id, i.capabilities]));
    return reply.send({ models: models.map(m => redactModelSecrets(m, stored.get(m.id))) });
  });

  fastify.post<{
    Body: {
      id: string; name?: string; provider: string; endpoint: string;
      apiKey?: string; cfClearance?: string; cloneFrom?: string; upstreamModelId?: string;
      azureResourceName?: string; azureDeploymentId?: string; azureApiVersion?: string;
      awsRegion?: string; awsAccessKeyId?: string; awsSecretAccessKey?: string; awsSessionToken?: string;
      vertexProjectId?: string; vertexLocation?: string; vertexServiceAccountKey?: string;
      connectionId?: string;
      /** Both absent (or `cost: null`) = price not tracked; one without the other is a 400. */
      inputPerMillion?: number; outputPerMillion?: number; priceUntracked?: boolean;
      cachePerMillion?: number;
      cacheWritePerMillion?: number;
      contextWindow?: number;
      /** Upstream timeout in ms (positive integer); PUT accepts null to reset to default */
      timeout?: number | null;
      pricingTiers?: PricingTier[];
      /** Time-of-day price windows (ROUT-1041); `[]` removes them */
      pricingSchedule?: PriceWindow[];
      limits?: Limit[];
      /** `null` or `{}` clears the stored capabilities */
      capabilities?: ModelCapabilities | null;
      /** chat | embedding | decision (ROUT-1106): written as the capability flags */
      kind?: string;
      fieldOverrides?: Partial<Record<CatalogField, boolean>>;
      catalogDefaults?: CatalogDefaults;
      /** Own privacy override of this model; PUT accepts null to clear it. */
      privacy?: PrivacyMetadata | null;
      /** @deprecated use limits */ dailyBudget?: number;
      /** @deprecated use limits */ weeklyBudget?: number;
      /** @deprecated use limits */ monthlyBudget?: number;
    }
  }>('/api/models', async (req, reply) => {
    if (!requirePerm(req, 'model:write', reply)) return;
    const parsedBody = createModelBodySchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      const issue = parsedBody.error.issues[0]!;
      return reply.status(400).send({ error: `${issue.path.join('.') || 'body'}: ${issue.message}` });
    }
    const costError = hoistNestedCost(req.body as Record<string, unknown>);
    if (costError) return reply.status(400).send(costError);
    if (req.body.timeout !== undefined && req.body.timeout !== null && !isValidTimeout(req.body.timeout)) {
      return reply.status(400).send({ error: 'timeout must be a positive integer (ms)' });
    }
    const parsedPrivacy = privacyMetadataSchema.nullable().optional().safeParse(req.body.privacy);
    if (!parsedPrivacy.success) return reply.status(400).send({ error: 'Invalid privacy', details: parsedPrivacy.error.flatten() });
    const capsParsed = req.body.capabilities == null ? undefined : capabilitiesSchema.safeParse(req.body.capabilities);
    if (capsParsed && !capsParsed.success) {
      return reply.status(400).send({ error: `capabilities: ${capsParsed.error.issues[0]!.message}` });
    }
    const bodyCaps = capsParsed?.success ? toStoredCapabilities(capsParsed.data) : undefined;
    const kindRes = resolveModelKind({
      kind: req.body.kind, declared: capsParsed?.success ? capsParsed.data : undefined, base: bodyCaps,
      upstreamId: req.body.upstreamModelId ?? defaultUpstreamModelId(req.body.id), provider: req.body.provider, create: true,
    });
    if ('error' in kindRes) return reply.status(400).send(kindRes.error);
    const limitsError = req.body.limits !== undefined ? validateLimits(req.body.limits) : null;
    if (limitsError) return reply.status(400).send({ error: limitsError });

    // Resolve limits: prefer new limits array, fall back to legacy budget fields
    const resolvedLimits: Limit[] | undefined = req.body.limits?.length
      ? req.body.limits
      : (req.body.dailyBudget !== undefined || req.body.weeklyBudget !== undefined || req.body.monthlyBudget !== undefined)
        ? [
          ...(req.body.dailyBudget   !== undefined ? [{ metric: 'cost' as const, windowType: 'period' as const, period: 'daily'   as const, value: req.body.dailyBudget   }] : []),
          ...(req.body.weeklyBudget  !== undefined ? [{ metric: 'cost' as const, windowType: 'period' as const, period: 'weekly'  as const, value: req.body.weeklyBudget  }] : []),
          ...(req.body.monthlyBudget !== undefined ? [{ metric: 'cost' as const, windowType: 'period' as const, period: 'monthly' as const, value: req.body.monthlyBudget }] : []),
        ]
        : undefined;

    // Checked before anything is written: a refused price must not leave a connection behind.
    const newCost = buildCost(req.body, undefined);
    if ('error' in newCost) return reply.status(400).send({ error: newCost.error, fields: newCost.fields });
    const newScheduleError = pricingScheduleError(newCost.cost);
    if (newScheduleError) return reply.status(400).send(newScheduleError);

    const connectionId = req.body.connectionId || `conn-for-${req.body.id}`;
    // The dedicated connection is prepared here (file reads stay outside the locks); what is wrong
    // with it is reported after the checks on the stored data.
    let dedicated: { connection: Omit<ProviderConnection, 'label'>; problem: unknown } | undefined;
    if (!req.body.connectionId) {
      // Custom-credentials branch ("esattamente come ora" UX): resolve apiKey/cfClearance
      // (optionally from cloneFrom), encrypt, and persist as a dedicated single-model connection.
      let apiKey = req.body.apiKey;
      let cfClearance = req.body.cfClearance;
      if (req.body.cloneFrom && (!apiKey || !cfClearance)) {
        const cloneSource = (await listEffectiveModelsIncludingDisabled()).find(m => m.id === req.body.cloneFrom);
        apiKey = apiKey || cloneSource?.apiKey;
        cfClearance = cfClearance || cloneSource?.cfClearance;
      }
      // A copied token with spaces would make a second broken connection: refuse it as well (ROUT-935).
      const cloned = !req.body.apiKey;
      const badToken = oauthTokenWhitespaceBody(req.body.provider, { apiKey }, () => 'apiKey',
        cloned ? 'The token stored on the source model contains spaces or line breaks. Enter a new token.' : undefined);
      const connection: Omit<ProviderConnection, 'label'> = {
        id: connectionId,
        providerId: req.body.provider,
        endpoint: req.body.endpoint,
        credentials: buildConnectionCredentials(req.body.provider, {
          ...(apiKey ? { apiKey } : {}),
          ...(cfClearance ? { cfClearance } : {}),
          azureResourceName: req.body.azureResourceName,
          azureDeploymentId: req.body.azureDeploymentId,
          azureApiVersion: req.body.azureApiVersion,
          awsRegion: req.body.awsRegion,
          awsAccessKeyId: req.body.awsAccessKeyId,
          awsSecretAccessKey: req.body.awsSecretAccessKey,
          awsSessionToken: req.body.awsSessionToken,
          vertexProjectId: req.body.vertexProjectId,
          vertexLocation: req.body.vertexLocation,
          vertexServiceAccountKey: req.body.vertexServiceAccountKey,
        }),
        enabled: true,
      };
      dedicated = { connection, problem: badToken ?? await authFileProblem(req.body.provider, connection.credentials, 'apiKey') };
    }

    const overrides = pinKind(inferFieldOverrides(req.body, undefined, bodyCaps ? { value: bodyCaps } : undefined), kindRes.pin);
    const instance: ModelInstance = {
      id: req.body.id,
      connectionId,
      upstreamModelId: req.body.upstreamModelId ?? defaultUpstreamModelId(req.body.id),
      ...(newCost.cost ? { cost: newCost.cost } : {}),
      contextWindow: req.body.contextWindow ?? 0,
      ...(typeof req.body.timeout === 'number' ? { timeout: req.body.timeout } : {}),
      ...(resolvedLimits?.length ? { limits: resolvedLimits } : {}),
      ...(kindRes.capabilities ? { capabilities: kindRes.capabilities } : {}),
      ...(overrides ? { fieldOverrides: overrides } : {}),
      ...(req.body.catalogDefaults ? { catalogDefaults: req.body.catalogDefaults } : {}),
      ...(parsedPrivacy.data ? { privacy: parsedPrivacy.data as PrivacyMetadata } : {}),
    };
    let saved: ModelLists;
    try {
      saved = await updateModels((instances, connections) => {
        if (instances.some(i => i.id === req.body.id)) {
          throw new ConfigUpdateAbort(409, { error: `Model "${req.body.id}" already exists` });
        }
        if (!dedicated) {
          // Bind to an existing connection — no credential copy.
          const target = connections.find(c => c.id === connectionId);
          if (!target) throw new ConfigUpdateAbort(404, { error: 'Not found' });
          if (target.providerId !== req.body.provider) {
            throw new ConfigUpdateAbort(400, { error: `Connection "${target.id}" provider "${target.providerId}" does not match model provider "${req.body.provider}"` });
          }
          return { instances: [...instances, instance], connections };
        }
        if (dedicated.problem) throw new ConfigUpdateAbort(400, dedicated.problem);
        // A leftover conn-for-<id> (no instance with this id exists, checked above) is an orphan:
        // replace it so stale credentials never shadow the new ones and ids stay unique.
        const kept = connections.filter(c => c.id !== connectionId);
        const label = suggestConnectionLabel(req.body.provider, getProviderDescriptor(req.body.provider)?.label, kept.map(c => c.label));
        return { instances: [...instances, instance], connections: [...kept, { ...dedicated.connection, label }] };
      });
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    void emitEvent('config.model_added', 'info', { modelId: instance.id, provider: req.body.provider }, { log: req.log });
    audit(req, 'model:create', 'success', { id: instance.id, ...(kindRes.kind ? { kind: kindRes.kind } : {}) });
    // The 201 does not wait for Ollama (up to 5 s when it is down). No detection exists yet, so a create is never refused.
    if (isOllamaProvider(req.body.provider)) refreshDetectedReasoningInBackground({ modelIds: [instance.id] }, req.log);

    const boundConnection = saved.connections.find(c => c.id === connectionId)!;
    const effective = resolveEffectiveModel(instance, boundConnection);
    return reply.status(201).send(redactModelSecrets(effective, instance.capabilities));
  });

  fastify.put<{
    Params: { id: string };
    Body: {
      id?: string;
      name?: string; provider?: string; endpoint?: string;
      apiKey?: string; cfClearance?: string; upstreamModelId?: string;
      azureResourceName?: string; azureDeploymentId?: string; azureApiVersion?: string;
      awsRegion?: string; awsAccessKeyId?: string; awsSecretAccessKey?: string; awsSessionToken?: string;
      vertexProjectId?: string; vertexLocation?: string; vertexServiceAccountKey?: string;
      connectionId?: string;
      inputPerMillion?: number; outputPerMillion?: number; priceUntracked?: boolean;
      /** PUT: omitted keeps the stored value, null removes it */
      cachePerMillion?: number | null;
      cacheWritePerMillion?: number;
      contextWindow?: number;
      /** Upstream timeout in ms (positive integer); PUT accepts null to reset to default */
      timeout?: number | null;
      pricingTiers?: PricingTier[];
      /** Time-of-day price windows (ROUT-1041); `[]` removes them */
      pricingSchedule?: PriceWindow[];
      limits?: Limit[];
      /** `null` or `{}` clears the stored capabilities */
      capabilities?: ModelCapabilities | null;
      /** chat | embedding | decision (ROUT-1106): written as the capability flags */
      kind?: string;
      fieldOverrides?: Partial<Record<CatalogField, boolean>>;
      catalogDefaults?: CatalogDefaults;
      /** Own privacy override of this model; PUT accepts null to clear it. */
      privacy?: PrivacyMetadata | null;
      /** @deprecated use limits */ dailyBudget?: number;
      /** @deprecated use limits */ weeklyBudget?: number;
      /** @deprecated use limits */ monthlyBudget?: number;
    }
  }>('/api/models/:id', async (req, reply) => {
    if (!requirePerm(req, 'model:write', reply)) return;
    const costError = hoistNestedCost(req.body as Record<string, unknown>);
    if (costError) return reply.status(400).send(costError);
    if (req.body.timeout !== undefined && req.body.timeout !== null && !isValidTimeout(req.body.timeout)) {
      return reply.status(400).send({ error: 'timeout must be a positive integer (ms)' });
    }
    // undefined keeps the stored override, null clears it, an object replaces it.
    const parsedPrivacy = privacyMetadataSchema.nullable().optional().safeParse(req.body.privacy);
    if (!parsedPrivacy.success) return reply.status(400).send({ error: 'Invalid privacy', details: parsedPrivacy.error.flatten() });
    const capsParsed = req.body.capabilities == null ? undefined : capabilitiesSchema.safeParse(req.body.capabilities);
    if (capsParsed && !capsParsed.success) {
      return reply.status(400).send({ error: `capabilities: ${capsParsed.error.issues[0]!.message}` });
    }
    const bodyCaps = capsParsed?.success ? toStoredCapabilities(capsParsed.data) : undefined;
    // Any capabilities in the body replace the stored ones, like PATCH /api/instances/:id: `{ decision: false }`
    // alone stores nothing, so the model is a chat model again (ROUT-1105).
    const capsTouched = req.body.capabilities !== undefined;
    const newId = req.body.id || req.params.id;
    const limitsError = req.body.limits !== undefined ? validateLimits(req.body.limits) : null;
    if (limitsError) return reply.status(400).send({ error: limitsError });

    // Resolve limits: prefer new limits array, fall back to legacy budget fields
    // Partial body (PUT merges): omitted limits and budgets keep the stored limits.
    const resolvedLimits: Limit[] | undefined = req.body.limits !== undefined
      ? req.body.limits
      : (req.body.dailyBudget !== undefined || req.body.weeklyBudget !== undefined || req.body.monthlyBudget !== undefined)
        ? [
          ...(req.body.dailyBudget   !== undefined ? [{ metric: 'cost' as const, windowType: 'period' as const, period: 'daily'   as const, value: req.body.dailyBudget   }] : []),
          ...(req.body.weeklyBudget  !== undefined ? [{ metric: 'cost' as const, windowType: 'period' as const, period: 'weekly'  as const, value: req.body.weeklyBudget  }] : []),
          ...(req.body.monthlyBudget !== undefined ? [{ metric: 'cost' as const, windowType: 'period' as const, period: 'monthly' as const, value: req.body.monthlyBudget }] : []),
        ]
        : undefined;

    const credentialUpdatesFor = (provider: string) => buildConnectionCredentials(provider, {
      ...(req.body.apiKey ? { apiKey: req.body.apiKey } : {}),
      ...(req.body.cfClearance ? { cfClearance: req.body.cfClearance } : {}),
      azureResourceName: req.body.azureResourceName,
      azureDeploymentId: req.body.azureDeploymentId,
      azureApiVersion: req.body.azureApiVersion,
      awsRegion: req.body.awsRegion,
      awsAccessKeyId: req.body.awsAccessKeyId,
      awsSecretAccessKey: req.body.awsSecretAccessKey,
      awsSessionToken: req.body.awsSessionToken,
      vertexProjectId: req.body.vertexProjectId,
      vertexLocation: req.body.vertexLocation,
      vertexServiceAccountKey: req.body.vertexServiceAccountKey,
    });
    const storedProvider = async () => {
      const connectionId = (await readConfig('instances')).find(i => i.id === req.params.id)?.connectionId;
      return (await readConfig('connections')).find(c => c.id === connectionId)?.providerId;
    };

    // What the change was made from, for the steps that follow the save.
    let done!: {
      existing: ModelInstance; existingProvider: string | undefined; instance: ModelInstance;
      provider: string; rebound: boolean; kind: string | undefined;
    };
    let saved: ModelLists;
    let providerChanged: boolean;
    try {
      // The credentials file is read outside the locks, for the provider the model has now. A save that
      // changes the provider meanwhile (PATCH of its connection) makes the change be prepared again.
      do {
        providerChanged = false;
        const preparedFor = req.body.provider ?? await storedProvider();
        const credentialUpdates = preparedFor ? credentialUpdatesFor(preparedFor) : {};
        const badAuthFile = preparedFor ? await authFileProblem(preparedFor, credentialUpdates, 'apiKey') : null;

        saved = await updateModels((instances, connections) => {
          const index = instances.findIndex(i => i.id === req.params.id);
          if (index === -1) throw new ConfigUpdateAbort(404, { error: 'Not found' });
          const existing = instances[index]!;
          if (newId !== req.params.id && instances.some(i => i.id === newId)) {
            throw new ConfigUpdateAbort(409, { error: `Model "${newId}" already exists` });
          }

          const oldDedicatedId = `conn-for-${req.params.id}`;
          const newDedicatedId = `conn-for-${newId}`;
          // Was this instance bound to its own dedicated (single-model) connection?
          const existingIsDedicated = existing.connectionId === oldDedicatedId;
          const existingConnMissing = !existing.connectionId || !connections.find(c => c.id === existing.connectionId);
          const bodyHasInlineCreds = Boolean(req.body.apiKey || req.body.cfClearance);

          // Partial update: omitted provider/endpoint keep the values of the currently bound connection.
          const existingConn = connections.find(c => c.id === existing.connectionId);
          const provider = req.body.provider ?? existingConn?.providerId;
          const endpoint = req.body.endpoint ?? existingConn?.endpoint;
          if (provider !== preparedFor) {
            providerChanged = true;
            return { instances, connections };
          }
          if (!provider) throw new ConfigUpdateAbort(400, { error: 'provider is required' });
          const kindRes = resolveModelKind({
            kind: req.body.kind, declared: capsParsed?.success ? capsParsed.data : undefined,
            base: capsTouched ? bodyCaps : existing.capabilities,
            upstreamId: req.body.upstreamModelId || existing.upstreamModelId, provider, create: false,
          });
          if ('error' in kindRes) throw new ConfigUpdateAbort(400, kindRes.error);
          // The detection is about this connection and upstream model: a rebind makes it unknown until the new probe.
          const sameTarget = (!req.body.connectionId || req.body.connectionId === existing.connectionId)
            && (!req.body.upstreamModelId || req.body.upstreamModelId === existing.upstreamModelId);
          const reasoningErr = reasoningRefusal(kindRes.capabilities, existing.capabilities, sameTarget ? existing.detectedDefaults : undefined);
          if (reasoningErr) throw new ConfigUpdateAbort(400, reasoningErr);
          const badToken = oauthTokenWhitespaceBody(provider, { apiKey: req.body.apiKey }, () => 'apiKey');
          if (badToken) throw new ConfigUpdateAbort(400, badToken);

          let nextConnections = connections;
          let connectionId: string;
          if (req.body.connectionId) {
            // Rebind to an existing connection — no credential copy.
            const target = connections.find(c => c.id === req.body.connectionId);
            if (!target) throw new ConfigUpdateAbort(404, { error: 'Not found' });
            if (target.providerId !== provider) {
              throw new ConfigUpdateAbort(400, { error: `Connection "${target.id}" provider "${target.providerId}" does not match model provider "${provider}"` });
            }
            connectionId = req.body.connectionId;
            // Orphan cleanup: leaving a dedicated connection that no other instance uses → drop it.
            if (existingIsDedicated && existing.connectionId !== connectionId) {
              const stillReferenced = instances.some((i, idx) => idx !== index && i.connectionId === existing.connectionId);
              if (!stillReferenced) nextConnections = connections.filter(c => c.id !== existing.connectionId);
            }
          } else if (existingIsDedicated || existingConnMissing || bodyHasInlineCreds) {
            // Dedicated-credentials branch: update (or create) this model's own connection. A plain edit
            // of a shared-bound model (no connectionId, no inline creds) never reaches here, so shared
            // bindings are preserved. Empty apiKey/cfClearance keeps the currently stored value.
            // If the id changed and the dedicated connection is single-model, rename it in place first.
            if (newId !== req.params.id && existingIsDedicated && instances.filter(i => i.connectionId === oldDedicatedId).length === 1) {
              nextConnections = connections.map(c => (c.id === oldDedicatedId ? { ...c, id: newDedicatedId } : c));
            }
            if (badAuthFile) throw new ConfigUpdateAbort(400, badAuthFile);
            const own = nextConnections.find(c => c.id === newDedicatedId);
            nextConnections = own
              ? nextConnections.map(c => (c === own ? {
                ...own,
                providerId: provider,
                ...(endpoint !== undefined ? { endpoint } : {}),
                credentials: { ...own.credentials, ...credentialUpdates },
              } : c))
              : [...nextConnections, {
                id: newDedicatedId,
                providerId: provider,
                label: suggestConnectionLabel(provider, getProviderDescriptor(provider)?.label, nextConnections.map(c => c.label)),
                endpoint: endpoint ?? '',
                credentials: credentialUpdates,
                enabled: true,
              }];
            connectionId = newDedicatedId;
          } else {
            // Shared connection, plain edit: keep the existing binding untouched.
            connectionId = existing.connectionId;
          }

          const overrides = pinKind(inferFieldOverrides(req.body, existing, capsTouched ? { value: bodyCaps } : undefined), kindRes.pin);
          const putCost = buildCost(req.body, existing);
          if ('error' in putCost) throw new ConfigUpdateAbort(400, { error: putCost.error, fields: putCost.fields });
          // Only a write that changes the price is checked: a hand-written schedule never blocks an unrelated edit.
          const putScheduleError = putCost.cost === existing.cost ? null : pricingScheduleError(putCost.cost);
          if (putScheduleError) throw new ConfigUpdateAbort(400, putScheduleError);
          const nextPrivacy = parsedPrivacy.data === undefined ? existing.privacy : parsedPrivacy.data ?? undefined;
          const instance: ModelInstance = {
            id: newId,
            connectionId,
            // upstreamModelId is required on ModelInstance: an explicit body value always wins, otherwise
            // the existing value is kept (unlike ModelConfig, it cannot be cleared to "derive from id").
            upstreamModelId: req.body.upstreamModelId ? req.body.upstreamModelId : existing.upstreamModelId,
            // Merge onto the stored cost: an omitted field is unchanged (also cacheWrite), `cachePerMillion: null`
            // removes it. A full pricing body (input+output) still replaces the tiers: omitted = no tiers.
            ...(putCost.cost ? { cost: putCost.cost } : {}),
            contextWindow: req.body.contextWindow !== undefined ? req.body.contextWindow : existing.contextWindow,
            // timeout: omitted keeps the existing value, null resets to the default.
            ...(req.body.timeout === undefined
              ? (existing.timeout !== undefined ? { timeout: existing.timeout } : {})
              : req.body.timeout === null ? {} : { timeout: req.body.timeout }),
            ...((resolvedLimits ?? existing.limits)?.length ? { limits: resolvedLimits ?? existing.limits } : {}),
            // Omitted keeps the stored capabilities; `null` or `{}` clears them; `kind` rewrites the embedding/decision flags.
            ...(kindRes.capabilities ? { capabilities: kindRes.capabilities } : {}),
            ...(overrides ? { fieldOverrides: overrides } : {}),
            ...(req.body.catalogDefaults
              ? { catalogDefaults: req.body.catalogDefaults }
              : existing.catalogDefaults !== undefined ? { catalogDefaults: existing.catalogDefaults } : {}),
            ...(nextPrivacy ? { privacy: nextPrivacy as PrivacyMetadata } : {}),
            // Availability state is not editable here: keep it, or a price edit would enable a disabled model.
            ...(existing.enabled !== undefined ? { enabled: existing.enabled } : {}),
            ...(existing.source !== undefined ? { source: existing.source } : {}),
            ...(existing.isNew !== undefined ? { isNew: existing.isNew } : {}),
            ...(existing.unavailable !== undefined ? { unavailable: existing.unavailable } : {}),
            ...(existing.autoDisabled !== undefined ? { autoDisabled: existing.autoDisabled } : {}),
          };
          // Written by the probe only: kept while the model stays on the same server and upstream id, else probed again.
          const rebound = connectionId !== existing.connectionId || instance.upstreamModelId !== existing.upstreamModelId;
          if (existing.detectedDefaults !== undefined && !rebound) instance.detectedDefaults = existing.detectedDefaults;
          applyCatalogReset(instance, existing, overrides, req.body);
          done = { existing, existingProvider: existingConn?.providerId, instance, provider, rebound, kind: kindRes.kind };
          return { instances: instances.map((x, i) => (i === index ? instance : x)), connections: nextConnections };
        });
      } while (providerChanged);
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    const { existing, existingProvider, instance, provider, rebound, kind } = done;

    // If the model ID changed, cascade the rename to all router references.
    // Read-mutate-write on 'routers' inside one lock hold (B2), so a concurrent
    // router write can't be silently clobbered by this cascade or vice versa.
    if (newId !== req.params.id) {
      await updateConfig('routers', (routers) => {
        let routersChanged = false;
        const next = routers.map(router => structuredClone(router));
        for (const router of next) {
          for (const ref of (router.models ?? [])) {
            if (ref.modelId === req.params.id) {
              ref.modelId = newId;
              routersChanged = true;
            }
          }
          for (const token of (router.tokens ?? [])) {
            for (const ref of (token.models ?? [])) {
              if (ref.modelId === req.params.id) {
                ref.modelId = newId;
                routersChanged = true;
              }
            }
          }
          for (const rule of (router.exceptions ?? [])) {
            if (rule.targetModelId === req.params.id) {
              rule.targetModelId = newId;
              routersChanged = true;
            }
          }
        }
        return routersChanged ? next : routers;
      });
    }

    audit(req, 'model:update', 'success', { id: req.params.id, ...(kind ? { kind } : {}) });
    if (rebound && isOllamaProvider(provider)) refreshDetectedReasoningInBackground({ modelIds: [newId] }, req.log);
    const boundConnection = saved.connections.find(c => c.id === instance.connectionId)!;
    const effective = resolveEffectiveModel(instance, boundConnection);
    // A new kind on a model in use is saved, and the routers, profiles and experiments that use it are named (ROUT-1106).
    const usages = instanceKind(existing, existingProvider) !==instanceKind(instance, provider) ? await findModelUsages([...new Set([req.params.id, newId])]) : [];
    const warnings = usages.length ? [{ code: 'kind_changed_in_use', message: `The model is used by: ${[...new Set(usages.map(u => u.name))].join(', ')}`, usages }] : undefined;
    return reply.send({ ...redactModelSecrets(effective, instance.capabilities), ...(warnings ? { warnings } : {}) });
  });

  fastify.get<{ Params: { id: string } }>('/api/models/:id/apikey', async (req, reply) => {
    if (!requirePerm(req, 'model:write', reply)) return;
    const models = await listEffectiveModelsIncludingDisabled();
    const model = models.find(m => m.id === req.params.id);
    if (!model) return reply.status(404).send({ error: 'Not found' });
    return reply.send({ apiKey: model.apiKey ?? null });
  });

  // One model's test result. The orphan case is reported as a failed test, an unknown id as 404 (null).
  const testOneModel = async (id: string, log: FastifyRequest['log']): Promise<(ModelTestResult & { id: string }) | null> => {
    const t0 = Date.now();
    try {
      // inside the try: oauth credential resolution can throw, which must surface as ok:false, not a 500
      const model = await loadEffectiveModel(id);
      if (!model) {
        if (!(await listOrphanModels()).some(m => m.id === id)) return null;
        return { id, ok: false, latencyMs: Date.now() - t0, code: 'upstream_error', detail: ORPHAN_MESSAGE, error: ORPHAN_MESSAGE };
      }
      return { id, ...(await testModelConfig(model, log)) };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      log.warn({ modelId: id, err: detail }, 'model test failed');
      return { id, ok: false, latencyMs: Date.now() - t0, code: classifyTestError(err), detail, error: detail };
    }
  };

  // What a test proves about the instance (ROUT-862). Only a test that PROVES it marks: the provider says the model does
  // not exist (`missing`), or says it is no chat model / needs audio (a certain kind). Auth, rate limit, network and
  // parameter errors depend on the request or the environment and mark nothing. A success lifts a mark a test set.
  // One updateConfig = atomic; needs model:write (a reader sees the result, the state stays). Events and audit as the sync.
  type TestRow = ModelTestResult & { id: string };
  const markFromTest = async (rows: TestRow[], req: FastifyRequest): Promise<{ marked: string[]; endpointSuspect: string[] }> => {
    const out = { marked: [] as string[], endpointSuspect: [] as string[] };
    if (!req.dashUser?.permissions.includes('model:write')) return out;
    const verdict = (r: TestRow): 'not_offered' | 'unsupported_kind' | undefined =>
      r.ok ? undefined : r.missing ? 'not_offered' : r.code === 'not_chat_model' || r.code === 'requires_audio' ? 'unsupported_kind' : undefined;
    const nowUnavailable: { modelId: string; connectionId: string; reason: 'not_offered' | 'unsupported_kind' }[] = [];
    const nowRestored: { modelId: string; connectionId: string }[] = [];
    await updateConfig('instances', (instances) => {
      // Every tested model of a connection answers "does not exist": the endpoint is wrong, not the models.
      const byConn = new Map<string, TestRow[]>();
      for (const r of rows) {
        const inst = instances.find(i => i.id === r.id);
        if (inst) byConn.set(inst.connectionId, [...(byConn.get(inst.connectionId) ?? []), r]);
      }
      const suspect = new Set<string>();
      for (const [cid, rs] of byConn) if (rs.length >= 2 && rs.every(r => r.missing)) suspect.add(cid);
      out.endpointSuspect = [...suspect];
      const byId = new Map(rows.map(r => [r.id, r]));
      let changed = false;
      const next = instances.map((inst) => {
        const r = byId.get(inst.id);
        if (!r) return inst;
        const want = verdict(r);
        const { unavailable: was, autoDisabled: wasAuto, unavailableBy: _by, isNew: _n, ...rest } = inst;
        if (want && !suspect.has(inst.connectionId)) {
          if (was && inst.unavailableBy !== 'test') return inst; // removed/deprecated/sync kind: not the test's to overwrite
          if (was === want) return inst;
          changed = true;
          nowUnavailable.push({ modelId: inst.id, connectionId: inst.connectionId, reason: want });
          return { ...rest, unavailable: want, unavailableBy: 'test' as const, ...(inst.enabled !== false ? { enabled: false, autoDisabled: true } : wasAuto ? { autoDisabled: true } : {}) };
        }
        if (r.ok && was && (inst.unavailableBy === 'test' || was === 'not_offered')) {
          changed = true;
          nowRestored.push({ modelId: inst.id, connectionId: inst.connectionId });
          if (!wasAuto) return { ...rest, ...(inst.isNew ? { isNew: true } : {}) };
          const { enabled: _e, ...restored } = rest;
          return { ...restored, ...(inst.isNew ? { isNew: true } : {}) };
        }
        return inst;
      });
      return changed ? next : instances;
    });
    await notifyAvailability(nowUnavailable, nowRestored);
    for (const u of nowUnavailable) audit(req, 'model:disable', 'success', { id: u.modelId, reason: u.reason, source: 'test' });
    for (const u of nowRestored) audit(req, 'model:enable', 'success', { id: u.modelId, reason: 'test_passed', source: 'test' });
    out.marked = nowUnavailable.map(u => u.modelId);
    return out;
  };

  fastify.post<{ Params: { id: string } }>('/api/models/:id/test', async (req, reply) => {
    if (!requirePerm(req, 'model:read', reply)) return;
    const r = await testOneModel(req.params.id, req.log);
    if (!r) return reply.status(404).send({ error: 'Not found' });
    const { marked } = await markFromTest([r], req);
    const { id: _id, ...result } = r;
    return reply.send(marked.length ? { ...result, marked: true } : result);
  });

  // Test of several models: up to 200 ids, 4 at a time, one result per id (an unknown id is reported, it does not fail the rest).
  fastify.post<{ Body: unknown }>('/api/models/test', async (req, reply) => {
    if (!requirePerm(req, 'model:read', reply)) return;
    const parsed = z.object({ ids: z.array(z.string().min(1)).min(1).max(200) }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send({ error: 'validation_failed', message: 'Invalid request body', fields: parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })) });
    const ids = [...new Set(parsed.data.ids)];
    const results = await mapLimit(ids, 4, async (id) =>
      (await testOneModel(id, req.log)) ?? { id, ok: false, latencyMs: 0, code: 'upstream_error' as const, detail: 'Model not found', error: 'Model not found' });
    const { marked, endpointSuspect } = await markFromTest(results, req);
    const labels = (await readConfig('connections')).filter(c => endpointSuspect.includes(c.id)).map(c => c.label);
    return reply.send({ results, marked, endpointSuspect: labels });
  });

  // Remaining quota and reset time of each limit of the model (ROUT-683). Counters only, no request content.
  fastify.get<{ Params: { id: string } }>('/api/models/:id/limits', async (req, reply) => {
    if (!requirePerm(req, 'model:read', reply)) return;
    const model = await loadEffectiveModel(req.params.id);
    if (!model) return reply.status(404).send({ error: 'Not found' });
    // One row per limit, in order: each says which one, so a surface can write it in words.
    const limits = modelLimits(model);
    return reply.send((await getModelLimitStatus(model, limits)).map((row, i) => ({ ...row, limit: limits[i] })));
  });

  // Runs the provider conformance corpus against one model and stores the result on its instance (ROUT-713).
  fastify.post<{ Params: { id: string } }>('/api/models/:id/conformance', async (req, reply) => {
    if (!requirePerm(req, 'model:write', reply)) return;
    const model = await loadEffectiveModel(req.params.id);
    if (!model) {
      const orphan = (await listOrphanModels()).some(m => m.id === req.params.id);
      return reply.status(orphan ? 409 : 404).send({ error: orphan ? ORPHAN_MESSAGE : 'Not found' });
    }
    if (isEmbeddingModel(model) || isDecisionModel(model)) {
      return reply.status(400).send({ error: 'Conformance runs only on chat models' });
    }
    const result = await runConformance(invokerFor(model, req.log), model.capabilities);
    await updateConfig('instances', (instances) =>
      instances.map(i => (i.id === req.params.id ? { ...i, conformance: result } : i)));
    return reply.send(result);
  });

  // Where models are used (routers, profiles, experiments): shown before a cascade delete.
  fastify.post<{ Body: { ids?: unknown } }>('/api/models/usages', async (req, reply) => {
    if (!requirePerm(req, 'model:read', reply)) return;
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every(i => typeof i === 'string')) return reply.status(400).send({ error: 'ids must be a non-empty list of model ids' });
    return reply.send({ usages: await findModelUsages(ids) });
  });

  const deleteModels = async (req: FastifyRequest, reply: FastifyReply, ids: string[], cascade: boolean) => {
    const res = await deleteInstances(ids, cascade);
    if (!res.ok) return reply.status(res.status).send(res.body);
    for (const id of ids) {
      void emitEvent('config.model_deleted', 'info', { modelId: id }, { log: req.log });
      const detached = res.detached.filter(u => u.modelId === id).map(u => ({ type: u.type, id: u.id }));
      audit(req, 'model:delete', 'success', detached.length ? { id, detached } : { id });
    }
    return res;
  };

  fastify.delete<{ Params: { id: string }; Querystring: { cascade?: string } }>('/api/models/:id', async (req, reply) => {
    if (!requirePerm(req, 'model:write', reply)) return;
    const res = await deleteModels(req, reply, [req.params.id], req.query.cascade === 'true' || req.query.cascade === '1');
    if (res.ok) return reply.status(204).send();
  });

  // Bulk delete, all or nothing: one check, one confirmation, one write set.
  fastify.post<{ Body: { ids?: unknown; cascade?: unknown } }>('/api/models/delete', async (req, reply) => {
    if (!requirePerm(req, 'model:write', reply)) return;
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every(i => typeof i === 'string')) return reply.status(400).send({ error: 'ids must be a non-empty list of model ids' });
    const res = await deleteModels(req, reply, [...new Set(ids as string[])], req.body.cascade === true);
    if (res.ok) return reply.send({ deleted: [...new Set(ids)], detached: res.detached });
  });

  // ── Model catalog (dynamic, cross-referenced with configured models) ─────────
  fastify.get('/api/models/catalog', async (req, reply) => {
    if (!requirePerm(req, 'model:read', reply)) return;
    const [catalog, configured] = await Promise.all([
      catalogFetcher.get(pkgVersion),
      // catalog cross-ref must still show disabled models as "configured"
      listEffectiveModelsIncludingDisabled(),
    ]);
    // Configured IDs use "provider/modelId" format; strip prefix for catalog lookup
    const configuredIds = new Set(configured.map((m: { id: string }) =>
      m.id.includes('/') ? m.id.split('/').slice(1).join('/') : m.id
    ));
    const entries = Object.entries(catalog).flatMap(([providerKey, providerData]) =>
      providerData.models
        .filter(m => isProposable(providerKey, m))
        .map(m => ({ ...catalogListEntry(providerKey, m), isConfigured: configuredIds.has(m.id) }))
    );
    return reply.send(entries);
  });

  fastify.get('/api/providers', async (req, reply) => {
    if (!requirePerm(req, 'model:read', reply)) return;
    const catalog = await catalogFetcher.get(pkgVersion);
    return reply.send(catalog);
  });

  fastify.post('/api/catalog/refresh', async (req, reply) => {
    if (!requirePerm(req, 'settings:write', reply)) return;
    catalogFetcher.invalidate();
    try { await catalogFetcher.get(pkgVersion); } catch { /* best-effort */ }
    await syncModelsFromCatalog(pkgVersion).catch(() => {});
    await syncConnectionsFromCatalog(pkgVersion, { actor: auditActor(req) }).catch(() => {});
    audit(req, 'catalog:refresh', 'success');
    return reply.send(catalogFetcher.getStatus());
  });

  fastify.get('/api/catalog/status', async (req, reply) => {
    if (!requirePerm(req, 'settings:read', reply)) return;
    const current = catalogFetcher.getStatus();
    if (current.length > 0 && current.every(s => s.lastChecked === null && s.enabled !== false)) {
      try { await catalogFetcher.get(pkgVersion); } catch { /* best-effort */ }
      await syncModelsFromCatalog(pkgVersion).catch(() => {});
      await syncConnectionsFromCatalog(pkgVersion).catch(() => {});
    }
    return reply.send(catalogFetcher.getStatus());
  });

  fastify.get('/api/catalog/probe', async (req, reply) => {
    if (!requirePerm(req, 'settings:write', reply)) return;
    const url = (req.query as { url?: string }).url;
    if (!url) return reply.status(400).send({ error: 'url required' });
    return reply.send(await catalogFetcher.probe(url, pkgVersion));
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // ROUTERS
  // ══════════════════════════════════════════════════════════════════════════════

  const routerKindSchema = z.enum(['router', 'orchestrator', 'passthrough']).optional();
  const passthroughExceptionsSchema = z.array(
    z.object({ id: z.string().min(1).max(64).optional(), match: z.string().trim().min(1).max(200), targetModelId: z.string().min(1) }).strict(),
  ).max(50).optional();
  // Emptiness is rejected by validateOrchestratorCandidates (EC2), not here — that
  // path also produces the story's exact error message.
  const orchestratorCandidatesSchema = z.array(z.object({
    routerId: z.string().min(1),
    // Per-candidate usage limit overrides (AC6) — same shape as a model's/router's
    // `limits`, not further validated here (matches updateTokenBodySchema's
    // `limits: z.array(z.any())` convention elsewhere in this file).
    limits: z.array(z.any()).optional(),
    // Not `.strict()`: an old client still sending `weight` (pre-order-based
    // priority) has it silently ignored, not rejected — array order is now the
    // only priority signal, `weight` is never read back.
  })).optional();

  fastify.get('/api/routers', async (req, reply) => {
    if (!requirePerm(req, 'router:read', reply)) return;
    const routers = await readConfig('routers');
    const showTokens = showsTokens(req);
    // Strip the full token; clients use tokenSnippet for display. Orchestrators
    // additionally get their candidates opacity-limited (AC7).
    const wctx = await routerResponseContext(req);
    return reply.send(await Promise.all(routers.filter(p => inRouterScope(req, p.id)).map(p => toRouterResponse(p, routers, wctx, showTokens))));
  });

  fastify.get<{ Params: { id: string } }>('/api/routers/:id', async (req, reply) => {
    if (!requirePerm(req, 'router:read', reply)) return;
    const routers = await readConfig('routers');
    const router = routers.find(p => p.id === req.params.id);
    if (!router) return reply.status(404).send({ error: 'router_not_found', message: 'Router not found' });
    if (!inRouterScope(req, router.id)) return notAssigned(reply);
    return reply.send(await toRouterResponse(router, routers, await routerResponseContext(req), showsTokens(req)));
  });

  fastify.get<{ Params: { id: string } }>('/api/routers/:id/cache-settings', async (req, reply) => {
    if (!requirePerm(req, 'router:read', reply)) return;
    const router = (await readConfig('routers')).find(p => p.id === req.params.id);
    if (!router) return reply.status(404).send({ error: 'router_not_found', message: 'Router not found' });
    if (!inRouterScope(req, router.id)) return notAssigned(reply);
    return reply.send(await routerCacheSettings(router));
  });

  fastify.post<{
    Body: {
      name: string;
      routingModelId?: string;
      autoRouting?: boolean;
      fallbackRoutingModelIds?: string[];
      policies?: RoutingPolicy[];
      models?: { modelId: string; prompt?: string }[];
      timeoutMs?: number;
      guardrails?: GuardrailConfig;
      pii?: PiiConfig;
      optimizers?: OptimizerConfig | null;
      optimizersEnabled?: boolean;
      securityEnabled?: boolean;
      forwardUnreadableRequests?: boolean;
      confirmDisableSecurity?: boolean;
      compactor?: CompactorConfig | null;
      rewrite?: RewriteConfig | null;
      auxiliaryRequests?: AuxiliaryRequestsConfig | null;
      callConfig?: CallConfig | null;
      privacyRequirements?: PrivacyRequirements | null;
      quotaPriority?: boolean;
      quotaLastResort?: boolean;
      quotaConsumptionAlert?: unknown;
      usageAlerts?: unknown;
      reasoningOutput?: 'standard' | 'hide' | null;
      inhibitCacheRewrites?: boolean;
      inhibitCostlierModels?: boolean;
      /** @deprecated Opposite of `inhibitCacheRewrites`. */
      allowCacheRewrites?: boolean;
      /** @deprecated Opposite of `inhibitCostlierModels`. */
      allowCostlierModels?: boolean;
      kind?: RouterKind;
      candidates?: OrchestratorCandidateRef[];
      rankingAlgorithm?: RankingAlgorithmId;
      rankingDecision?: RankingDecisionConfig;
    }
  }>('/api/routers', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply)) return;
    // The configuration import keeps the router's id, tokens and passthrough slug (ROUT-1316).
    const imp = importFields(req, { tokens: true });
    if (isRefusal(imp)) return reply.status(imp.status).send(imp.body);
    // Hourly token alert on quota models (ROUT-1062): null and absent both mean no alert on creation.
    const parsedQuotaAlert = quotaConsumptionAlertSchema.nullish().safeParse(req.body.quotaConsumptionAlert);
    if (!parsedQuotaAlert.success) return reply.status(400).send(validationFailedBody('Invalid quotaConsumptionAlert', parsedQuotaAlert.error, 'quotaConsumptionAlert'));
    // Consumption alerts (ROUT-1275): absent, null and {} all mean none on creation.
    const parsedUsageAlerts = usageAlertsSchema.nullish().safeParse(req.body.usageAlerts);
    if (!parsedUsageAlerts.success) return reply.status(400).send(validationFailedBody('Invalid usageAlerts', parsedUsageAlerts.error, 'usageAlerts'));
    if (req.body.quotaPriority !== undefined && typeof req.body.quotaPriority !== 'boolean') {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid quotaPriority', fields: [{ path: 'quotaPriority', message: 'expected a boolean' }] });
    }
    if (req.body.quotaLastResort !== undefined && typeof req.body.quotaLastResort !== 'boolean') {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid quotaLastResort', fields: [{ path: 'quotaLastResort', message: 'expected a boolean' }] });
    }
    const badReasoningOutput = reasoningOutputInvalid(req.body.reasoningOutput);
    if (badReasoningOutput) return reply.status(400).send(badReasoningOutput);
    // The security switch (ROUT-924): a boolean; turning it off is confirmed in PUT (see below).
    if (req.body.securityEnabled !== undefined && typeof req.body.securityEnabled !== 'boolean') {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid securityEnabled', fields: [{ path: 'securityEnabled', message: 'expected a boolean' }] });
    }
    if (req.body.confirmDisableSecurity !== undefined && typeof req.body.confirmDisableSecurity !== 'boolean') {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid confirmDisableSecurity', fields: [{ path: 'confirmDisableSecurity', message: 'expected a boolean' }] });
    }
    if (req.body.forwardUnreadableRequests !== undefined && typeof req.body.forwardUnreadableRequests !== 'boolean') {
      return reply.status(400).send(forwardUnreadableBody('expected a boolean'));
    }
    if (req.body.optimizersEnabled !== undefined && typeof req.body.optimizersEnabled !== 'boolean') {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid optimizersEnabled', fields: [{ path: 'optimizersEnabled', message: 'expected a boolean' }] });
    }
    // The optimizers switch is changed with the optimizers permission, on top of router:write (ROUT-923).
    if (req.body.optimizersEnabled !== undefined && !requirePerm(req, 'optimizers:manage', reply)) return;
    // ROUT-1149: two booleans, absent = nothing inhibited. Cache rewrites are an optimizer decision
    // (optimizers:manage, under either name); the costlier model switch needs router:write only.
    const parsedSwitches = parseRouterSwitches(req.body);
    if ('error' in parsedSwitches) return reply.status(400).send(parsedSwitches.error);
    const { switches } = parsedSwitches;
    if (switches.inhibitCacheRewrites !== undefined && !requirePerm(req, 'optimizers:manage', reply)) return;
    let privacyRequirements: PrivacyRequirements | undefined;
    if (req.body.privacyRequirements != null) {
      const parsed = privacyRequirementsSchema.safeParse(req.body.privacyRequirements);
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid privacyRequirements', details: parsed.error.flatten() });
      privacyRequirements = parsed.data as PrivacyRequirements;
    }
    // undefined = unset, null = nothing to store, an object is validated.
    let callConfig: CallConfig | undefined;
    if (req.body.callConfig != null) {
      const parsed = callConfigSchema.safeParse(req.body.callConfig);
      if (!parsed.success) return reply.status(400).send(invalidCallConfigBody(parsed.error));
      callConfig = parsed.data as CallConfig;
    }
    // Setting the optimizers pipeline is a privileged sub-operation of router write.
    if (req.body.optimizers != null && !requirePerm(req, 'optimizers:manage', reply)) return;
    // Same gate for the compactor: it rewrites prompts the way an optimizer does.
    if (req.body.compactor != null && !requirePerm(req, 'optimizers:manage', reply)) return;
    // The rewrite sends response text to a model: it needs the same privilege.
    if (req.body.rewrite != null && !requirePerm(req, 'optimizers:manage', reply)) return;
    if (rejectInvalidTimeout(req.body.timeoutMs, reply)) return;
    const parsedKind = routerKindSchema.safeParse(req.body.kind);
    if (!parsedKind.success) return reply.status(400).send({ error: 'Invalid kind', details: parsedKind.error.issues });
    const parsedRanking = rankingAlgorithmSchema.safeParse(req.body.rankingAlgorithm);
    if (!parsedRanking.success) return reply.status(400).send({ error: 'Invalid rankingAlgorithm', details: parsedRanking.error.issues });
    const parsedRankingDecision = rankingDecisionSchema.safeParse(req.body.rankingDecision);
    if (!parsedRankingDecision.success) return reply.status(400).send({ error: 'Invalid rankingDecision', details: parsedRankingDecision.error.issues });
    {
      const rankingError = await rankingDecisionError(parsedRanking.data, parsedRankingDecision.data);
      if (rankingError) return reply.status(400).send({ error: rankingError });
    }
    const parsedCandidates = orchestratorCandidatesSchema.safeParse(req.body.candidates);
    if (!parsedCandidates.success) return reply.status(400).send({ error: 'Invalid candidates', details: parsedCandidates.error.issues });
    // zod's `z.any()` on `limits` types it as `any[] | undefined`, not the stricter
    // `Limit[]` — same cast-after-parse pattern as guardrails/pii below.
    const candidates = parsedCandidates.data as OrchestratorCandidateRef[] | undefined;
    const kind: RouterKind = parsedKind.data ?? 'router';
    // quota-reserve is a routing policy: orchestrators and passthrough routers never run it.
    if (req.body.quotaPriority === true && kind !== 'router') return reply.status(400).send({ error: 'validation_failed', message: 'quotaPriority only applies to routers of kind router', fields: [{ path: 'quotaPriority', message: 'only routers of kind router use routing policies' }] });
    if (req.body.quotaLastResort === true && kind !== 'router') return reply.status(400).send({ error: 'validation_failed', message: 'quotaLastResort only applies to routers of kind router', fields: [{ path: 'quotaLastResort', message: 'only routers of kind router route models' }] });
    if (req.body.forwardUnreadableRequests === true && kind === 'orchestrator') return reply.status(400).send(forwardUnreadableBody(FORWARD_UNREADABLE_KIND));
    if (parsedQuotaAlert.data?.enabled && kind !== 'router') return reply.status(400).send(quotaAlertKindBody());
    if (anyUsageAlertOn(parsedUsageAlerts.data) && kind !== 'router') return reply.status(400).send(usageAlertsKindBody());
    const trimmedName = req.body.name.trim();
    if (!trimmedName) return reply.status(400).send({ error: 'Router name cannot be empty' });
    let guardrails: GuardrailConfig | undefined;
    if (req.body.guardrails !== undefined) {
      const parsed = guardrailConfigSchema.safeParse(req.body.guardrails);
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid guardrails config', details: parsed.error.issues });
      guardrails = parsed.data as GuardrailConfig;
    }
    let pii: PiiConfig | undefined;
    if (req.body.pii !== undefined) {
      const parsed = piiConfigSchema.safeParse(req.body.pii);
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid pii config', details: parsed.error.issues });
      pii = parsed.data as PiiConfig;
    }
    let optimizers: OptimizerConfig | undefined;
    if (req.body.optimizers != null) {
      const parsed = optimizerConfigSchema.safeParse(req.body.optimizers);
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid optimizers config', details: parsed.error.issues });
      optimizers = parsed.data as OptimizerConfig;
    }
    let compactor: CompactorConfig | undefined;
    if (req.body.compactor != null) {
      const parsed = await parseCompactor(req.body.compactor);
      if ('error' in parsed) return reply.status(400).send(parsed.error);
      compactor = parsed.data;
    }
    let rewrite: RewriteConfig | undefined;
    if (req.body.rewrite != null) {
      const parsed = await parseRewrite(req.body.rewrite);
      if ('error' in parsed) return reply.status(400).send(parsed.error);
      rewrite = parsed.data;
    }
    let auxiliaryRequests: AuxiliaryRequestsConfig | undefined;
    if (req.body.auxiliaryRequests != null) {
      const parsed = await parseAuxiliaryRequests(req.body.auxiliaryRequests, kind);
      if ('error' in parsed) return reply.status(400).send(parsed.error);
      auxiliaryRequests = parsed.data;
    }

    const userId = req.dashUser!.id;
    {
      const err = unknownPolicyTypeError(req.body.policies) ?? await unknownModelError(req.body.models ?? []);
      if (err) return reply.status(400).send({ error: err });
      // An orchestrator refuses the policy type itself, below.
      const decisionError = kind === 'orchestrator' ? undefined : await decisionPolicyFields(req.body.policies, undefined, (req.body.models ?? []).map(m => m.modelId));
      if (decisionError) return reply.status(400).send(decisionError);
    }

    // Normalize `models` for the resolved kind before it's used for both storage
    // and validation below. Passthrough: auto-insert the pass-through entry when
    // the submission omits it (AC1 — no client action needed on create). Any
    // other kind: strip a sentinel entry if one was submitted; real models are
    // untouched either way.
    const submittedModels = req.body.models ?? [];
    const normalizedModels = kind === 'passthrough'
      ? (submittedModels.some(m => m.modelId === PASSTHROUGH_MODEL_ID)
        ? submittedModels
        : [{ modelId: PASSTHROUGH_MODEL_ID }, ...submittedModels])
      : submittedModels.filter(m => m.modelId !== PASSTHROUGH_MODEL_ID);

    // Passthrough routers authenticate with the caller's own upstream credential
    // (RTR-03) — they never get a Routerly-issued token, unless a real model has
    // been added to the list, in which case that model is scored/authenticated
    // like any other router's model and needs a Routerly-issued token (PR-E AC1).
    const hasRealModel = submittedModels.some(m => m.modelId !== PASSTHROUGH_MODEL_ID);
    // An import never mints one: the file's tokens, or none for an export without secrets.
    const rawToken = !imp && (kind !== 'passthrough' || hasRealModel)
      ? generateRouterToken()
      : undefined;
    const importSlug = imp && kind === 'passthrough' ? (req.body as { slug?: unknown }).slug : undefined;
    if (importSlug !== undefined && (typeof importSlug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(importSlug))) {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid slug', fields: [{ path: 'slug', message: 'lowercase letters, digits and single dashes' }] });
    }

    const router: RouterConfig = {
      id: imp?.id ?? uuidv4(),
      name: trimmedName,
      tokens: imp ? imp.tokens : rawToken === undefined ? [] : [limitExpiry<RouterToken>(req, {
        id: uuidv4(),
        token: rawToken,
        tokenSnippet: rawToken.substring(0, 10),
        createdAt: new Date().toISOString()
      })],
      members: [{ userId, role: 'admin', origin: 'creator' }],
      ...(req.body.routingModelId !== undefined ? { routingModelId: req.body.routingModelId } : {}),
      autoRouting: req.body.autoRouting ?? true,
      ...(req.body.fallbackRoutingModelIds !== undefined && { fallbackRoutingModelIds: req.body.fallbackRoutingModelIds }),
      ...(req.body.policies !== undefined && req.body.policies.length > 0 ? { policies: req.body.policies } : {}),
      ...(parsedRanking.data !== undefined ? { rankingAlgorithm: parsedRanking.data } : {}),
      ...(parsedRankingDecision.data !== undefined ? { rankingDecision: parsedRankingDecision.data } : {}),
      models: normalizedModels.map(m => ({
        modelId: m.modelId,
        ...(m.prompt ? { prompt: m.prompt } : {}),
      })),
      timeoutMs: req.body.timeoutMs ?? DEFAULT_ROUTER_TIMEOUT_MS,
      ...(guardrails ? { guardrails } : {}),
      ...(pii ? { pii } : {}),
      ...(optimizers ? { optimizers } : {}),
      ...(req.body.optimizersEnabled !== undefined ? { optimizersEnabled: req.body.optimizersEnabled } : {}),
      ...switches,
      ...(req.body.securityEnabled !== undefined ? { securityEnabled: req.body.securityEnabled } : {}),
      ...(req.body.forwardUnreadableRequests !== undefined && kind !== 'orchestrator' ? { forwardUnreadableRequests: req.body.forwardUnreadableRequests } : {}),
      ...(compactor ? { compactor } : {}),
      ...(rewrite ? { rewrite } : {}),
      ...(auxiliaryRequests ? { auxiliaryRequests } : {}),
      ...(callConfig ? { callConfig } : {}),
      ...(privacyRequirements ? { privacyRequirements } : {}),
      ...(req.body.reasoningOutput ? { reasoningOutput: req.body.reasoningOutput } : {}),
      ...(req.body.quotaPriority !== undefined ? { quotaPriority: req.body.quotaPriority } : {}),
      // Quota models last by default on new routers (ROUT-1059): written, not implied; existing routers stay absent = false.
      ...(kind === 'router' ? { quotaLastResort: req.body.quotaLastResort ?? true } : {}),
      ...(kind === 'router' && parsedQuotaAlert.data ? { quotaConsumptionAlert: parsedQuotaAlert.data } : {}),
      ...storedUsageAlerts(parsedUsageAlerts.data, kind),
      ...(kind !== 'router' ? { kind } : {}),
      ...(kind === 'orchestrator' && candidates !== undefined ? { candidates } : {}),
    };
    // Name-uniqueness, candidate validation and slug generation all need the freshest
    // possible router list, and the push that follows must land on that exact
    // same snapshot — all happen inside one lock hold (B2/EC4), so a
    // concurrent creation can never observe a stale list or silently lose
    // this router (or have this one silently lose a concurrent sibling), and two
    // concurrent passthrough creations can never collide on slug either.
    const policyConfigBody = policyConfigErrorBody(req.body.policies);
    if (policyConfigBody) return reply.status(400).send(policyConfigBody);
    const routingModelsError = await validateRoutingModels(req.body);
    if (routingModelsError) return reply.status(400).send({ error: routingModelsError });
    // Exception targets must be among `models`, checked there; `match` is a client-side name, not a reference.
    const notSelectable = await modelNotSelectableBody({ ...req.body, exceptions: undefined });
    if (notSelectable) return reply.status(400).send(notSelectable);
    let createdRouter: RouterConfig = router;
    const write = () => updateConfig('routers', async (routers) => {
      if (imp) {
        assertIdFree(routers, imp.id);
        assertTokensFree(imp.tokens, routers, await readConfig('experiments'));
      }
      // Passthrough names are scoped to Passthroughs only (a Passthrough is reached by slug, not by name);
      // Router/Orchestrator names are unique among themselves.
      if (routerNameTaken(routers, trimmedName, kind)) throw nameTakenAbort(trimmedName);
      const candidateError = validateOrchestratorCandidates({ kind, candidates, routers });
      if (candidateError) throw new ConfigUpdateAbort(400, { error: candidateError });
      const policiesError = validateOrchestratorPolicies(kind, req.body.policies);
      if (policiesError) throw new ConfigUpdateAbort(400, withFields(policiesError.message, policiesError.indexes.map(i => `policies[${i}].type`), 'policy type not supported by orchestrators', 'validation_failed'));
      const modelsError = validatePassthroughModels({ kind, models: normalizedModels });
      if (modelsError) throw new ConfigUpdateAbort(modelsError.status, { error: modelsError.message });
      if (kind === 'passthrough') {
        const taken = routers.filter(r => r.kind === 'passthrough').map(r => r.slug ?? '');
        if (typeof importSlug === 'string' && taken.includes(importSlug)) {
          throw new ConfigUpdateAbort(409, { error: 'slug_taken', message: `The slug "${importSlug}" is already in use`, fields: [{ path: 'slug', message: 'already in use' }] });
        }
        const slug = typeof importSlug === 'string' ? importSlug : suggestRouterSlug(trimmedName, taken);
        createdRouter = { ...router, slug };
      }
      return [...routers, createdRouter];
    });
    const finalRouters = await (imp ? queueTokenWrite(write) : write());
    void emitEvent('config.router_created', 'info', { routerId: createdRouter.id, name: createdRouter.name }, { routerId: createdRouter.id, log: req.log });
    audit(req, 'router:create', 'success', { id: createdRouter.id });
    if (createdRouter.securityEnabled === true) audit(req, 'security:enable', 'success', { id: createdRouter.id });
    const warnings = await unknownModelWarnings(createdRouter.models ?? []);
    return reply.status(201).send({
      ...(await toRouterResponse(createdRouter, finalRouters, await routerResponseContext(req))),
      ...(warnings ? { warnings } : {}),
      ...(rawToken !== undefined ? { token: rawToken } : {}),
    });
  });

  // Copy of a router (ROUT-1342): the stored configuration is copied by the service, so every surface gets the same copy.
  const cloneBodySchema = z.object({ name: z.string().trim().min(1).optional(), issueToken: z.boolean().optional() });
  fastify.post<{ Params: { id: string }; Body?: { name?: string; issueToken?: boolean } }>('/api/routers/:id/clone', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply)) return;
    const parsed = cloneBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid clone request', parsed.error));
    const { name: explicitName, issueToken } = parsed.data;
    const userId = req.dashUser!.id;
    // What the copy carries decides the permissions, read from the source as it is when copied.
    const missingPermission = (source: RouterConfig) => routerClonePermissions(source).find(p => !req.dashUser!.permissions.includes(p));
    const first = (await readConfig('routers')).find(r => r.id === req.params.id);
    if (!first) return reply.status(404).send({ error: 'router_not_found', message: 'Router not found' });
    const denied = missingPermission(first);
    if (denied) {
      audit(req, denied, 'forbidden');
      return forbidden(reply, denied);
    }
    let created!: RouterConfig;
    let rawToken: string | undefined;
    const finalRouters = await updateConfig('routers', async (routers) => {
      const source = routers.find(r => r.id === req.params.id);
      if (!source) throw new ConfigUpdateAbort(404, { error: 'router_not_found', message: 'Router not found' });
      const stillDenied = missingPermission(source);
      if (stillDenied) throw new ConfigUpdateAbort(403, apiError('forbidden', { permission: stillDenied }));
      const kind: RouterKind = source.kind ?? 'router';
      const name = explicitName ?? cloneName(source.name, routers.filter(r => sameNameScope(kind, r.kind)).map(r => r.name));
      if (explicitName !== undefined && routerNameTaken(routers, name, kind)) throw nameTakenAbort(name);
      const candidateError = validateOrchestratorCandidates({ kind, candidates: source.candidates, routers });
      if (candidateError) throw new ConfigUpdateAbort(400, { error: candidateError });
      const slug = kind === 'passthrough' ? suggestRouterSlug(name, routers.filter(r => r.kind === 'passthrough').map(r => r.slug ?? '')) : undefined;
      const cloned = cloneRouterConfig(source, { name, userId, ...(issueToken !== undefined ? { issueToken } : {}), ...(slug !== undefined ? { slug } : {}) });
      created = { ...cloned.router, tokens: (cloned.router.tokens ?? []).map(t => limitExpiry(req, t)) };
      rawToken = cloned.rawToken;
      return [...routers, created];
    });
    void emitEvent('config.router_created', 'info', { routerId: created.id, name: created.name }, { routerId: created.id, log: req.log });
    audit(req, 'router:clone', 'success', { id: created.id, sourceId: req.params.id });
    const warnings = await unknownModelWarnings(created.models ?? []);
    return reply.status(201).send({
      ...(await toRouterResponse(created, finalRouters, await routerResponseContext(req))),
      ...(warnings ? { warnings } : {}),
      ...(rawToken !== undefined ? { token: rawToken } : {}),
    });
  });

  fastify.put<{
    Params: { id: string };
    Body: {
      name?: string;
      routingModelId?: string;
      autoRouting?: boolean;
      fallbackRoutingModelIds?: string[];
      policies?: RoutingPolicy[];
      models?: { modelId: string; prompt?: string }[];
      timeoutMs?: number;
      guardrails?: GuardrailConfig | null;
      pii?: PiiConfig | null;
      optimizers?: OptimizerConfig | null;
      optimizersEnabled?: boolean;
      securityEnabled?: boolean;
      forwardUnreadableRequests?: boolean;
      confirmDisableSecurity?: boolean;
      compactor?: CompactorConfig | null;
      rewrite?: RewriteConfig | null;
      auxiliaryRequests?: AuxiliaryRequestsConfig | null;
      callConfig?: CallConfig | null;
      privacyRequirements?: PrivacyRequirements | null;
      notifications?: { channels: string[] } | null;
      traceContent?: boolean;
      moderationFallback?: boolean;
      quotaPriority?: boolean;
      quotaLastResort?: boolean;
      quotaConsumptionAlert?: unknown;
      usageAlerts?: unknown;
      keepModelInToolLoop?: boolean;
      reasoningOutput?: 'standard' | 'hide' | null;
      inhibitCacheRewrites?: boolean;
      inhibitCostlierModels?: boolean;
      /** @deprecated Opposite of `inhibitCacheRewrites`. */
      allowCacheRewrites?: boolean;
      /** @deprecated Opposite of `inhibitCostlierModels`. */
      allowCostlierModels?: boolean;
      kind?: RouterKind;
      candidates?: OrchestratorCandidateRef[];
      rankingAlgorithm?: RankingAlgorithmId;
      rankingDecision?: RankingDecisionConfig;
      exceptions?: PassthroughException[];
      revision?: string;
    };
  }>('/api/routers/:id', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply)) return;
    // null on a plain field removes it (ROUT-1205: an undo of a first-time setting); the validators below see it as omitted.
    const taken = takeRevision(req.body);
    if ('error' in taken) return reply.status(400).send(taken.error);
    const sentRevision = taken.revision;
    const clearFields = CLEARABLE_ROUTER_FIELDS.filter(f => (req.body as Record<string, unknown>)[f] === null);
    for (const f of clearFields) delete (req.body as Record<string, unknown>)[f];
    // undefined keeps the stored config, null clears it, an object is validated and replaces it.
    let callConfigUpdate: CallConfig | null | undefined;
    if (req.body.callConfig === null) callConfigUpdate = null;
    else if (req.body.callConfig !== undefined) {
      const parsed = callConfigSchema.safeParse(req.body.callConfig);
      if (!parsed.success) return reply.status(400).send(invalidCallConfigBody(parsed.error));
      callConfigUpdate = parsed.data as CallConfig;
    }
    let privacyUpdate: PrivacyRequirements | null | undefined;
    if (req.body.privacyRequirements === null) privacyUpdate = null;
    else if (req.body.privacyRequirements !== undefined) {
      const parsed = privacyRequirementsSchema.safeParse(req.body.privacyRequirements);
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid privacyRequirements', details: parsed.error.flatten() });
      privacyUpdate = parsed.data as PrivacyRequirements;
    }
    // Routing a router's events to external channels is a privileged sub-operation.
    if (req.body.notifications !== undefined && !requirePerm(req, 'notification:write', reply)) return;
    let notificationChannels: string[] | undefined;
    if (req.body.notifications) {
      const parsed = z.object({ channels: z.array(z.string().min(1)) }).strict().safeParse(req.body.notifications);
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid notifications', details: parsed.error.issues });
      notificationChannels = [...new Set(parsed.data.channels)];
      const known = ((await readConfig('settings')).notifications?.channels ?? []) as { id: string; provider: string }[];
      const bad = notificationChannels.filter(id => !known.some(c => c.id === id && c.provider !== 'dashboard'));
      if (bad.length) return reply.status(400).send({ error: `Unknown or non-external notification channel: ${bad.join(', ')}` });
    }
    // Changing the optimizers pipeline (set or clear) is a privileged sub-operation.
    if (req.body.optimizers !== undefined && !requirePerm(req, 'optimizers:manage', reply)) return;
    // The optimizers switch (ROUT-923): a boolean, changed with the optimizers permission.
    // The security switch (ROUT-924): a boolean; turning it off is confirmed in PUT (see below).
    if (req.body.securityEnabled !== undefined && typeof req.body.securityEnabled !== 'boolean') {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid securityEnabled', fields: [{ path: 'securityEnabled', message: 'expected a boolean' }] });
    }
    if (req.body.confirmDisableSecurity !== undefined && typeof req.body.confirmDisableSecurity !== 'boolean') {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid confirmDisableSecurity', fields: [{ path: 'confirmDisableSecurity', message: 'expected a boolean' }] });
    }
    if (req.body.forwardUnreadableRequests !== undefined && typeof req.body.forwardUnreadableRequests !== 'boolean') {
      return reply.status(400).send(forwardUnreadableBody('expected a boolean'));
    }
    if (req.body.optimizersEnabled !== undefined && typeof req.body.optimizersEnabled !== 'boolean') {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid optimizersEnabled', fields: [{ path: 'optimizersEnabled', message: 'expected a boolean' }] });
    }
    if (req.body.optimizersEnabled !== undefined && !requirePerm(req, 'optimizers:manage', reply)) return;
    if (req.body.compactor !== undefined && !requirePerm(req, 'optimizers:manage', reply)) return;
    if (req.body.rewrite !== undefined && !requirePerm(req, 'optimizers:manage', reply)) return;
    // ROUT-1149: same rules as on POST (booleans under either name; cache rewrites need optimizers:manage).
    const parsedSwitches = parseRouterSwitches(req.body);
    if ('error' in parsedSwitches) return reply.status(400).send(parsedSwitches.error);
    const { switches } = parsedSwitches;
    if (switches.inhibitCacheRewrites !== undefined && !requirePerm(req, 'optimizers:manage', reply)) return;
    // undefined keeps the stored compactor, null clears it, an object is validated and replaces it.
    let compactorUpdate: CompactorConfig | undefined;
    if (req.body.compactor != null) {
      const parsed = await parseCompactor(req.body.compactor);
      if ('error' in parsed) return reply.status(400).send(parsed.error);
      compactorUpdate = parsed.data;
    }
    // undefined keeps the stored rewrite, null clears it, an object is validated and replaces it.
    let rewriteUpdate: RewriteConfig | undefined;
    if (req.body.rewrite != null) {
      const parsed = await parseRewrite(req.body.rewrite);
      if ('error' in parsed) return reply.status(400).send(parsed.error);
      rewriteUpdate = parsed.data;
    }
    if (rejectInvalidTimeout(req.body.timeoutMs, reply)) return;
    if (req.body.moderationFallback !== undefined && typeof req.body.moderationFallback !== 'boolean') {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid moderationFallback', fields: [{ path: 'moderationFallback', message: 'expected a boolean' }] });
    }
    if (req.body.quotaPriority !== undefined && typeof req.body.quotaPriority !== 'boolean') {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid quotaPriority', fields: [{ path: 'quotaPriority', message: 'expected a boolean' }] });
    }
    if (req.body.quotaLastResort !== undefined && typeof req.body.quotaLastResort !== 'boolean') {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid quotaLastResort', fields: [{ path: 'quotaLastResort', message: 'expected a boolean' }] });
    }
    // ROUT-1062: absent = keep the stored alert, null = remove it, an object replaces it.
    const parsedQuotaAlert = quotaConsumptionAlertSchema.nullable().optional().safeParse(req.body.quotaConsumptionAlert);
    if (!parsedQuotaAlert.success) return reply.status(400).send(validationFailedBody('Invalid quotaConsumptionAlert', parsedQuotaAlert.error, 'quotaConsumptionAlert'));
    // ROUT-1275: absent = keep the stored alerts, null or {} = remove them, an object replaces them.
    const parsedUsageAlerts = usageAlertsSchema.nullable().optional().safeParse(req.body.usageAlerts);
    if (!parsedUsageAlerts.success) return reply.status(400).send(validationFailedBody('Invalid usageAlerts', parsedUsageAlerts.error, 'usageAlerts'));
    if (req.body.keepModelInToolLoop !== undefined && typeof req.body.keepModelInToolLoop !== 'boolean') {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid keepModelInToolLoop', fields: [{ path: 'keepModelInToolLoop', message: 'expected a boolean' }] });
    }
    const badReasoningOutput = reasoningOutputInvalid(req.body.reasoningOutput);
    if (badReasoningOutput) return reply.status(400).send(badReasoningOutput);
    const parsedKind = routerKindSchema.safeParse(req.body.kind);
    if (!parsedKind.success) return reply.status(400).send({ error: 'Invalid kind', details: parsedKind.error.issues });
    const parsedRanking = rankingAlgorithmSchema.safeParse(req.body.rankingAlgorithm);
    if (!parsedRanking.success) return reply.status(400).send({ error: 'Invalid rankingAlgorithm', details: parsedRanking.error.issues });
    const parsedRankingDecision = rankingDecisionSchema.safeParse(req.body.rankingDecision);
    if (!parsedRankingDecision.success) return reply.status(400).send({ error: 'Invalid rankingDecision', details: parsedRankingDecision.error.issues });
    const parsedCandidates = orchestratorCandidatesSchema.safeParse(req.body.candidates);
    if (!parsedCandidates.success) return reply.status(400).send({ error: 'Invalid candidates', details: parsedCandidates.error.issues });
    const parsedExceptions = passthroughExceptionsSchema.safeParse(req.body.exceptions);
    if (!parsedExceptions.success) return reply.status(400).send(validationFailedBody('Invalid exceptions', parsedExceptions.error, 'exceptions'));
    // zod's `z.any()` on `limits` types it as `any[] | undefined`, not the stricter
    // `Limit[]` — same cast-after-parse pattern as guardrails/pii below.
    const candidates = parsedCandidates.data as OrchestratorCandidateRef[] | undefined;
    if (req.body.name !== undefined && typeof req.body.name !== 'string') return reply.status(400).send({ error: 'Router name must be a string' });
    // ROUT-1235: the shape of the routing fields, so a wrong type is a 400 with its field, never a 500 or a stored oddity.
    const parsedRouting = routerRoutingFieldsSchema.safeParse(req.body);
    if (!parsedRouting.success) return reply.status(400).send(validationFailedBody('Invalid router fields', parsedRouting.error));
    if (req.body.name !== undefined && !req.body.name.trim()) return reply.status(400).send({ error: 'Router name cannot be empty' });

    // Unknown routing model ids are checked outside the lock (async registry read): only ids
    // the stored router does not already hold count, so a concurrent write cannot change the verdict.
    const stored = (await readConfig('routers')).find(r => r.id === req.params.id);
    const policyErr = unknownPolicyTypeError(req.body.policies);
    if (policyErr) return reply.status(400).send(withFields(policyErr, ['policies'], 'unknown routing policy type'));
    let auxiliaryUpdate: AuxiliaryRequestsConfig | undefined;
    if (req.body.auxiliaryRequests !== undefined) {
      const parsed = await parseAuxiliaryRequests(req.body.auxiliaryRequests, parsedKind.data ?? stored?.kind ?? 'router');
      if ('error' in parsed) return reply.status(400).send(parsed.error);
      auxiliaryUpdate = parsed.data;
    }
    if (stored) {
      const rankingError = await rankingDecisionError(parsedRanking.data ?? stored.rankingAlgorithm, parsedRankingDecision.data ?? stored.rankingDecision);
      if (rankingError) return reply.status(400).send({ error: rankingError });
      const routingModelsError = await validateRoutingModels(
        { routingModelId: req.body.routingModelId, fallbackRoutingModelIds: req.body.fallbackRoutingModelIds, policies: req.body.policies, ...(req.body.guardrails ? { guardrails: req.body.guardrails } : {}) },
        stored,
      );
      // The sent fields that carry routing, guardrail or embedding model ids.
      if (routingModelsError) return reply.status(400).send(withFields(routingModelsError, (['routingModelId', 'fallbackRoutingModelIds', 'policies', 'guardrails'] as const).filter(f => req.body[f] !== undefined), 'not in the model registry'));
      const decisionError = (parsedKind.data ?? stored.kind) === 'orchestrator' ? undefined : await decisionPolicyFields(req.body.policies, stored.policies, (req.body.models ?? stored.models).map(m => m.modelId));
      if (decisionError) return reply.status(400).send(decisionError);
      if (req.body.models !== undefined) {
        const err = await unknownModelError(req.body.models, (stored.models ?? []).map(m => m.modelId));
        if (err) return reply.status(400).send(withFields(err, ['models'], 'unknown model id'));
      }
      const notSelectable = await modelNotSelectableBody({ ...req.body, exceptions: undefined }, stored);
      if (notSelectable) return reply.status(400).send(notSelectable);
      // A summary reserve is only kept when it already was one: naming the model elsewhere in the router does not make a disabled reserve valid (ROUT-1042).
      if (compactorUpdate?.summaryFallbackModelIds?.length) {
        const reserves = await modelNotSelectableBody({ compactor: { summaryFallbackModelIds: compactorUpdate.summaryFallbackModelIds } }, stored.compactor?.summaryFallbackModelIds);
        if (reserves) return reply.status(400).send(reserves);
      }
    }

    // Everything that reads or validates against the stored router list — the
    // duplicate-name check, kind inheritance, candidate validation and the
    // update itself — runs against one single fresh read, inside one lock
    // hold, so a concurrent write can never be missed or silently lost (B2/EC4).
    let updated!: RouterConfig;
    let before!: RouterConfig;
    let traceCaptureChange: boolean | undefined;
    let securityChange: boolean | undefined;
    let routingProfileRemoved: string | undefined;
    const finalRouters = await updateConfig('routers', (routers) => {
      const index = routers.findIndex(p => p.id === req.params.id);
      if (index === -1) throw new ConfigUpdateAbort(404, { error: 'Not found' });
      before = routers[index]!;
      assertRevision(sentRevision, routerRevision(before));
      const conflict = revertConflictBody(before, ROUTER_CHANGE_FIELDS);
      if (conflict) throw new ConfigUpdateAbort(409, conflict);
      // Security switch (ROUT-924): turning it off from on needs confirmation; checked here, inside the
      // lock and before any write, so a refused request leaves the stored router untouched.
      const securityWasOn = routers[index]!.securityEnabled === true;
      const securityNowOn = req.body.securityEnabled ?? securityWasOn;
      if (securityWasOn && !securityNowOn && req.body.confirmDisableSecurity !== true) {
        throw new ConfigUpdateAbort(422, {
          error: 'security_disable_unconfirmed',
          message: SECURITY_OFF_MSG,
          fields: [{ path: 'securityEnabled', message: SECURITY_OFF_MSG }],
        });
      }
      securityChange = securityWasOn === securityNowOn ? undefined : securityNowOn;
      // Omitted name/models = keep the stored ones (merge, never wipe).
      const trimmedName = req.body.name?.trim() ?? routers[index]!.name;
      const bodyModels = req.body.models ?? routers[index]!.models ?? [];
      // Absent kind = keep the router's existing kind (default 'router'), same fallback
      // pattern as autoRouting/timeoutMs below — not a reset to plain router on every edit.
      const kind: RouterKind = parsedKind.data ?? routers[index]!.kind ?? 'router';
      if (req.body.quotaPriority === true && kind !== 'router') throw new ConfigUpdateAbort(400, { error: 'validation_failed', message: 'quotaPriority only applies to routers of kind router', fields: [{ path: 'quotaPriority', message: 'only routers of kind router use routing policies' }] });
      if (req.body.quotaLastResort === true && kind !== 'router') throw new ConfigUpdateAbort(400, { error: 'validation_failed', message: 'quotaLastResort only applies to routers of kind router', fields: [{ path: 'quotaLastResort', message: 'only routers of kind router route models' }] });
      if (req.body.forwardUnreadableRequests === true && kind === 'orchestrator') throw new ConfigUpdateAbort(400, forwardUnreadableBody(FORWARD_UNREADABLE_KIND));
      if (parsedQuotaAlert.data?.enabled && kind !== 'router') throw new ConfigUpdateAbort(400, quotaAlertKindBody());
      if (anyUsageAlertOn(parsedUsageAlerts.data) && kind !== 'router') throw new ConfigUpdateAbort(400, usageAlertsKindBody());
      // Passthrough names are scoped to Passthroughs only — see the create route.
      if (routerNameTaken(routers, trimmedName, kind, req.params.id)) throw nameTakenAbort(trimmedName);
      // Candidates: omitted from the request body = leave unchanged (same fallback as
      // guardrails/pii/optimizers below); an explicit array (including []) replaces it.
      // Computed before validation so an omitted body still validates (and keeps) the
      // router's existing candidate list instead of tripping EC2's "needs at least one".
      let candidatesUpdate: { candidates?: OrchestratorCandidateRef[] } = {};
      if (candidates !== undefined) {
        candidatesUpdate = { candidates };
      } else if (routers[index]!.candidates) {
        candidatesUpdate = { candidates: routers[index]!.candidates };
      }
      // Omitted body field = untouched (false). Explicit field = changed unless it's
      // a no-op resubmission identical to what's stored (EC1) — content comparison,
      // not identity, so a client re-sending the same list doesn't trip AC3's rule.
      const candidatesChanged = candidates !== undefined
        && JSON.stringify(candidates) !== JSON.stringify(routers[index]!.candidates ?? []);
      const candidateError = validateOrchestratorCandidates({
        kind, candidates: candidatesUpdate.candidates, routers, selfId: req.params.id, candidatesChanged,
      });
      if (candidateError) throw new ConfigUpdateAbort(400, { error: candidateError });
      // Policies: omitted body = leave unchanged and unvalidated — a legacy record
      // saved before this validator existed must not block an unrelated update.
      if (req.body.policies !== undefined) {
        const policiesError = validateOrchestratorPolicies(kind, req.body.policies);
        if (policiesError) throw new ConfigUpdateAbort(400, withFields(policiesError.message, policiesError.indexes.map(i => `policies[${i}].type`), 'policy type not supported by orchestrators', 'validation_failed'));
        const policyConfigBody = policyConfigErrorBody(req.body.policies);
        if (policyConfigBody) throw new ConfigUpdateAbort(400, policyConfigBody);
      }
      // Normalize `models` for the resolved kind before validation/storage. Unlike
      // POST, a passthrough kind here gets NO auto-insert — an omitted or duplicate
      // pass-through entry is a hard reject below (AC2/EC4: removal or a
      // sentinel-dropping edit is rejected, never silently healed on this route;
      // only the startup migration heals pre-existing data). A kind switching away
      // from passthrough (EC3) strips any sentinel from the submitted list; real
      // models in the same list are kept untouched.
      const normalizedModels = kind === 'passthrough'
        ? bodyModels
        : bodyModels.filter(m => m.modelId !== PASSTHROUGH_MODEL_ID);
      const modelsError = validatePassthroughModels({ kind, models: normalizedModels });
      if (modelsError) throw new ConfigUpdateAbort(modelsError.status, withFields(modelsError.message, ['models'], 'invalid pass-through entry'));
      // Exceptions: undefined keeps the stored rules, [] clears, an array replaces. The
      // stored list is re-validated against the new models, so a models edit that drops
      // a targeted model is a 400. A kind switch away from passthrough drops the rules.
      const exceptionsNext = parsedExceptions.data ? normalizeExceptionIds(parsedExceptions.data, newExceptionId) : routers[index]!.exceptions;
      const exceptionsError = parsedExceptions.data?.length || kind === 'passthrough'
        ? validatePassthroughExceptions({ kind, models: normalizedModels, exceptions: exceptionsNext })
        : null;
      if (exceptionsError) throw new ConfigUpdateAbort(exceptionsError.status, exceptionsError.body);
      // Passthrough tokens (PR-E EC1): a save never issues one, because its value
      // could not be shown (RLY-634); they are created explicitly. A save that
      // removes the last real model revokes them; any other save leaves them
      // alone (RLY-616).
      const hadRealModel = (routers[index]!.models ?? []).some(m => m.modelId !== PASSTHROUGH_MODEL_ID);
      const willHaveRealModel = normalizedModels.some(m => m.modelId !== PASSTHROUGH_MODEL_ID);
      const tokensUpdate: { tokens?: RouterToken[] } =
        kind === 'passthrough' && hadRealModel && !willHaveRealModel ? { tokens: [] } : {};
      // Guardrails/PII: undefined = leave unchanged, null = clear, object = validate & set.
      let guardrailsUpdate: { guardrails?: GuardrailConfig } = {};
      if (req.body.guardrails === null) {
        guardrailsUpdate = {};
      } else if (req.body.guardrails !== undefined) {
        const parsed = guardrailConfigSchema.safeParse(req.body.guardrails);
        if (!parsed.success) throw new ConfigUpdateAbort(400, { error: 'Invalid guardrails config', details: parsed.error.issues });
        guardrailsUpdate = { guardrails: parsed.data as GuardrailConfig };
      } else if (routers[index]!.guardrails) {
        guardrailsUpdate = { guardrails: routers[index]!.guardrails };
      }
      let piiUpdate: { pii?: PiiConfig } = {};
      if (req.body.pii === null) {
        piiUpdate = {};
      } else if (req.body.pii !== undefined) {
        const parsed = piiConfigSchema.safeParse(req.body.pii);
        if (!parsed.success) throw new ConfigUpdateAbort(400, { error: 'Invalid pii config', details: parsed.error.issues });
        piiUpdate = { pii: parsed.data as PiiConfig };
      } else if (routers[index]!.pii) {
        piiUpdate = { pii: routers[index]!.pii };
      }
      let optimizersUpdate: { optimizers?: OptimizerConfig } = {};
      if (req.body.optimizers === null) {
        optimizersUpdate = {};
      } else if (req.body.optimizers !== undefined) {
        const parsed = optimizerConfigSchema.safeParse(req.body.optimizers);
        if (!parsed.success) throw new ConfigUpdateAbort(400, { error: 'Invalid optimizers config', details: parsed.error.issues, fields: validationFailedBody('', parsed.error, 'optimizers').fields });
        optimizersUpdate = { optimizers: parsed.data as OptimizerConfig };
      } else if (routers[index]!.optimizers) {
        optimizersUpdate = { optimizers: routers[index]!.optimizers };
      }
      const compactorNext = req.body.compactor === null ? undefined : compactorUpdate ?? routers[index]!.compactor;
      const rewriteNext = req.body.rewrite === null ? undefined : rewriteUpdate ?? routers[index]!.rewrite;

      // undefined = keep stored override; null or [] = clear; array = replace.
      const notifChannels = req.body.notifications === null ? [] : notificationChannels ?? routers[index]!.notifications?.channels ?? [];
      const notificationsUpdate: { notifications?: { channels: string[] } } = notifChannels.length ? { notifications: { channels: notifChannels } } : {};

      // Capture is a global permission on top of router:write, checked only when the value changes.
      // null (in clearFields) switches capture off: the same change as false (ROUT-1234).
      const traceReq = clearFields.includes('traceContent') ? false : req.body.traceContent;
      if (traceReq !== undefined && traceReq !== (routers[index]!.traceContent === true)) {
        if (!req.dashUser?.permissions.includes('trace:capture')) {
          audit(req, 'trace:capture', 'forbidden', { id: req.params.id });
          throw new ConfigUpdateAbort(403, apiError('forbidden', { permission: 'trace:capture' }));
        }
        traceCaptureChange = traceReq;
      }
      const { guardrails: _g, pii: _p, optimizers: _o, compactor: _co, rewrite: _rw, notifications: _n, kind: _k, candidates: _c, exceptions: _e, quotaPriority: storedQuotaPriority, quotaLastResort: storedQuotaLastResort, quotaConsumptionAlert: storedQuotaAlert, usageAlerts: storedUsageAlertsCfg, callConfig: existingCallConfig, privacyRequirements: existingPrivacy, ...existing } = routers[index]!;
      const nextQuotaPriority = req.body.quotaPriority ?? storedQuotaPriority;
      const nextQuotaLastResort = req.body.quotaLastResort ?? storedQuotaLastResort;
      const nextQuotaAlert = parsedQuotaAlert.data === undefined ? storedQuotaAlert : parsedQuotaAlert.data ?? undefined;
      const nextUsageAlerts = parsedUsageAlerts.data === undefined ? storedUsageAlertsCfg : parsedUsageAlerts.data;
      const nextCallConfig = callConfigUpdate === undefined ? existingCallConfig : callConfigUpdate ?? undefined;
      const nextPrivacy = privacyUpdate === undefined ? existingPrivacy : privacyUpdate ?? undefined;
      updated = {
        ...existing,
        name: trimmedName,
        ...(req.body.routingModelId !== undefined ? { routingModelId: req.body.routingModelId } : existing.routingModelId !== undefined ? { routingModelId: existing.routingModelId } : {}),
        autoRouting: req.body.autoRouting ?? existing.autoRouting ?? true,
        ...(req.body.fallbackRoutingModelIds !== undefined && { fallbackRoutingModelIds: req.body.fallbackRoutingModelIds }),
        ...(req.body.policies !== undefined && { policies: req.body.policies }),
        ...(parsedRanking.data !== undefined ? { rankingAlgorithm: parsedRanking.data } : {}),
        ...(parsedRankingDecision.data !== undefined ? { rankingDecision: parsedRankingDecision.data } : {}),
        // Rows keep the fields the body does not manage (ROUT-1116): enabled, limits, limitsMode, thresholds.
        models: mergeRouterModelRows(normalizedModels, routers[index]!.models ?? []),
        timeoutMs: req.body.timeoutMs ?? existing.timeoutMs ?? DEFAULT_ROUTER_TIMEOUT_MS,
        // Absent = leave as is; the flag gates prompt/answer capture in traces.
        ...(req.body.traceContent !== undefined ? { traceContent: req.body.traceContent } : {}),
        ...(req.body.moderationFallback !== undefined ? { moderationFallback: req.body.moderationFallback } : {}),
        // A kind switch away from router drops the flag, like the passthrough exceptions above.
        ...(kind === 'router' && nextQuotaPriority !== undefined ? { quotaPriority: nextQuotaPriority } : {}),
        // Absent stays absent (= false, ROUT-1059); a kind switch away from router drops it.
        ...(kind === 'router' && nextQuotaLastResort !== undefined ? { quotaLastResort: nextQuotaLastResort } : {}),
        ...(kind === 'router' && nextQuotaAlert ? { quotaConsumptionAlert: nextQuotaAlert } : {}),
        // A kind switch away from router drops them, like the hourly alert.
        ...storedUsageAlerts(nextUsageAlerts, kind),
        ...(req.body.keepModelInToolLoop !== undefined ? { keepModelInToolLoop: req.body.keepModelInToolLoop } : {}),
        ...(req.body.reasoningOutput ? { reasoningOutput: req.body.reasoningOutput } : {}),
        // ROUT-1149: absent = leave as is.
        ...switches,
        ...guardrailsUpdate,
        ...piiUpdate,
        ...optimizersUpdate,
        ...(req.body.optimizersEnabled !== undefined ? { optimizersEnabled: req.body.optimizersEnabled } : {}),
      ...(req.body.securityEnabled !== undefined ? { securityEnabled: req.body.securityEnabled } : {}),
        ...(req.body.forwardUnreadableRequests !== undefined ? { forwardUnreadableRequests: req.body.forwardUnreadableRequests } : {}),
        ...(compactorNext ? { compactor: compactorNext } : {}),
        ...(rewriteNext ? { rewrite: rewriteNext } : {}),
        ...(auxiliaryUpdate ? { auxiliaryRequests: auxiliaryUpdate } : {}),
        ...(nextCallConfig ? { callConfig: nextCallConfig } : {}),
        ...(nextPrivacy ? { privacyRequirements: nextPrivacy } : {}),
        ...notificationsUpdate,
        ...(kind !== 'router' ? { kind } : {}),
        ...(kind === 'orchestrator' ? candidatesUpdate : {}),
        ...(kind === 'passthrough' && exceptionsNext?.length ? { exceptions: exceptionsNext } : {}),
        ...tokensUpdate,
      };
      for (const f of clearFields) delete (updated as unknown as Record<string, unknown>)[f];
      // A kind switch away from router drops the setting, like quotaPriority above.
      if (kind !== 'router') delete updated.auxiliaryRequests;
      // RLY-702: an orchestrator serves no forwarded path of its own, so it carries no authorisation.
      if (kind === 'orchestrator') delete updated.forwardUnreadableRequests;
      // ROUT-937: a router that is (or becomes) an orchestrator carries no routing profile, like the other
      // kind-specific settings above.
      if (!supportsRoutingProfile(kind)) {
        routingProfileRemoved = updated.routingProfileId ?? updated.profileId;
        delete updated.routingProfileId;
        delete updated.profileId;
      }
      const next = [...routers];
      next[index] = updated;
      return next;
    });
    const changeId = await recordChange(req, 'router:update', { id: req.params.id, ...(routingProfileRemoved ? { routingProfileRemoved } : {}) }, diffConfig(before, updated, ROUTER_CHANGE_FIELDS));
    if (traceCaptureChange !== undefined) audit(req, traceCaptureChange ? 'trace:capture-enable' : 'trace:capture-disable', 'success', { id: req.params.id, kind: updated.kind ?? 'router' });
    if (securityChange !== undefined) audit(req, securityChange ? 'security:enable' : 'security:disable', 'success', { id: req.params.id });
    const warnings = await unknownModelWarnings(updated.models ?? []);
    return reply.send({ ...(await toRouterResponse(updated, finalRouters, await routerResponseContext(req))), ...(warnings ? { warnings } : {}), ...(changeId ? { changeId } : {}) });
  });

  fastify.patch<{
    Params: { id: string };
    Body: { guardrails?: GuardrailConfig; pii?: PiiConfig; revision?: string };
  }>('/api/routers/:id/guardrails', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply)) return;
    const taken = takeRevision(req.body);
    if ('error' in taken) return reply.status(400).send(taken.error);
    const sentRevision = taken.revision;
    let guardrailsParsed: GuardrailConfig | undefined;
    if (req.body.guardrails !== undefined) {
      const parsed = guardrailConfigSchema.safeParse(req.body.guardrails);
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid guardrails config', details: parsed.error.issues });
      guardrailsParsed = parsed.data as GuardrailConfig;
      // Same registry check as PUT: only judge ids the stored router does not already hold count.
      const stored = (await readConfig('routers')).find(r => r.id === req.params.id);
      if (stored) {
        const modelsError = await validateRoutingModels({ guardrails: guardrailsParsed }, stored);
        if (modelsError) return reply.status(400).send({ error: modelsError });
        const notSelectable = await modelNotSelectableBody({ guardrails: guardrailsParsed }, stored);
        if (notSelectable) return reply.status(400).send(notSelectable);
      }
    }
    let piiParsed: PiiConfig | undefined;
    if (req.body.pii !== undefined) {
      const parsed = piiConfigSchema.safeParse(req.body.pii);
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid pii config', details: parsed.error.issues });
      piiParsed = parsed.data as PiiConfig;
    }
    let updated!: RouterConfig;
    let before!: RouterConfig;
    const finalRouters = await updateConfig('routers', (routers) => {
      const index = routers.findIndex(p => p.id === req.params.id);
      if (index === -1) throw new ConfigUpdateAbort(404, { error: 'Not found' });
      const router = routers[index]!;
      assertRevision(sentRevision, routerRevision(router));
      before = router;
      const guardrailsUpdate: { guardrails?: GuardrailConfig } = guardrailsParsed !== undefined ? { guardrails: guardrailsParsed } : router.guardrails ? { guardrails: router.guardrails } : {};
      const piiUpdate: { pii?: PiiConfig } = piiParsed !== undefined ? { pii: piiParsed } : router.pii ? { pii: router.pii } : {};
      updated = { ...router, ...guardrailsUpdate, ...piiUpdate };
      const next = [...routers];
      next[index] = updated;
      return next;
    });
    const changeId = await recordChange(req, 'router:update', { id: req.params.id }, diffConfig(before, updated, ROUTER_CHANGE_FIELDS));
    return reply.send({ ...(await toRouterResponse(updated, finalRouters, await routerResponseContext(req))), ...(changeId ? { changeId } : {}) });
  });

  fastify.delete<{ Params: { id: string } }>('/api/routers/:id', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply)) return;
    let deletedName: string | undefined;
    await updateConfig('routers', (routers) => {
      const deleted = routers.find(p => p.id === req.params.id);
      if (!deleted) throw new ConfigUpdateAbort(404, { error: 'Not found' });
      deletedName = deleted.name;
      return routers.filter(p => p.id !== req.params.id);
    });
    // A deleted router leaves its spend group (a dangling id would hide a membership nobody can see).
    await updateConfig('spendGroups', groups => groups.some(g => g.routerIds.includes(req.params.id))
      ? groups.map(g => ({ ...g, routerIds: g.routerIds.filter(id => id !== req.params.id) }))
      : groups);
    void emitEvent('config.router_deleted', 'info', { routerId: req.params.id, name: deletedName }, { log: req.log });
    audit(req, 'router:delete', 'success', { id: req.params.id });
    return reply.status(204).send();
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // OPTIMIZERS
  // ══════════════════════════════════════════════════════════════════════════════

  // Read-only catalog of installed optimizers, resolved from the in-memory registry
  // (empty when the optimizer modules are not bootstrapped, e.g. bare-fastify tests).
  fastify.get('/api/optimizers', async (req, reply) => {
    if (!requirePerm(req, 'optimizers:read', reply)) return;
    const registry = getOptimizerRegistry();
    const installed = (registry?.list() ?? []).map(o => ({ id: o.id, klass: o.klass, cacheSafety: OPTIMIZER_CATALOG[o.id].cacheSafety, installed: true }));
    return reply.send(installed);
  });

  // Every llmlingua-2 checkpoint installable on THIS host, with its state and
  // live download progress. Read-only, no prompt content, no router scope: it
  // describes the service install, which is shared by every router.
  fastify.get('/api/optimizers/llmlingua2/model', async (req, reply) => {
    if (!requirePerm(req, 'optimizers:read', reply)) return;
    const problem = llmlingua2Model.runtimeProblem();
    return reply.send({
      // installed = package present; usable = it also loads on this host.
      runtimeInstalled: problem?.reason !== 'not_installed',
      runtimeUsable: problem === null,
      runtimeReason: problem?.reason,
      runtimeDetail: problem?.detail,
      checkpoints: llmlingua2Model.checkpointStates(),
    });
  });

  // Start one checkpoint's download. 202 and return: it is hundreds of
  // megabytes, so the caller polls the GET above instead of holding a request
  // open. The key must be one this host publishes; free text is refused rather
  // than fetched, since fetching is what costs the disk.
  fastify.post<{ Body: { key?: string } }>('/api/optimizers/llmlingua2/model', async (req, reply) => {
    if (!requirePerm(req, 'optimizers:manage', reply)) return;
    const problem = llmlingua2Model.runtimeProblem();
    if (problem) {
      return reply.status(409).send({ error: 'optimizer_runtime_unavailable', message: llmlingua2Model.describeRuntimeFailure(problem) });
    }
    const started = llmlingua2Model.startDownload(req.body?.key);
    if (!started.ok) return reply.status(400).send({ error: started.error });
    return reply.status(202).send({
      runtimeInstalled: true,
      runtimeUsable: true,
      checkpoints: llmlingua2Model.checkpointStates(),
    });
  });

  // Dry-run: apply the given steps to sample messages and report token deltas.
  // Pure — no upstream call, no config write.
  fastify.post<{ Body: { routerId?: string; model?: string; sampleMessages: Message[]; steps: { id: string; enabled: boolean; threshold?: number }[] } }>('/api/optimizers/preview', async (req, reply) => {
    if (!requirePerm(req, 'optimizers:read', reply)) return;
    const parsed = previewBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Invalid preview request', details: parsed.error.issues });
    let router: RouterConfig | undefined;
    if (parsed.data.routerId) {
      const routers = await readConfig('routers');
      router = routers.find(p => p.id === parsed.data.routerId);
      if (!router) return reply.status(404).send({ error: 'Not found' });
      if (!inRouterScope(req, router.id)) return notAssigned(reply);
    }
    let steps = parsed.data.steps as OptimizerConfig['steps'] | undefined;
    let pipeline: { kind: 'profile' | 'custom' | 'none' | 'disabled'; profileId?: string; label: string } = { kind: 'custom', label: 'Custom' };
    if (!steps) {
      if (!router) return reply.status(400).send({ error: 'steps or routerId is required' });
      // Switch off (ROUT-923): the router runs no optimizer, so the preview shows none. Explicit steps still preview.
      if (router.optimizersEnabled !== true) {
        steps = [];
        pipeline = { kind: 'disabled', label: 'Disabled' };
      } else {
        const profile = await resolveOptimizerProfile(router);
        steps = profile?.optimizers.steps ?? [];
        if (router.optimizerProfileId === null) pipeline = { kind: 'none', label: 'None' };
        else if (profile && profile.id !== CUSTOM_PROFILE_ID) pipeline = { kind: 'profile', profileId: profile.id, label: profile.label };
      }
    }
    const result = await runPreview({
      registry: getOptimizerRegistry(),
      sampleMessages: parsed.data.sampleMessages as Message[],
      steps,
      ...(parsed.data.model ? { model: parsed.data.model } : {}),
      ...(router ? { router } : {}),
    });
    return reply.send({ ...result, pipeline });
  });

  // Read-only: the guardrails and PII policies a request on this router would run,
  // resolved by applyProfiles exactly as the request pipeline does. Nothing is
  // called and nothing is written; the body can preview an unsaved assignment.
  fastify.post<{ Body: unknown }>('/api/security/preview', async (req, reply) => {
    if (!requirePerm(req, 'router:read', reply)) return;
    const parsed = securityPreviewBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: 'Invalid preview request', details: parsed.error.issues });
    const routers = await readConfig('routers');
    const stored = routers.find(p => p.id === parsed.data.routerId);
    if (!stored) return reply.status(404).send({ error: 'Not found' });
    if (!inRouterScope(req, stored.id)) return notAssigned(reply);
    let router: RouterConfig = stored;
    const assign = parsed.data.security;
    if (assign !== undefined) {
      const { securityProfileId: _current, ...rest } = stored;
      if (typeof assign === 'string') {
        if (!(await listProfiles('security')).some(p => p.id === assign)) {
          return reply.status(404).send({ error: 'profile_not_found', kind: 'security' });
        }
        router = { ...rest, securityProfileId: assign };
      } else {
        router = assign === null ? { ...rest, securityProfileId: null } : rest;
      }
      // A security choice previewed here is shown as it would run with the switch on (ROUT-924).
      router = { ...router, securityEnabled: true };
    }
    const [profile, effective] = await Promise.all([resolveSecurityProfile(router), applyProfiles(router)]);
    const pipeline: { kind: 'disabled' | 'profile' | 'custom' | 'none'; profileId?: string; label: string } =
      router.securityEnabled !== true ? { kind: 'disabled', label: 'Disabled' }
      : router.securityProfileId === null ? { kind: 'none', label: 'None' }
        : profile && profile.id !== CUSTOM_PROFILE_ID ? { kind: 'profile', profileId: profile.id, label: profile.label }
          : { kind: 'custom', label: 'Custom' };
    // What would act on a request: counts for the confirmation before switching security off (ROUT-924).
    const activeRules = (effective.guardrails?.rules ?? []).filter(r => r.enabled !== false).length + (effective.guardrails?.detectInjection === true ? 1 : 0);
    const activePii = (effective.pii?.policies ?? []).filter(p => p.enabled !== false).length;
    return reply.send({
      pipeline,
      guardrails: effective.guardrails ?? { rules: [] },
      pii: effective.pii ?? { policies: [] },
      active: { rules: activeRules, piiPolicies: activePii },
    });
  });

  const tagsSchema = z.record(z.string().max(128), z.string().max(512))
    .optional()
    .superRefine((val, ctx) => {
      if (val && Object.keys(val).length > 50) {
        ctx.addIssue({ code: 'custom', message: 'tags: maximum 50 entries' });
      }
    });

  const createTokenBodySchema = z.object({
    /** Manual value (ROUT-1313); absent = generated. Outer spaces are not part of a token. */
    token: z.string().trim().optional(),
    labels: z.array(z.string()).optional(),
    tags: tagsSchema,
    scopes: z.array(z.string()).optional(),
    expiresAt: z.string().datetime({ offset: true }).refine(
      v => new Date(v) > new Date(),
      { message: 'expiresAt must be in the future' }
    ).optional(),
    userId: tokenUserSchema.optional(),
  });

  const updateTokenBodySchema = z.object({
    models: z.array(z.object({
      modelId: z.string(),
      limitsMode: z.enum(['replace', 'extend', 'disable']).optional(),
      limits: z.array(limitSchema).optional(),
    })).optional(),
    labels: z.array(z.string()).optional(),
    tags: tagsSchema,
    scopes: z.array(z.string()).optional(),
    userId: tokenUserSchema.optional(),
  });

  fastify.post<{ Params: { id: string }, Body: { token?: string; labels?: string[]; tags?: Record<string, string>; scopes?: string[]; expiresAt?: string; userId?: string | null } }>('/api/routers/:id/tokens', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply, ['token:write'])) return;

    // The import adds a token with its own value and id to an existing router (replace, ROUT-1316).
    const imported = importToken(req);
    if (isRefusal(imported)) return reply.status(imported.status).send(imported.body);
    if (imported) {
      await queueTokenWrite(() => updateConfig('routers', async (routers) => {
        const index = routers.findIndex(p => p.id === req.params.id);
        if (index === -1) throw new ConfigUpdateAbort(404, { error: 'Not found' });
        assertTokensFree([imported], routers, await readConfig('experiments'));
        const next = [...routers];
        next[index] = { ...routers[index]!, tokens: [...(routers[index]!.tokens ?? []), imported] };
        return next;
      }));
      audit(req, 'token:create', 'success', { routerId: req.params.id, source: 'import' });
      return reply.send({ token: imported.token, tokenInfo: { ...imported, token: undefined, revision: tokenRevision(imported) } });
    }

    const parsed = createTokenBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid token request', parsed.error));
    const noUser = await unknownUserBody(parsed.data.userId);
    if (noUser) return reply.status(404).send(noUser);

    const issued = await issueRouterToken(parsed.data.token, async (rawToken) => {
      const newToken: RouterToken = limitExpiry(req, {
        id: uuidv4(),
        token: rawToken,
        tokenSnippet: rawToken.substring(0, 10),
        createdAt: new Date().toISOString(),
        ...(parsed.data.labels ? { labels: parsed.data.labels } : {}),
        ...(parsed.data.tags ? { tags: parsed.data.tags } : {}),
        ...(parsed.data.scopes ? { scopes: parsed.data.scopes } : {}),
        ...(parsed.data.expiresAt ? { expiresAt: parsed.data.expiresAt } : {}),
        ...(parsed.data.userId ? { userId: parsed.data.userId } : {}),
      });
      await updateConfig('routers', (routers) => {
        const index = routers.findIndex(p => p.id === req.params.id);
        if (index === -1) throw new ConfigUpdateAbort(404, { error: 'Not found' });
        const updated = { ...routers[index]! };
        updated.tokens = [...(updated.tokens ?? []), newToken];
        const next = [...routers];
        next[index] = updated;
        return next;
      });
      return newToken;
    });
    if (!issued.ok) return reply.status(issued.status).send(issued.body);
    const newToken = issued.saved;
    audit(req, 'token:create', 'success', { routerId: req.params.id, source: parsed.data.token === undefined ? 'generated' : 'manual', ...(newToken.userId ? { userId: newToken.userId } : {}) });
    return reply.send({ token: issued.raw, tokenInfo: { ...newToken, token: undefined, revision: tokenRevision(newToken) } });
  });

  fastify.put<{ Params: { id: string, tokenId: string }; Body: { models?: TokenModelRef[], labels?: string[], tags?: Record<string, string>, scopes?: string[], userId?: string | null, revision?: string } }>('/api/routers/:id/tokens/:tokenId', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply, ['token:write'])) return;

    const parsed = updateTokenBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid token', parsed.error));
    if (parsed.data.models !== undefined) {
      const stored = (await readConfig('routers')).find(r => r.id === req.params.id);
      const notSelectable = stored && await modelNotSelectableBody({ models: parsed.data.models }, stored);
      if (notSelectable) return reply.status(400).send(notSelectable);
    }

    const noUser = await unknownUserBody(parsed.data.userId);
    if (noUser) return reply.status(404).send(noUser);

    const taken = takeRevision(req.body);
    if ('error' in taken) return reply.status(400).send(taken.error);
    let updatedToken!: RouterToken;
    await updateConfig('routers', (routers) => {
      const index = routers.findIndex(p => p.id === req.params.id);
      if (index === -1) throw new ConfigUpdateAbort(404, { error: 'Router not found' });
      const router = routers[index]!;
      if (!router.tokens) throw new ConfigUpdateAbort(404, { error: 'Token not found' });
      const tokenIndex = router.tokens.findIndex(t => t.id === req.params.tokenId);
      if (tokenIndex === -1) throw new ConfigUpdateAbort(404, { error: 'Token not found' });
      assertRevision(taken.revision, tokenRevision(router.tokens[tokenIndex]!));
      const token = { ...router.tokens[tokenIndex]! };
      // `replace` is the default: store it implicitly so every surface writes the same JSON.
      if (parsed.data.models !== undefined)
        token.models = parsed.data.models.map(({ limitsMode, ...m }) => (
          limitsMode && limitsMode !== 'replace' ? { ...m, limitsMode } : m
        )) as TokenModelRef[];
      if (parsed.data.labels !== undefined) token.labels = parsed.data.labels;
      if (parsed.data.tags !== undefined) token.tags = parsed.data.tags;
      if (parsed.data.scopes !== undefined) token.scopes = parsed.data.scopes;
      if (parsed.data.userId === null) delete token.userId;
      else if (parsed.data.userId !== undefined) token.userId = parsed.data.userId;
      updatedToken = token;
      const tokens = [...router.tokens];
      tokens[tokenIndex] = token;
      const next = [...routers];
      next[index] = { ...router, tokens };
      return next;
    });

    audit(req, 'token:update', 'success', { routerId: req.params.id, tokenId: req.params.tokenId, ...(parsed.data.userId !== undefined ? { userId: parsed.data.userId } : {}) });
    return reply.send({ ...updatedToken, token: undefined, revision: tokenRevision(updatedToken) });
  });

  fastify.delete<{ Params: { id: string, tokenId: string } }>('/api/routers/:id/tokens/:tokenId', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply, ['token:write'])) return;
    await updateConfig('routers', (routers) => {
      const index = routers.findIndex(p => p.id === req.params.id);
      if (index === -1) throw new ConfigUpdateAbort(404, { error: 'Router not found' });
      const router = routers[index]!;
      if (!router.tokens) throw new ConfigUpdateAbort(404, { error: 'Token not found' });
      const tokenIndex = router.tokens.findIndex(t => t.id === req.params.tokenId);
      if (tokenIndex === -1) throw new ConfigUpdateAbort(404, { error: 'Token not found' });
      const tokens = router.tokens.filter((_, i) => i !== tokenIndex);
      const next = [...routers];
      next[index] = { ...router, tokens };
      return next;
    });
    audit(req, 'token:delete', 'success', { routerId: req.params.id, tokenId: req.params.tokenId });
    return reply.status(204).send();
  });

  fastify.post<{ Params: { id: string }; Body: { userId: string; role: string } }>('/api/routers/:id/members', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply)) return;
    const users = await readConfig('users');
    if (!users.find(u => u.id === req.body.userId)) return reply.status(404).send({ error: 'User not found' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const created: RouterMember = { userId: req.body.userId, role: req.body.role as any, origin: 'assigned' };
    await updateConfig('routers', (routers) => {
      const index = routers.findIndex(p => p.id === req.params.id);
      if (index === -1) throw new ConfigUpdateAbort(404, { error: 'Router not found' });
      const router = routers[index]!;
      const members = router.members ?? [];
      if (members.find(m => m.userId === req.body.userId)) {
        throw new ConfigUpdateAbort(409, { error: 'User is already a member' });
      }
      const next = [...routers];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      next[index] = { ...router, members: [...members, created] };
      return next;
    });
    return reply.status(201).send({ userId: req.body.userId, role: req.body.role, revision: memberRevision(created) });
  });

  fastify.put<{ Params: { id: string, userId: string }; Body: { role: string; revision?: string } }>('/api/routers/:id/members/:userId', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply)) return;
    const taken = takeRevision(req.body);
    if ('error' in taken) return reply.status(400).send(taken.error);
    let updatedMember!: { userId: string; role: string };
    await updateConfig('routers', (routers) => {
      const index = routers.findIndex(p => p.id === req.params.id);
      if (index === -1) throw new ConfigUpdateAbort(404, { error: 'Router not found' });
      const router = routers[index]!;
      if (!router.members) throw new ConfigUpdateAbort(404, { error: 'Member not found' });
      const memberIndex = router.members.findIndex(m => m.userId === req.params.userId);
      if (memberIndex === -1) throw new ConfigUpdateAbort(404, { error: 'Member not found' });
      assertRevision(taken.revision, memberRevision(router.members[memberIndex]!));
      const members = [...router.members];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      updatedMember = { ...members[memberIndex]!, role: req.body.role as any };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      members[memberIndex] = updatedMember as any;
      const next = [...routers];
      next[index] = { ...router, members };
      return next;
    });
    return reply.send({ ...updatedMember, revision: memberRevision(updatedMember as RouterMember) });
  });

  fastify.delete<{ Params: { id: string, userId: string } }>('/api/routers/:id/members/:userId', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply)) return;
    await updateConfig('routers', (routers) => {
      const index = routers.findIndex(p => p.id === req.params.id);
      if (index === -1) throw new ConfigUpdateAbort(404, { error: 'Router not found' });
      const router = routers[index]!;
      if (!router.members) throw new ConfigUpdateAbort(404, { error: 'Member not found' });
      const memberIndex = router.members.findIndex(m => m.userId === req.params.userId);
      if (memberIndex === -1) throw new ConfigUpdateAbort(404, { error: 'Member not found' });
      const members = router.members.filter((_, i) => i !== memberIndex);
      const next = [...routers];
      next[index] = { ...router, members };
      return next;
    });
    return reply.status(204).send();
  });

  fastify.get<{ Params: { id: string } }>('/api/routers/:id/privacy', async (req, reply) => {
    if (!requirePerm(req, 'router:read', reply)) return;
    const router = (await readConfig('routers')).find(p => p.id === req.params.id);
    if (!router) return reply.status(404).send({ error: 'Router not found' });
    return reply.send(await buildPrivacyDiagnostics(router));
  });

  /** Eligibility under unsaved requirements (the editor draft): same computation as GET, nothing is stored. */
  fastify.post<{ Params: { id: string }; Body: { privacyRequirements?: PrivacyRequirements | null } }>('/api/routers/:id/privacy/preview', async (req, reply) => {
    if (!requirePerm(req, 'router:read', reply)) return;
    const router = (await readConfig('routers')).find(p => p.id === req.params.id);
    if (!router) return reply.status(404).send({ error: 'Router not found' });
    const parsed = privacyRequirementsSchema.nullable().optional().safeParse(req.body?.privacyRequirements);
    if (!parsed.success) return reply.status(400).send({ error: 'Invalid privacyRequirements', details: parsed.error.flatten() });
    const { privacyRequirements: _own, ...rest } = router;
    return reply.send(await buildPrivacyDiagnostics(parsed.data ? { ...rest, privacyRequirements: parsed.data as PrivacyRequirements } : rest));
  });

  // ── Playground presets (#99) ──────────────────────────────────────────────

  fastify.get<{ Params: { id: string } }>('/api/routers/:id/playground-presets', async (req, reply) => {
    if (!requirePerm(req, 'router:read', reply)) return;
    const routers = await readConfig('routers');
    const router = routers.find(p => p.id === req.params.id);
    if (!router) return reply.status(404).send({ error: 'Router not found' });
    return reply.send(router.playgroundPresets ?? []);
  });

  fastify.post<{
    Params: { id: string };
    Body: { name: string; systemPrompt: string; messages?: Array<{ role: 'user' | 'assistant'; content: string }> };
  }>('/api/routers/:id/playground-presets', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply)) return;
    const { name, systemPrompt, messages } = req.body;
    if (!name?.trim()) return reply.status(400).send({ error: 'name is required' });
    if (systemPrompt === undefined) return reply.status(400).send({ error: 'systemPrompt is required' });
    const preset = { id: randomUUID(), name: name.trim(), systemPrompt, ...(messages ? { messages } : {}) };
    await updateConfig('routers', (routers) => {
      const index = routers.findIndex(p => p.id === req.params.id);
      if (index === -1) throw new ConfigUpdateAbort(404, { error: 'Router not found' });
      const router = routers[index]!;
      const next = [...routers];
      next[index] = { ...router, playgroundPresets: [...(router.playgroundPresets ?? []), preset] };
      return next;
    });
    return reply.status(201).send(preset);
  });

  fastify.delete<{ Params: { id: string; presetId: string } }>('/api/routers/:id/playground-presets/:presetId', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply)) return;
    await updateConfig('routers', (routers) => {
      const index = routers.findIndex(p => p.id === req.params.id);
      if (index === -1) throw new ConfigUpdateAbort(404, { error: 'Router not found' });
      const router = routers[index]!;
      const before = (router.playgroundPresets ?? []).length;
      const playgroundPresets = (router.playgroundPresets ?? []).filter(p => p.id !== req.params.presetId);
      if (playgroundPresets.length === before) throw new ConfigUpdateAbort(404, { error: 'Preset not found' });
      const next = [...routers];
      next[index] = { ...router, playgroundPresets };
      return next;
    });
    return reply.status(204).send();
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // CURRENT USER (me)
  // ══════════════════════════════════════════════════════════════════════════════

  fastify.get('/api/me', async (req, reply) => {
    const userId = req.dashUser!.id;
    const users = await readConfig('users');
    const user = users.find(u => u.id === userId);
    if (!user) return reply.status(404).send(apiError('user_not_found'));
    // The instance default language is not sensitive: every user needs it to pick the UI
    // language when they have no personal choice, also without settings:read (ROUT-633).
    const defaultLanguage = (await readConfig('settings'))?.defaultLanguage;
    return reply.send({ id: user.id, email: user.email, roleId: user.roleId, permissions: req.dashUser!.permissions, ...(req.tokenExpiresAt ? { tokenExpiresAt: req.tokenExpiresAt } : {}), ...(user.language ? { language: user.language } : {}), ...(defaultLanguage ? { defaultLanguage } : {}) });
  });

  // Dashboard-owned language list — server only checks length, never the ~40-language catalog.
  const languageBodySchema = z.object({ language: z.string().min(1).max(10) });

  fastify.patch<{ Body: { language: string } }>('/api/me/language', async (req, reply) => {
    const parsed = languageBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(apiError('invalid_language', { max: 10 }, [{ path: 'language', message: 'invalid' }]));
    await updateUser(req.dashUser!.id, user => ({ ...user, language: parsed.data.language }));
    return reply.send({ language: parsed.data.language });
  });

  fastify.put<{
    Body: { currentPassword: string; newEmail?: string; newPassword?: string };
  }>('/api/me', async (req, reply) => {
    if (refuseTokenCaller(req, reply)) return reply;
    const userId = req.dashUser!.id;
    const { currentPassword, newEmail, newPassword } = req.body;
    if (!currentPassword) return reply.status(400).send(apiError('required_fields', { fields: 'currentPassword' }, [{ path: 'currentPassword', message: 'required' }]));
    const user = (await readConfig('users')).find(u => u.id === userId);
    if (!user) return reply.status(404).send(apiError('user_not_found'));
    const wrongPassword = apiError('current_password_invalid');
    const { ok: pwOk } = await verifyPassword(currentPassword, user.passwordHash);
    if (!pwOk) return reply.status(401).send(wrongPassword);
    // bcrypt stays outside the lock; a password too short is refused inside, after the email check.
    const newHash = newPassword && newPassword.length >= 8 ? await hashPassword(newPassword) : undefined;
    const updated = await updateUser(userId, (current, users) => {
      // The password was verified against the earlier record: a change since then voids it.
      if (current.passwordHash !== user.passwordHash) throw new ConfigUpdateAbort(401, wrongPassword);
      let next = current;
      if (newEmail && newEmail !== current.email) {
        if (users.some(u => u.email === newEmail)) throw new ConfigUpdateAbort(409, apiError('email_taken', { email: newEmail }));
        next = { ...next, email: newEmail };
      }
      if (newPassword) {
        if (!newHash) throw new ConfigUpdateAbort(400, apiError('password_too_short', { min: 8 }));
        next = { ...next, passwordHash: newHash };
      }
      return next;
    });
    return reply.send({ id: updated.id, email: updated.email, roleId: updated.roleId });
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // USERS
  // ══════════════════════════════════════════════════════════════════════════════

  // Strip credential-derived fields; totpEnabled stays (UsersPage needs it).
  const publicUser = ({ passwordHash: _p, refreshTokens: _r, totpSecret: _s, backupCodes: _b, accessTokens: _t, ...rest }: UserConfig) => rest;

  fastify.get('/api/users', async (req, reply) => {
    if (!requirePerm(req, 'user:read', reply)) return;
    const users = await readConfig('users');
    return reply.send(await withAffectedSpendLimits(req, 'userId', users.map(publicUser)));
  });

  fastify.post<{
    Body: { email: string; password: string; roleId?: string; routerIds?: string[] }
  }>('/api/users', async (req, reply) => {
    if (!requirePerm(req, 'user:write', reply)) return;
    if (refuseTokenCaller(req, reply)) return reply;
    const allRoles = getEffectiveRoles(await readConfig('roles'));
    if (!requireCovers(req, resolvePermissions(req.body.roleId ?? 'viewer', allRoles), reply)) return;
    const user: UserConfig = {
      id: uuidv4(),
      email: req.body.email,
      passwordHash: await hashPassword(req.body.password),
      roleId: req.body.roleId ?? 'viewer',
      routerIds: req.body.routerIds ?? [],
    };
    await updateConfig('users', users => {
      if (users.some(u => u.email === user.email)) throw new ConfigUpdateAbort(409, apiError('email_taken', { email: user.email }));
      return [...users, user];
    });
    audit(req, 'user:create', 'success', { email: user.email });
    return reply.status(201).send(publicUser(user));
  });

  fastify.put<{
    Params: { id: string };
    Body: { email?: string; roleId?: string; newPassword?: string };
  }>('/api/users/:id', async (req, reply) => {
    if (!requirePerm(req, 'user:write', reply)) return;
    const { email, roleId, newPassword } = req.body;
    // A new password, or the caller's own email, is a change of credentials.
    if ((newPassword || (email && req.params.id === req.dashUser!.id)) && refuseTokenCaller(req, reply)) return reply;
    const allRoles = getEffectiveRoles(await readConfig('roles'));
    const newHash = newPassword && newPassword.length >= 8 ? await hashPassword(newPassword) : undefined;
    let denied = false;
    const updated = await updateUser(req.params.id, (user, users) => {
      // Role, routers and identity of an SSO account come from the identity provider at each login (ROUT-626).
      if (isSsoAccount(user) && (email || roleId || newPassword)) {
        throw new ConfigUpdateAbort(422, apiError('sso_managed'));
      }
      // requireCovers has already replied 403: leave the record as it is.
      if (!requireCovers(req, resolvePermissions(user.roleId, allRoles), reply)
        || (roleId && !requireCovers(req, resolvePermissions(roleId, allRoles), reply))) {
        denied = true;
        return user;
      }
      let next = user;
      if (email && email !== user.email) {
        if (users.some(u => u.email === email)) throw new ConfigUpdateAbort(409, apiError('email_taken', { email }));
        next = { ...next, email };
      }
      if (roleId) {
        // Ensure at least one admin remains
        const isLastAdmin = user.roleId === 'admin' && roleId !== 'admin' &&
          users.filter(u => u.roleId === 'admin').length === 1;
        if (isLastAdmin) throw new ConfigUpdateAbort(409, apiError('last_admin'));
        next = { ...next, roleId };
      }
      if (newPassword) {
        if (!newHash) throw new ConfigUpdateAbort(400, apiError('password_too_short', { min: 8 }));
        next = { ...next, passwordHash: newHash };
      }
      return next;
    });
    if (denied) return reply;
    audit(req, 'user:update', 'success', { id: req.params.id });
    return reply.send({ id: updated.id, email: updated.email, roleId: updated.roleId, routerIds: updated.routerIds });
  });

  fastify.delete<{ Params: { id: string } }>('/api/users/:id', async (req, reply) => {
    if (!requirePerm(req, 'user:write', reply)) return;
    const allRoles = getEffectiveRoles(await readConfig('roles'));
    let denied = false;
    await updateConfig('users', users => {
      const target = users.find(u => u.id === req.params.id);
      if (!target) throw new ConfigUpdateAbort(404, apiError('user_not_found'));
      if (!requireCovers(req, resolvePermissions(target.roleId, allRoles), reply)) {
        denied = true;
        return users;
      }
      // Ensure at least one admin remains
      if (target.roleId === 'admin' && users.filter(u => u.roleId === 'admin').length === 1) {
        throw new ConfigUpdateAbort(409, apiError('last_admin'));
      }
      return users.filter(u => u.id !== req.params.id);
    });
    if (denied) return reply;
    audit(req, 'user:delete', 'success', { id: req.params.id });
    return reply.status(204).send();
  });

  /** The 400 body of an unknown `auxiliary` filter value (ROUT-1110), shared by usage and timeline. */
  const invalidAuxiliary = (value: string | undefined) => {
    if (!value || isAuxiliaryFilter(value)) return undefined;
    const message = `Expected one of: ${AUXILIARY_FILTERS.join(', ')}`;
    return { error: 'validation_failed', message: `Invalid auxiliary. ${message}`, fields: [{ path: 'auxiliary', message }] };
  };

  /**
   * `status` filter of GET /api/usage and the MCP tools (ROUT-1098): comma-separated HTTP statuses (100-599) and/or `unknown`
   * (a failed call whose record carries no status). Returns the parsed set, or the 400 body naming the bad value.
   */
  const parseStatusFilter = (value: string | undefined): { set?: Set<string> } | { bad: { error: string; message: string; fields: { path: string; message: string }[] } } => {
    if (!value || value === 'all') return {};
    const parts = value.split(',').map(p => p.trim()).filter(Boolean);
    const invalid = parts.find(p => p !== 'unknown' && !(/^\d{3}$/.test(p) && Number(p) >= 100 && Number(p) <= 599));
    if (invalid !== undefined || parts.length === 0) {
      const message = 'Expected a comma-separated list of HTTP statuses (100-599) and/or unknown';
      return { bad: { error: 'validation_failed', message: `Invalid status. ${message}`, fields: [{ path: 'status', message }] } };
    }
    return { set: new Set(parts) };
  };

  const matchesStatus = (r: { errorStatus?: number | undefined; outcome: string }, wanted: Set<string>): boolean =>
    r.errorStatus !== undefined ? wanted.has(String(r.errorStatus)) : wanted.has('unknown') && r.outcome !== 'success' && r.outcome !== 'blocked';

  // ─── POST /api/users/:id/2fa/reset ──────────────────────────────────────────
  fastify.post<{ Params: { id: string } }>('/api/users/:id/2fa/reset', async (req, reply) => {
    if (!requirePerm(req, 'user:write', reply)) return;
    if (refuseTokenCaller(req, reply)) return reply;
    const allRoles = getEffectiveRoles(await readConfig('roles'));
    let denied = false;
    await updateUser(req.params.id, user => {
      if (!requireCovers(req, resolvePermissions(user.roleId, allRoles), reply)) {
        denied = true;
        return user;
      }
      const { totpSecret: _s, totpEnabled: _e, backupCodes: _b, ...rest } = user;
      return rest;
    });
    if (denied) return reply;
    req.log.info({ adminId: req.dashUser!.id, targetUserId: req.params.id }, '2FA reset by admin');
    return reply.send({ ok: true });
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // USAGE STATS
  // ══════════════════════════════════════════════════════════════════════════════

  fastify.get<{ Querystring: { period?: string; routerId?: string; routerIds?: string; modelIds?: string; tokenIds?: string; experimentIds?: string; callType?: string; requestType?: string; auxiliary?: string; outcome?: string; status?: string; from?: string; to?: string; page?: string; pageSize?: string; endUserId?: string; sessionId?: string; savings?: string; series?: string; cacheSwitch?: string; cacheQuota?: string; [key: string]: string | undefined } }>('/api/usage', async (req, reply) => {
    if (!requirePerm(req, 'report:read', reply)) return;
    const records = await scopedUsage(req);
    const { period = 'monthly', routerId, routerIds, modelIds, tokenIds, experimentIds, callType, requestType, auxiliary, outcome, from, to, endUserId, sessionId } = req.query;
    const badAuxiliary = invalidAuxiliary(auxiliary);
    if (badAuxiliary) return reply.status(400).send(badAuxiliary);
    const statusFilter = parseStatusFilter(req.query.status);
    if ('bad' in statusFilter) return reply.status(400).send(statusFilter.bad);
    const page = Math.max(1, parseInt(req.query.page ?? '1', 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize ?? '100', 10) || 100));
    const experiments = await readConfig('experiments');
    const filter: UsageFilter = {
      window: periodWindow(period, from, to), routerId, routerIds, modelIds, tokenIds, experimentIds, experiments, callType, requestType, auxiliary, outcome,
      endUserId, sessionId, cacheSwitch: req.query.cacheSwitch, tags: tagFilters(req.query),
    };
    const tagCount = Object.keys(filter.tags).length;

    let filtered = filterWindow(records, filter);
    const windowed = filtered;
    const routerIdSet = csvSet(routerIds);
    // Models the window still holds records for but the config no longer has (ROUT-292):
    // computed before the model filter so the dashboard filter keeps listing them.
    const configuredModelIds = new Set((await readConfig('instances')).map(i => i.id));
    // Passthrough and unresolved-model records carry the client's own model string, which is never configured.
    const deletedModelIds = [...new Set(filtered.filter(namesConfiguredModel).map(r => r.modelId))]
      .filter(id => !configuredModelIds.has(id)).sort();
    // Same for experiments (ROUT-1021): a deleted experiment keeps its calls, so the filter keeps listing it.
    const configuredExperimentIds = new Set(experiments.map(e => e.id));
    const deletedExperimentIds = [...new Set(filtered.flatMap(r => (r.experimentId !== undefined ? [r.experimentId] : [])))]
      .filter(id => !configuredExperimentIds.has(id)).sort();
    const modelIdSet = csvSet(modelIds);
    // Which router token the call came in on: narrows a router's traffic down
    // to one client without the client sending anything (T211).
    const tokenIdSet = csvSet(tokenIds);
    filtered = filterModelTokenOutcome(filtered, filter);
    // HTTP status of the failed attempt (ROUT-1098): `unknown` is a failed call with no recorded status, never a guess.
    if (statusFilter.set) {
      const wanted = statusFilter.set;
      filtered = filtered.filter(r => matchesStatus(r, wanted));
    }

    // What types the window actually holds, counted before the two type filters
    // narrow it (T210): a filter built from the filtered set would show only the
    // value already picked. Each map counts the whole window, so picking a caller
    // does not change the request-type counts or the other way round. Legacy
    // records carry neither field: they are all client chat calls.
    const byCallType: Record<string, number> = {};
    const byRequestType: Record<string, number> = {};
    for (const r of filtered) {
      const call = isCompletionCall(r.callType) ? 'completion' : r.callType!;
      byCallType[call] = (byCallType[call] ?? 0) + 1;
      const request = r.requestType ?? 'chat';
      byRequestType[request] = (byRequestType[request] ?? 0) + 1;
    }
    // Accessory requests of the window per kind (ROUT-1110), counted before the three type filters like the maps above.
    const byAuxiliary = countAuxiliary(filtered);

    filtered = filterTypes(filtered, filter);
    const auxiliaryFiltered = !!auxiliary && auxiliary !== 'all';

    // Cache and quota measures (ROUT-1259), opt-in like savings. Routing calls and task sequences are read on
    // the window before the model and type filters; the last hour runs the same filters on its own window.
    let cacheQuota: CacheQuotaSummary | undefined;
    if (req.query.cacheQuota === '1') {
      const narrow = (rs: StoredUsageRecord[]) => {
        let out = filterModelTokenOutcome(rs, filter);
        if (statusFilter.set) { const wanted = statusFilter.set; out = out.filter(r => matchesStatus(r, wanted)); }
        return filterTypes(out, filter);
      };
      const until = new Date();
      const lastHour = narrow(filterWindow(records, { ...filter, window: { since: new Date(until.getTime() - HOUR_MS), until } }));
      // The share of a connection needs every router's traffic: a caller scoped to some routers gets none.
      const allInWindow = req.dashUser?.routerIds ? null : filterWindow(records, { window: filter.window, tags: {} });
      const [instances, connections, routers] = await Promise.all([readConfig('instances'), readConfig('connections'), readConfig('routers')]);
      cacheQuota = cacheQuotaSummary({ instances, connections, routers, records: filtered, context: windowed, lastHour, allInWindow });
      // Consumption alerts (ROUT-1275) judge the router's whole traffic of the last 60 minutes, like the sweep: only the
      // router filters and the caller's scope apply, never the period or the model, type and outcome filters.
      const alertRouters = routers.filter(r => inRouterScope(req, r.id) && (!routerId || r.id === routerId) && (!routerIdSet || routerIdSet.has(r.id)));
      cacheQuota.usageAlerts = usageAlertsReadout(alertRouters, records, { instances, connections, routers }, until);
    }

    // Aggregate by model. Latencies collected per model to derive avg + p95 (leaderboard metrics, #80).
    const byModelAcc: Record<string, { tokens: TokenTotals; errors: number; errorsByStatus: Record<string, number>; success: number; latencies: number[]; records: typeof filtered }> = {};
    for (const r of filtered) {
      const entry = byModelAcc[r.modelId] ?? { tokens: emptyTokenTotals(), errors: 0, errorsByStatus: {}, success: 0, latencies: [], records: [] };
      addTokens(entry.tokens, r);
      entry.records.push(r);
      if (r.outcome === 'success') entry.success++;
      // A guardrail-blocked request is neither a success nor a model error — exclude it from the error count (#77).
      if (r.outcome !== 'success' && r.outcome !== 'blocked') {
        entry.errors++;
        // The sum of errorsByStatus is `errors`: a call without a recorded status counts as `unknown` (ROUT-1098).
        const key = r.errorStatus !== undefined ? String(r.errorStatus) : 'unknown';
        entry.errorsByStatus[key] = (entry.errorsByStatus[key] ?? 0) + 1;
      }
      if (typeof r.latencyMs === 'number') entry.latencies.push(r.latencyMs);
      byModelAcc[r.modelId] = entry;
    }
    const byModel: Record<string, UsageByModelEntry> = {};
    for (const [modelId, { tokens, latencies, records, errors, errorsByStatus, success }] of Object.entries(byModelAcc)) {
      const avgLatencyMs = latencies.length > 0 ? latencies.reduce((s, n) => s + n, 0) / latencies.length : 0;
      // A failed or blocked call is never part of a cost (RLY-777): the cost is over the successful ones only.
      const ok = records.filter(r => r.outcome === 'success');
      byModel[modelId] = {
        ...tokens, ...cacheTotals(records), errors, errorsByStatus, success,
        cost: knownCost(ok), unpricedCalls: unpricedCalls(ok), unknownCostCalls: unknownCostCalls(ok),
        ...subscriptionFields(records), avgLatencyMs, p95LatencyMs: p95(latencies),
      };
    }

    // Aggregate by callType — routing / guardrail / completion are distinct sub-activities (#77, BUG-5).
    // Records without callType default to completion (legacy data).
    const routingCalls = filtered.filter(r => r.callType === 'routing').length;
    const guardrailCalls = filtered.filter(r => r.callType === 'guardrail').length;
    const completionCalls = filtered.filter(r => isCompletionCall(r.callType)).length;
    // Successful calls only (RLY-777): every cost, count and subscription field below is over these.
    const answered = filtered.filter(r => r.outcome === 'success');
    const routingAnswered = answered.filter(r => r.callType === 'routing');
    const guardrailAnswered = answered.filter(r => r.callType === 'guardrail');
    const completionAnswered = answered.filter(r => isCompletionCall(r.callType));
    // Unknown cost stays null, never 0 (ROUT-778): see knownCost.
    const routingCost = knownCost(routingAnswered);
    const guardrailCost = knownCost(guardrailAnswered);
    const completionCost = knownCost(completionAnswered);
    // Included in a subscription (ROUT-1338), per call type: the same calls the three costs above count.
    const routingSub = subscriptionFields(routingAnswered);
    const guardrailSub = subscriptionFields(guardrailAnswered);
    const completionSub = subscriptionFields(completionAnswered);

    // Timeline for the selected period (hourly for daily, daily otherwise). A bucket with successful calls and no
    // known cost is null, never 0 (RLY-777).
    const buckets: Record<string, typeof answered> = {};
    for (const r of answered) {
      const key = period === 'daily' ? r.timestamp.slice(0, 13) : r.timestamp.slice(0, 10);
      (buckets[key] ??= []).push(r);
    }

    // Latency and TTFT distribution over successful client calls. The average
    // alone hides the tail, so the router dashboard reads median and p95 (T62).
    // ttftMs is optional on the record, hence its own sample count; streamed calls only (ROUT-1297).
    const clientCalls = filtered.filter(r => r.outcome === 'success' && isCompletionCall(r.callType));
    const latencySamples = clientCalls.map(r => r.latencyMs).filter((n): n is number => typeof n === 'number');
    const ttftSamples = clientCalls.map(streamedTtftMs).filter((n): n is number => typeof n === 'number');
    // Time to the first chunk of the ANSWER (ROUT-1330): only records that measured it, none inferred from ttftMs.
    const answerTtftSamples = clientCalls.map(r => r.answerTtftMs).filter((n): n is number => typeof n === 'number');

    // Savings layer (T61) — opt-in: the usage page polls this route every 2s and
    // never shows savings, so only the pages that ask pay for the counterfactual.
    //
    // The baselines are the single-model policies the operator could really have
    // run instead of routing (T102): the target models of the routers that show
    // up in the window, plus the models that actually served a call in it. Every
    // paid model on the instance was the first cut and it read as noise: a range
    // anchored on an embedding model or on a model nobody routes to says nothing
    // about how routing is doing.
    // ponytail: reprices each compared record once per baseline. Fine at a few
    // dozen models; page the window if that ever bites.
    let savings: SavingsSummary | undefined;
    let series: UsageSeries | undefined;
    let cacheSeries: ReturnType<typeof cacheSwitchSeries> | undefined;
    if (req.query.savings === '1' || req.query.series === '1') {
      // Pricing reads the full catalogue, disabled connections included: a record
      // served by a model that has since been switched off still has to be priced.
      // Baselines instead only offer models traffic could go to today.
      const [routers, allModels, activeModels] = await Promise.all([
        readConfig('routers'),
        listEffectiveModelsIncludingDisabled(),
        listEffectiveModels(),
      ]);
      const routerIdsInResult = new Set(filtered.map(r => r.routerId));
      const inPlay = new Set([
        ...routers
          .filter(p => routerIdsInResult.has(p.id))
          .flatMap(p => (p.models ?? []).filter(m => m.enabled !== false).map(m => m.modelId)),
        ...filtered.filter(r => isCompletionCall(r.callType)).map(r => r.modelId),
      ]);
      const baselineIds = activeModels
        // An embedding model cannot answer a completion call, so repricing the
        // routed traffic on one is meaningless: it never becomes a baseline.
        .filter(m => inPlay.has(m.id) && !isEmbeddingModel(m) && !isDecisionModel(m))
        .filter(m => m.cost !== undefined && (m.cost.inputPerMillion > 0 || m.cost.outputPerMillion > 0))
        .map(m => m.id);
      const computed = computeSavings(filtered, allModels, baselineIds);
      if (req.query.savings === '1') savings = computed;
      // The bucket follows the window actually shown, not the name of the period
      // (T203): any picked range arrives as `custom`, so keying off the period
      // gave a day bucket to a one-hour window and drew it as a single point.
      // Two days of traffic or less reads as hours, anything longer as days.
      if (req.query.series === '1') {
        const spanMs = filtered.length > 0
          ? Date.parse(filtered[filtered.length - 1]!.timestamp) - Date.parse(filtered[0]!.timestamp)
          : 0;
        const bucket = seriesBucket(spanMs);
        series = computeSeries(filtered, allModels, computed, bucket);
        // Model-change cache cost per bucket, over every answered call of the window (ROUT-1108).
        cacheSeries = cacheSwitchSeries(filtered, bucket);
      }
    }

    const totalCost = knownCost(answered);
    const unpriced = unpricedCalls(answered);
    const subscription = subscriptionFields(answered);
    const totalCalls = filtered.length;
    const successCalls = filtered.filter(r => r.outcome === 'success').length;
    // Guardrail blocks are a distinct outcome — not a model error (#77).
    const blockedCalls = filtered.filter(r => r.outcome === 'blocked').length;

    // Paginate records (most recent first)
    const sorted = [...filtered].reverse();
    const totalRecords = sorted.length;
    const totalPages = Math.max(1, Math.ceil(totalRecords / pageSize));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * pageSize;
    const paged = sorted.slice(startIdx, startIdx + pageSize);

    return reply.send({
      summary: {
        totalCost, unpricedCalls: unpriced, unknownCostCalls: unknownCostCalls(answered), ...subscription, unknownTokenCalls: unknownTokenCalls(filtered), ...cacheTotals(filtered), totalCalls, successCalls, blockedCalls, errorCalls: totalCalls - successCalls - blockedCalls,
        routingCalls, completionCalls, guardrailCalls, routingCost, completionCost, guardrailCost,
        routingUnknownCostCalls: unknownCostCalls(routingAnswered), completionUnknownCostCalls: unknownCostCalls(completionAnswered), guardrailUnknownCostCalls: unknownCostCalls(guardrailAnswered),
        routingSubscriptionCalls: routingSub.subscriptionCalls, routingSubscriptionOnly: routingSub.subscriptionOnly,
        guardrailSubscriptionCalls: guardrailSub.subscriptionCalls, guardrailSubscriptionOnly: guardrailSub.subscriptionOnly,
        completionSubscriptionCalls: completionSub.subscriptionCalls, completionSubscriptionOnly: completionSub.subscriptionOnly,
        latencyMedianMs: median(latencySamples), latencyP95Ms: p95(latencySamples),
        ttftMedianMs: median(ttftSamples), ttftP95Ms: p95(ttftSamples), ttftSamples: ttftSamples.length,
        answerTtftMedianMs: median(answerTtftSamples), answerTtftP95Ms: p95(answerTtftSamples), answerTtftSamples: answerTtftSamples.length,
        cacheSwitch: cacheSwitchSummary(filtered),
      },
      byModel,
      deletedModelIds,
      deletedExperimentIds,
      byCallType,
      byRequestType,
      byAuxiliary,
      timeline: Object.entries(buckets).sort(([a], [b]) => a.localeCompare(b)).slice(-30).map(([key, calls]) => [key, knownCost(calls)] as [string, number | null]),
      // Strip trace from list response to keep payload small
      records: paged.map(({ trace: _trace, ...r }) => withUncachedInput(r)),
      // Requests still being served: shown above the finished ones, never counted in the totals.
      // Same router/model/caller filters as the records; a pending request has no outcome, type, caller kind or tags yet, so those filters leave it out.
      inFlight: (outcome && outcome !== 'all') || experimentIds || statusFilter.set || (callType && callType !== 'all') || (requestType && requestType !== 'all') || auxiliaryFiltered || tagCount > 0 ? [] : listInFlight().filter(f =>
        inRouterScope(req, f.routerId)
        && (!routerId || f.routerId === routerId)
        && (!routerIdSet || (f.routerId !== undefined && routerIdSet.has(f.routerId)))
        && (!modelIdSet || (f.modelId !== undefined && modelIdSet.has(f.modelId)))
        && (!tokenIdSet || (f.tokenId !== undefined && tokenIdSet.has(f.tokenId)))
        && (!endUserId || f.endUserId === endUserId)
        && (!sessionId || f.sessionId === sessionId)),
      pagination: { page: safePage, pageSize, totalRecords, totalPages },
      ...(savings ? { savings } : {}),
      ...(series ? { series } : {}),
      ...(cacheSeries ? { cacheSwitchSeries: cacheSeries } : {}),
      ...(cacheQuota ? { cacheQuota } : {}),
    });
  });

  // ─── GET /api/usage/quota-consumption (ROUT-1062) ──────────────────────────
  fastify.get('/api/usage/quota-consumption', async (req, reply) => {
    if (!requirePerm(req, 'report:read', reply)) return;
    const query = quotaConsumptionQuerySchema.safeParse(req.query);
    if (!query.success) return reply.status(400).send(validationFailedBody('Invalid query', query.error));
    const { period, from, to, routerId, routerIds, tokenIds, experimentIds } = query.data;
    const routerIdSet = csvSet(routerIds);
    try {
      const [records, instances, connections, routers, experiments] = await Promise.all([
        scopedUsage(req), readConfig('instances'), readConfig('connections'), readConfig('routers'), readConfig('experiments'),
      ]);
      return reply.send(quotaConsumption({
        records, instances, connections,
        routers, experiments,
        visibleRouter: id => inRouterScope(req, id) && (!routerId || id === routerId) && (!routerIdSet || routerIdSet.has(id)),
        window: periodWindow(period, from, to),
        tokenIds: csvSet(tokenIds),
        experimentIds: csvSet(experimentIds),
        now: new Date(),
      }));
    } catch (err) {
      // A read failure is an error, never a window of zeros.
      req.log.error({ err }, 'usage: quota consumption could not be read');
      return reply.status(500).send({ error: 'usage_read_failed', message: 'Quota consumption could not be read' });
    }
  });

  // ─── GET /api/usage/storage (ROUT-1243) ────────────────────────────────────
  // What the history files weigh, the retention in force and how the last sweep went. Settings, not a
  // report: whoever reads the retention reads this. Separate from GET /api/settings because counting
  // records costs and that one is read often.
  fastify.get('/api/usage/storage', async (req, reply) => {
    if (!requirePerm(req, 'settings:read', reply)) return;
    try {
      const [usage, activity, settings] = await Promise.all([usageStats(), activityStats(), readConfig('settings')]);
      return reply.send({
        usage,
        activity,
        retention: {
          usageRetention: settings.usageRetention ?? null,
          traceContentRetentionHours: settings.traceContentRetentionHours ?? DEFAULT_TRACE_CONTENT_RETENTION_HOURS,
        },
        sweep: getSweepStatus(),
      });
    } catch (err) {
      // A read failure is an error, never a file of zeros.
      req.log.error({ err }, 'usage: storage could not be read');
      return reply.status(500).send({ error: 'usage_read_failed', message: 'Usage storage could not be read' });
    }
  });

  // ─── GET /api/usage/aggregate (ROUT-1100) ──────────────────────────────────
  fastify.get('/api/usage/aggregate', async (req, reply) => {
    if (!requirePerm(req, 'report:read', reply)) return;
    const query = usageAggregateQuerySchema.safeParse(req.query);
    if (!query.success) return reply.status(400).send(validationFailedBody('Invalid query', query.error));
    const q = query.data;
    const badAuxiliary = invalidAuxiliary(q.auxiliary);
    if (badAuxiliary) return reply.status(400).send(badAuxiliary);
    const bad = (path: string, message: string) => reply.status(400).send({ error: 'validation_failed', message, fields: [{ path, message }] });
    if ((q.compareFrom === undefined) !== (q.compareTo === undefined)) return bad('compareFrom', 'compareFrom and compareTo go together');
    if (q.compare && q.compareFrom) return bad('compare', 'Use compare=previous or compareFrom/compareTo, not both');
    // The window ends now at the latest: no call comes after it, and the response declares the end it really read.
    const opened = periodWindow(q.period, q.from, q.to);
    const window = { since: opened.since, until: new Date(Math.min(opened.until.getTime(), Date.now())) };
    const filter: UsageFilter = { ...q, window, tags: tagFilters(req.query as Record<string, unknown>) };
    let compareWindow: { since: Date; until: Date } | undefined;
    if (q.compareFrom !== undefined) compareWindow = periodWindow('custom', q.compareFrom, q.compareTo);
    else if (q.compare) {
      // The window just before, as long as the one asked.
      if (window.since.getTime() === 0) return bad('compare', 'compare=previous needs a window with a start: use period daily, weekly, monthly or from');
      const length = window.until.getTime() - window.since.getTime();
      compareWindow = { since: new Date(window.since.getTime() - length), until: new Date(window.since.getTime() - 1) };
    }
    try {
      const [records, routers, experiments] = await Promise.all([scopedUsage(req), readConfig('routers'), readConfig('experiments')]);
      const withExperiments = { ...filter, experiments };
      return reply.send(aggregateUsage({
        records: filterUsage(records, withExperiments), groupBy: q.groupBy, window, routers,
        ...(compareWindow ? { previous: { records: filterUsage(records, { ...withExperiments, window: compareWindow }), window: compareWindow } } : {}),
      }));
    } catch (err) {
      // A read failure is an error, never a window of zeros.
      req.log.error({ err }, 'usage: aggregate could not be read');
      return reply.status(500).send({ error: 'usage_read_failed', message: 'Usage could not be read' });
    }
  });

  // ─── GET /api/usage/:id ────────────────────────────────────────────────────
  fastify.get<{ Params: { id: string }; Querystring: { includeContent?: string } }>('/api/usage/:id', async (req, reply) => {    if (!requirePerm(req, 'report:read', reply)) return;    const records = await scopedUsage(req);
    // Also resolvable by trace id, so a notification carrying only `traceId` can
    // link straight to the request that produced it (T53).
    const record = records.find(r => r.id === req.params.id) ??
      records.find(r => r.traceId === req.params.id);
    if (!record) return reply.status(404).send({ error: 'Record not found' });
    // The mirror holds no captured text (ROUT-1005): it is read from disk only for a viewer who may see it.
    // `includeContent=false` asks for the trace without it (MCP default): nothing is read from disk and no view is audited (ROUT-1097).
    const wantsContent = req.query.includeContent !== 'false';
    const full = wantsContent && req.dashUser?.permissions.includes('trace:read') ? await withStoredTraceContent(record) : record;
    const trace = wantsContent ? traceForViewer(req, full.trace, record.id) : full.trace?.map(({ content: _content, ...e }) => e as typeof e);
    // Computed from the stored record, whatever the viewer may see of the trace: it carries no text (ROUT-1103).
    // Experiment names only for a viewer who may read experiments (ROUT-1304); ids and the pick for any report reader.
    const summary = buildCallSummary(record, records, await listEffectiveModelsIncludingDisabled(), {
      experiments: await readConfig('experiments'), routers: await readConfig('routers'), names: req.dashUser?.permissions.includes('experiments:read') === true,
    });
    return reply.send({ ...withUncachedInput(trace ? { ...full, trace } : full), summary });
  });

  // ─── GET /api/timeline, /api/timeline/:id (ROUT-563) ──────────────────────
  // One time-ordered view of a client request: usage records grouped by traceId
  // (routing, guardrail, judge, every attempt) plus MCP tool calls and non-model
  // proxy routes from the activity log. Read model only: totals.cost follows the
  // /api/usage summary rule for the same filters.
  const TIMELINE_OUTCOMES = ['success', 'error', 'blocked', 'timeout', 'budget_exceeded'];
  fastify.get<{ Querystring: { period?: string; from?: string; to?: string; routerId?: string; routerIds?: string; sessionId?: string; tokenId?: string; tokenIds?: string; experimentIds?: string; endUserId?: string; kind?: string; outcome?: string; status?: string; modelIds?: string; requestType?: string; auxiliary?: string; cacheSwitch?: string; page?: string; pageSize?: string } }>('/api/timeline', async (req, reply) => {
    if (!requirePerm(req, 'report:read', reply)) return;
    const { period = 'monthly', from, to, routerId, routerIds, sessionId, tokenId, tokenIds, experimentIds, endUserId, kind, outcome, modelIds, requestType, auxiliary } = req.query;
    const badAuxiliary = invalidAuxiliary(auxiliary);
    if (badAuxiliary) return reply.status(400).send(badAuxiliary);
    const statusFilter = parseStatusFilter(req.query.status);
    if ('bad' in statusFilter) return reply.status(400).send(statusFilter.bad);
    const auxiliaryFiltered = !!auxiliary && auxiliary !== 'all';
    // Same record-level filters as /api/usage (ROUT-846): ?tag[customer]=acme
    const tagFilters: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.query)) {
      const m = k.match(/^tag\[(.+)\]$/);
      if (m && v) tagFilters[m[1]!] = v;
    }
    if (kind && kind !== 'all' && !(TIMELINE_EVENT_KINDS as readonly string[]).includes(kind)) {
      const message = `Expected one of: ${TIMELINE_EVENT_KINDS.join(', ')}`;
      return reply.status(400).send({ error: 'validation_failed', message: `Invalid kind. ${message}`, fields: [{ path: 'kind', message }] });
    }
    if (outcome && outcome !== 'all' && !TIMELINE_OUTCOMES.includes(outcome)) {
      const message = `Expected one of: ${TIMELINE_OUTCOMES.join(', ')}`;
      return reply.status(400).send({ error: 'validation_failed', message: `Invalid outcome. ${message}`, fields: [{ path: 'outcome', message }] });
    }
    const page = Math.max(1, parseInt(req.query.page ?? '1', 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize ?? '50', 10) || 50));

    const { since, until } = periodWindow(period, from, to);
    const tokenIdSet = csvSet([tokenId, tokenIds].filter(Boolean).join(','));
    const routerIdSet = csvSet([routerId, routerIds].filter(Boolean).join(','));
    const inWindow = (ts: string) => { const t = new Date(ts); return t >= since && t <= until; };
    const matches = (r: { timestamp: string; routerId?: string | undefined; tokenId?: string | undefined }) =>
      inWindow(r.timestamp) &&
      (!routerIdSet || (r.routerId !== undefined && routerIdSet.has(r.routerId))) &&
      (!tokenIdSet || (r.tokenId !== undefined && tokenIdSet.has(r.tokenId)));

    const experimentIdSet = csvSet(experimentIds);
    const experiments = await readConfig('experiments');
    const ofExperiment = experimentFilter(experimentIdSet, experiments);
    const usage = (await scopedUsage(req)).filter(r =>
      matches(r) && (!sessionId || r.sessionId === sessionId) && (!endUserId || r.endUserId === endUserId)
      && (!ofExperiment || ofExperiment(r)));
    // Activity events carry no session, end user or experiment: those filters cannot match them.
    const activity = sessionId || endUserId || experimentIdSet ? [] : (await readActivity()).filter(a => inRouterScope(req, a.routerId) && matches(a));

    // model / request type / accessory kind / tag narrow by record: a request stays whole when one of its records matches.
    const modelIdSet = csvSet(modelIds);
    const cacheSwitchOnly = req.query.cacheSwitch === 'true';
    const narrowed = !!modelIdSet || !!statusFilter.set || (!!requestType && requestType !== 'all') || auxiliaryFiltered || Object.keys(tagFilters).length > 0 || cacheSwitchOnly;
    const matchedRecordIds = new Set(usage.filter(r =>
      (!modelIdSet || modelIdSet.has(r.modelId))
      && (!cacheSwitchOnly || r.cacheSwitch !== undefined)
      && (!statusFilter.set || matchesStatus(r, statusFilter.set))
      && (!requestType || requestType === 'all' || (r.requestType ?? 'chat') === requestType)
      && matchesAuxiliary(r, auxiliary)
      && Object.entries(tagFilters).every(([k, v]) => r.tags?.[k] === v)).map(r => r.id));
    const grouped = groupTimeline(usage, narrowed ? [] : activity, experiments);
    const groups = filterGroups(narrowed ? grouped.filter(g => g.events.some(e => e.recordId && matchedRecordIds.has(e.recordId))) : grouped, { kind, outcome });
    const totalRecords = groups.length;
    const totalPages = Math.max(1, Math.ceil(totalRecords / pageSize));
    const safePage = Math.min(page, totalPages);
    return reply.send({
      groups: groups.slice((safePage - 1) * pageSize, safePage * pageSize),
      totals: timelineTotals(groups),
      pagination: { page: safePage, pageSize, totalRecords, totalPages },
      // Requests still being served (ROUT-846): shown first, never counted in the totals. A pending request has no
      // outcome, kind, request type or tags yet, so those filters leave it out.
      inFlight: safePage > 1 || experimentIdSet || (requestType && requestType !== 'all') || auxiliaryFiltered || Object.keys(tagFilters).length > 0 || (outcome && outcome !== 'all') || (kind && kind !== 'all') || cacheSwitchOnly || statusFilter.set ? [] : listInFlight().filter(f =>
        inRouterScope(req, f.routerId)
        && (!routerIdSet || (f.routerId !== undefined && routerIdSet.has(f.routerId)))
        && (!modelIdSet || (f.modelId !== undefined && modelIdSet.has(f.modelId)))
        && (!tokenIdSet || (f.tokenId !== undefined && tokenIdSet.has(f.tokenId)))
        && (!endUserId || f.endUserId === endUserId)
        && (!sessionId || f.sessionId === sessionId)),
    });
  });

  fastify.get<{ Params: { id: string } }>('/api/timeline/:id', async (req, reply) => {
    if (!requirePerm(req, 'report:read', reply)) return;
    const { id } = req.params;
    const records = (await scopedUsage(req)).filter(r => r.traceId === id || (!r.traceId && r.id === id));
    const activity = records.length > 0 ? [] : (await readActivity()).filter(a => a.id === id && inRouterScope(req, a.routerId));
    const group = groupTimeline(records, activity, records.length > 0 ? await readConfig('experiments') : [])[0];
    if (!group) return reply.status(404).send({ error: 'timeline_entry_not_found', message: 'Timeline entry not found' });
    group.summary = requestSummary(group, records);
    // Metadata only: the trace entries of each record, without prompts or responses.
    const traces = new Map([...records, ...activity].map(r => [r.id, r.trace]));
    for (const e of group.events) {
      const trace = traces.get(e.recordId ?? e.id);
      if (trace) e.trace = trace.map(({ content: _content, ...entry }) => entry);
    }
    return reply.send(group);
  });

  // ─── GET /api/sessions (#94) ──────────────────────────────────────────────
  fastify.get<{ Querystring: { routerId?: string; limit?: string; cursor?: string } }>('/api/sessions', async (req, reply) => {
    if (!requirePerm(req, 'report:read', reply)) return;
    const records = await scopedUsage(req);
    const { routerId, limit: limitStr, cursor } = req.query;
    const limit = Math.min(100, Math.max(1, parseInt(limitStr ?? '20', 10) || 20));

    // Build session map from usage records
    const sessionMap = new Map<string, { sessionId: string; routerId: string; firstSeen: string; lastSeen: string; requests: number; totalTokens: number; answered: StoredUsageRecord[] }>();
    for (const r of records) {
      if (!r.sessionId) continue;
      if (routerId && r.routerId !== routerId) continue;
      const s = sessionMap.get(r.sessionId) ?? { sessionId: r.sessionId, routerId: r.routerId, firstSeen: r.timestamp, lastSeen: r.timestamp, requests: 0, totalTokens: 0, answered: [] };
      s.requests++;
      if (r.outcome === 'success') s.answered.push(r);
      s.totalTokens += r.inputTokens + r.outputTokens;
      if (r.timestamp < s.firstSeen) s.firstSeen = r.timestamp;
      if (r.timestamp > s.lastSeen) s.lastSeen = r.timestamp;
      sessionMap.set(r.sessionId, s);
    }

    // The cost of a session is over its successful calls only (RLY-777): `answered` is read once for the cost,
    // the counts and the subscription fields, and does not leave the route.
    const sessions = [...sessionMap.values()].map(({ answered, ...s }) => ({
      ...s,
      totalCost: knownCost(answered),
      unpricedCalls: unpricedCalls(answered),
      unknownTokenCalls: unknownTokenCalls(answered),
      unknownCostCalls: unknownCostCalls(answered),
      ...subscriptionFields(answered),
    })).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
    const startIdx = cursor ? sessions.findIndex(s => s.sessionId === cursor) + 1 : 0;
    const page = sessions.slice(startIdx, startIdx + limit);
    const nextCursor = page.length === limit ? page.at(-1)?.sessionId : undefined;
    return reply.send({ sessions: page, nextCursor });
  });

  // ─── GET /api/sessions/:id/requests (#94) ────────────────────────────────
  fastify.get<{ Params: { id: string } }>('/api/sessions/:id/requests', async (req, reply) => {
    if (!requirePerm(req, 'report:read', reply)) return;
    const records = await scopedUsage(req);
    const requests = records
      .filter(r => r.sessionId === req.params.id)
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
      .map(({ trace: _trace, ...r }) => r);
    return reply.send({ sessionId: req.params.id, requests });
  });

  // ─── GET /api/system/info ───────────────────────────────────────────────────
  fastify.get('/api/system/info', async (req, reply) => {
    const settings = await readConfig('settings');
    const channel = normalizeUpdateChannel(settings.channel).channel;
    if (!req.dashUser) return reply.send({ version: pkgVersion, channel });
    return reply.send({
      version: pkgVersion,
      nodeVersion: process.version,
      platform: process.platform,
      configDir: CONFIG_PATHS.config,
      dataDir: CONFIG_PATHS.data,
      uptimeSeconds: Math.floor(process.uptime()),
      channel,
      rawChannel: settings.channel ?? 'latest',
      host: settings.host,
      port: effectivePort(settings),
      isDocker: process.env['ROUTERLY_DOCKER'] === '1',
      updateInfo: updateChecker.getLastResult(),
    });
  });

  // ─── GET /api/system/permissions (RTR-04) ────────────────────────────────
  fastify.get('/api/system/permissions', async (req, reply) => {
    if (!requirePerm(req, 'settings:read', reply)) return;
    if (isBypassActive()) {
      fastify.log.warn('[permission-guard] ROUTERLY_SKIP_PERMISSION_CHECK is set — skipping permission check for GET /api/system/permissions.');
    }
    const status = await checkPermissions();
    return reply.send(status);
  });

  // ─── POST /api/system/permissions/fix (RTR-04) ───────────────────────────
  const fixPermissionsBodySchema = z.object({ confirm: z.literal(true) });
  fastify.post('/api/system/permissions/fix', async (req, reply) => {
    if (!requirePerm(req, 'settings:write', reply)) return;
    const parsed = fixPermissionsBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: 'confirmation required' });
    const fixed = await fixPermissions();
    audit(req, 'system:permissions:fix', 'success', { fixed });
    return reply.send({ fixed });
  });

  // ─── GET /api/system/releases ────────────────────────────────────────────
  fastify.get('/api/system/releases', async (req, reply) => {
    if (!req.dashUser) return reply.status(401).send(apiError('unauthorized'));
    return reply.send(await updateChecker.getAvailableReleases());
  });

  // ─── GET /api/system/update-check ───────────────────────────────────────
  fastify.get('/api/system/update-check', async (req, reply) => {
    if (!req.dashUser) return reply.status(401).send(apiError('unauthorized'));
    const result = await updateChecker.check();
    return reply.send(result);
  });

  // ─── POST /api/system/update ───────────────────────────────────────────
  fastify.post('/api/system/update', async (req, reply) => {
    if (!req.dashUser || req.dashUser.roleId !== 'admin') {
      return reply.status(403).send(apiError('admin_only'));
    }
    // An admin's access token carries only its scope: updating needs settings:write in it.
    if (!requirePerm(req, 'settings:write', reply)) return;
    if (process.env['ROUTERLY_DOCKER'] === '1') {
      return reply.status(403).send({ error: 'In-app update is not available in Docker. Pull the latest image instead.' });
    }
    if (process.platform === 'win32') {
      return reply.status(400).send({ error: 'In-app update is not supported on Windows. Run the installer manually.' });
    }
    const settings = await readConfig('settings');
    const channel = settings.channel ?? 'latest';
    const installCmd = `curl -fsSL https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/main/scripts/install.sh | bash -s -- --channel=${channel}`;
    const child = spawn('bash', ['-c', installCmd], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return reply.status(202).send({ message: 'Update started. The service will restart shortly.' });
  });

  function settingsResponse(settings: Settings) {
    const localAddresses = Object.values(networkInterfaces())
      .flat()
      .filter((n): n is NonNullable<typeof n> => n !== undefined && n.family === 'IPv4' && !n.internal)
      .map(n => n.address);
    const integrations = settings.integrations?.map(i => redactIntegration(i as unknown as Record<string, unknown>));
    return { ...redactSettings(settings), ...(integrations && { integrations }), localAddresses, listeningAddresses: listeningAddresses(settings.host, effectivePort(settings)) };
  }

  // ─── GET /api/settings ─────────────────────────────────────────────────────
  fastify.get('/api/settings', async (req, reply) => {
    if (!requirePerm(req, 'settings:read', reply)) return;
    const settings = await readConfig('settings');
    // detectedUrl: the origin this request reached, the value to suggest for publicUrl (ROUT-1282).
    return reply.send({ ...settingsResponse(settings), detectedUrl: detectedGatewayUrl(req).url });
  });

  // ─── GET /api/clients ──────────────────────────────────────────────────────
  // Dashboard-only metadata endpoint for the client-configurator feature: the
  // static CLIENT_REGISTRY (@routerly/shared) plus the per-request base URLs
  // and advertised LAN addresses a client config snippet needs. Session-gated
  // only (no Permission), same shape as the update-check guard above. 404s
  // when the client-configurator module hasn't been bootstrapped.
  fastify.get('/api/clients', async (req, reply) => {
    if (!req.dashUser) return reply.status(401).send(apiError('unauthorized'));
    if (!isClientConfiguratorEnabled()) return reply.status(404).send({ error: 'Not found' });
    // publicUrl when set, else the request origin (x-forwarded-* honoured when well formed): resolveGatewayUrl.
    const { url: base, source: baseUrlSource, loopback: baseUrlLoopback } = await requestGatewayUrl(req);
    // The answer depends on the request's Host: a shared cache must not hand it to another origin.
    reply.header('Cache-Control', 'no-store');
    // One base URL per client: the gateway root. Every snippet builder in
    // @routerly/shared derives the OpenAI `/v1` suffix itself, so the route
    // does not need to pre-compute a per-wire-format variant.
    const clients = CLIENT_REGISTRY.map(meta => ({ ...meta, baseUrl: base }));
    const advertisedAddresses = Object.values(networkInterfaces())
      .flat()
      .filter((n): n is NonNullable<typeof n> => n !== undefined && n.family === 'IPv4' && !n.internal)
      .map(n => n.address);
    return reply.send({ enabled: true, clients, advertisedAddresses, baseUrlSource, baseUrlLoopback });
  });

  // ─── PUT /api/settings ─────────────────────────────────────────────────────
  fastify.put<{
    Body: Partial<Settings>;
  }>('/api/settings', async (req, reply) => {
    if (!requirePerm(req, 'settings:write', reply)) return;
    // null removes the setting (ROUT-1205: undo of a first-time value); validators below see it as omitted.
    const clearKeys = CLEARABLE_SETTINGS.filter(k => (req.body as Record<string, unknown>)[k] === null);
    for (const k of clearKeys) delete (req.body as Record<string, unknown>)[k];
    if (clearKeys.includes('traceContentRetentionHours') && !requirePerm(req, 'trace:capture', reply)) return;
    // Validate notifications config when present (U5: channels/events/targets).
    const notifPatch = (req.body as Partial<Settings>).notifications;
    if (notifPatch !== undefined) {
      const parsed = notificationsConfigSchema.safeParse(notifPatch);
      if (!parsed.success) {
        return reply.status(400).send(validationFailedBody(parsed.error.issues[0]!.message, parsed.error, 'notifications'));
      }
    }
    const providerReposPatch = (req.body as Partial<Settings>).providerRepos;
    if (providerReposPatch !== undefined) {
      const repoSchema = z.array(z.object({
        // Same rule as the dashboard and `routerly catalog repos add`: only http(s) sources.
        url: z.string().url().refine(u => /^https?:\/\//i.test(u), { message: 'Repository URL must start with http:// or https://' }),
        channel: z.string().optional(),
        enabled: z.boolean(),
      }));
      const parsed = repoSchema.safeParse(providerReposPatch);
      if (!parsed.success) {
        return reply.status(400).send(validationFailedBody(parsed.error.issues[0]!.message, parsed.error, 'providerRepos'));
      }
    }
    // RTR-06: usageRetention — both sub-fields optional/independent; `{}` is
    // valid and means "clear both" (handled by the generic copy loop below,
    // not rejected here), each present sub-field must be a positive number.
    const usageRetentionPatch = (req.body as Partial<Settings>).usageRetention;
    if (usageRetentionPatch !== undefined) {
      const usageRetentionSchema = z.object({
        maxAgeDays: z.number().int({ message: 'usageRetention.maxAgeDays must be a positive integer' }).positive({ message: 'usageRetention.maxAgeDays must be a positive integer' }).optional(),
        maxSizeMb: z.number().int({ message: 'usageRetention.maxSizeMb must be a positive integer' }).positive({ message: 'usageRetention.maxSizeMb must be a positive integer' }).optional(),
      }).strict();
      const parsed = usageRetentionSchema.safeParse(usageRetentionPatch);
      if (!parsed.success) {
        return reply.status(400).send(validationFailedBody(parsed.error.issues[0]!.message, parsed.error, 'usageRetention'));
      }
    }
    // ROUT-439: how long captured text is kept. Changing it needs the capture permission.
    const traceRetentionPatch = (req.body as Partial<Settings>).traceContentRetentionHours;
    if (traceRetentionPatch !== undefined) {
      if (!Number.isInteger(traceRetentionPatch) || traceRetentionPatch < 0 || traceRetentionPatch > 8760) {
        const message = 'traceContentRetentionHours must be an integer between 0 and 8760 (0 = captured text is never stored)';
        return reply.status(400).send({ error: 'validation_failed', message, fields: [{ path: 'traceContentRetentionHours', message }] });
      }
      if (!requirePerm(req, 'trace:capture', reply)) return;
    }
    // ROUT-1243: a stricter retention deletes records; the caller confirms it (checked below, once the result is known).
    const confirmDataLoss = (req.body as { confirmDataLoss?: unknown }).confirmDataLoss;
    if (confirmDataLoss !== undefined && typeof confirmDataLoss !== 'boolean') {
      return reply.status(400).send({ error: 'validation_failed', message: 'Invalid confirmDataLoss', fields: [{ path: 'confirmDataLoss', message: 'expected a boolean' }] });
    }
    // ROUT-355: publicUrl is '' (clear) or an http(s) URL with a host; trailing slashes are stripped.
    const publicUrlPatch = (req.body as Partial<Settings>).publicUrl;
    if (publicUrlPatch !== undefined) {
      let normalized: string | undefined;
      if (typeof publicUrlPatch === 'string') {
        const raw = publicUrlPatch.trim();
        if (raw === '') normalized = '';
        else {
          try {
            const u = new URL(raw);
            if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname) normalized = raw.replace(/\/+$/, '');
          } catch { /* invalid URL: rejected below */ }
        }
      }
      if (normalized === undefined) {
        const message = 'publicUrl must be an http:// or https:// URL (or empty to clear)';
        return reply.status(400).send({ error: 'validation_failed', message, fields: [{ path: 'publicUrl', message }] });
      }
      (req.body as Partial<Settings>).publicUrl = normalized;
    }
    let clearDefaultLanguage = false;
    const defaultLanguagePatch = (req.body as Partial<Settings>).defaultLanguage;
    // null or '' clears the instance default (users fall back to the browser language, then English).
    if (defaultLanguagePatch === null || (defaultLanguagePatch as unknown) === '') {
      clearDefaultLanguage = true;
    } else if (defaultLanguagePatch !== undefined && !(SUPPORTED_LANGUAGE_CODES as readonly string[]).includes(defaultLanguagePatch)) {
      return reply.status(400).send({ error: 'validation_failed', message: `defaultLanguage must be one of the supported languages: ${SUPPORTED_LANGUAGE_CODES.join(', ')}`, fields: [{ path: 'defaultLanguage', message: `Unsupported language "${defaultLanguagePatch}"` }] });
    }
    // Validate/normalise channel before persisting — what gets written and what
    // updateChecker.updateChannel() receives below.
    const channelPatch = (req.body as Partial<Settings>).channel;
    let channelNormalized: ReturnType<typeof normalizeUpdateChannel> | undefined;
    if (channelPatch !== undefined) {
      if (!isValidUpdateChannel(channelPatch)) {
        return reply.status(400).send({ error: UPDATE_CHANNEL_ERROR });
      }
      channelNormalized = normalizeUpdateChannel(channelPatch);
    }
    // ROUT-213: network + /metrics settings. port/host only take effect after a restart.
    const netPatch = req.body as Partial<Omit<Settings, 'prometheusAuthToken'>> & { prometheusAuthToken?: string | null };
    const netSchema = z.object({
      logLevel: z.enum(LOG_LEVELS, { message: `logLevel must be one of: ${LOG_LEVELS.join(', ')}` }).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      host: z.string().trim().min(1).optional(),
      metricsEnabled: z.boolean().optional(),
      dashboardEnabled: z.boolean().optional(),
      requireMfa: z.boolean().optional(),
      prometheusAuthToken: z.string().nullable().optional(),
    });
    const netParsed = netSchema.safeParse(netPatch);
    if (!netParsed.success) {
      return reply.status(400).send(validationFailedBody(netParsed.error.issues[0]!.message, netParsed.error));
    }
    // GET masks the /metrics token: a client echoing the marker back means "unchanged".
    if (netPatch.prometheusAuthToken === REDACT_MARKER) delete netPatch.prometheusAuthToken;
    // Read, check and write under the file lock, so a concurrent save is never overwritten.
    // The mutator only builds new objects and refuses with ConfigUpdateAbort; effects run after the write.
    let current!: Settings;
    let updated!: Settings;
    let pingInstallId: string | undefined;
    await updateConfig('settings', (stored) => {
      current = stored;
      const conflict = revertConflictBody(current, SETTINGS_CHANGE_FIELDS);
      if (conflict) throw new ConfigUpdateAbort(409, conflict);
      const allowed: (keyof Settings)[] = [
        'port',
        'host',
        'metricsEnabled',
        'logLevel',
        'dashboardEnabled',
        'notifications',
        'publicUrl',
        'channel',
        'requireMfa',
        'providerRepos',
        'usageRetention',
        'traceContentRetentionHours',
        'defaultLanguage',
      ];
      updated = { ...current };
      for (const key of allowed) {
        if ((req.body as Partial<Settings>)[key] !== undefined) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
          (updated as any)[key] = (req.body as Partial<Settings>)[key];
        }
      }
      if (clearDefaultLanguage) delete updated.defaultLanguage;
      for (const k of clearKeys) delete (updated as unknown as Record<string, unknown>)[k];
      // An empty usageRetention (both limits cleared) removes the key.
      if (updated.usageRetention && Object.keys(updated.usageRetention).length === 0) delete updated.usageRetention;
      // ROUT-1243: nothing is written (or audited) for a retention that deletes records without confirmation.
      const narrowed = narrowedRetentionFields(current, updated);
      if (narrowed.length > 0 && confirmDataLoss !== true) {
        throw new ConfigUpdateAbort(422, { error: 'data_loss_unconfirmed', message: DATA_LOSS_MSG, fields: narrowed.map(path => ({ path, message: DATA_LOSS_MSG })) });
      }
      // GET /api/settings masks channel secrets: a client echoing the marker back means "unchanged".
      if (notifPatch?.channels && updated.notifications) {
        updated.notifications = {
          ...updated.notifications,
          channels: restoreChannelSecrets(
            notifPatch.channels as unknown as Array<Record<string, unknown>>,
            (current.notifications?.channels ?? []) as unknown as Array<Record<string, unknown>>,
          ) as unknown as typeof notifPatch.channels,
        };
      }
      if (channelNormalized) {
        updated.channel = channelNormalized.channel;
      }
      // Empty string / null removes the /metrics token.
      if (netPatch.prometheusAuthToken !== undefined) {
        updated.prometheusAuthToken = netPatch.prometheusAuthToken || undefined;
      }
      // The Prometheus integration in force overrides the flat fields in /metrics: keep it in sync (only the first one counts).
      if (netPatch.metricsEnabled !== undefined || netPatch.prometheusAuthToken !== undefined) {
        const inForce = firstPrometheus(updated.integrations ?? []);
        updated.integrations = (updated.integrations ?? []).map((i) => {
          if (i !== inForce) return i;
          const next = { ...i } as PrometheusIntegration;
          if (netPatch.metricsEnabled !== undefined) next.enabled = netPatch.metricsEnabled;
          if (netPatch.prometheusAuthToken !== undefined) {
            if (netPatch.prometheusAuthToken) next.authToken = netPatch.prometheusAuthToken;
            else delete next.authToken;
          }
          return next;
        });
      }
      // Telemetry is handled separately: server controls installId generation
      const telemetryPatch = (req.body as Partial<Settings>).telemetry;
      if (telemetryPatch !== undefined) {
        const wasEnabled = current.telemetry?.enabled === true;
        if (telemetryPatch.enabled) {
          const installId = current.telemetry?.installId || randomUUID();
          updated.telemetry = {
            enabled: true,
            installId,
            lastPingedVersion: pkgVersion, // ponytail: marks current version as pinged, prevents double-install on next startup
          };
          if (!wasEnabled) pingInstallId = installId;
        } else {
          updated.telemetry = { enabled: false, installId: current.telemetry?.installId ?? '' };
        }
      }
      if (opensMetrics(current, updated)) abortTokenCaller(req, METRICS_FROM_SESSION);
      return updated;
    });
    if (pingInstallId) void pingTelemetry(pingInstallId, 'install');
    if (traceRetentionPatch !== undefined) audit(req, 'trace:retention-update', 'success', { hours: traceRetentionPatch });
    if ((req.body as Partial<Settings>).logLevel !== undefined) {
      fastify.log.level = updated.logLevel; // pino applies it live, no restart
      setTraceLogLevel(updated.logLevel);
    }
    if (channelNormalized) {
      updateChecker.updateChannel(channelNormalized.channel);
    }
    if ((req.body as Partial<Settings>).providerRepos !== undefined) {
      catalogFetcher.setRepos((updated as Settings).providerRepos ?? []);
    }
    const changeId = await recordChange(req, 'settings:update', {}, diffConfig(current, updated, SETTINGS_CHANGE_FIELDS));
    return reply.send({ ...settingsResponse(updated), detectedUrl: detectedGatewayUrl(req).url, ...(changeId ? { changeId } : {}) });
  });

  // ─── POST /api/notifications/test ─────────────────────────────────────────
  fastify.post<{ Body: { channelId: string; to: string } }>('/api/notifications/test', async (req, reply) => {
    if (!requirePerm(req, 'notification:write', reply)) return;
    const { channelId, to } = req.body;
    if (!channelId) return reply.status(400).send({ error: 'channelId is required' });

    const settings = await readConfig('settings');
    const channels  = ((settings.notifications?.channels ?? []) as unknown) as Array<{ id: string; provider: string; [k: string]: unknown }>;
    const channel   = channels.find(ch => ch.id === channelId);
    if (!channel) return reply.status(400).send({ error: `Channel "${channelId}" not found` });

    try {
      const recipient = resolveTestRecipient(channel.provider, to, req.dashUser!.email);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await sendTestNotification(channel as any, recipient, req.dashUser!.id);
      return reply.send(result);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return reply.send({ ok: false, message: msg });
    }
  });

  // ─── GET /api/notifications/inbox ─────────────────────────────────────────
  // Per-user in-app notification inbox (#91). Available to any authenticated user.
  fastify.get<{ Querystring: { limit?: string; unreadOnly?: string; page?: string; pageSize?: string; severity?: string; event?: string; category?: string; from?: string; to?: string } }>('/api/notifications/inbox', async (req, reply) => {
    const userId = req.dashUser!.id;
    const unreadOnly = req.query.unreadOnly === 'true';
    const [all, settings, scope] = await Promise.all([
      readConfig('notifications'),
      readConfig('settings'),
      loadInboxScope(userId),
    ]);
    // In-app inbox is opt-in: active only when a `dashboard`-provider channel exists.
    const channels = settings.notifications?.channels ?? [];
    const enabled = channels.some(c => c.provider === 'dashboard');
    // Audience, router scope and permissions (U5 + T52), then the per-user soft
    // delete: items the user dismissed are hidden from their inbox.
    const mine = all.filter(n =>
      isVisibleToUser(n, userId, req.dashUser!.permissions, scope) &&
      !(n.deletedBy ?? []).includes(userId));
    // Newest first
    const sorted = [...mine].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    // unreadCount reflects the user's whole inbox, independent of the active filters.
    const unreadCount = sorted.filter(n => !n.readBy.includes(userId)).length;
    // eventCount > 1 marks a correlated incident (T50); the sequence itself is
    // only sent by the detail route.
    const toDto = (n: typeof sorted[number]) => ({
      id: n.id, event: n.event, severity: n.severity, timestamp: n.timestamp,
      details: n.details, read: n.readBy.includes(userId),
      ...(n.traceId ? { traceId: n.traceId } : {}),
      eventCount: n.events?.length ?? 1,
    });

    // Apply filters (used by both the legacy limit slice and paginated views).
    const severity = req.query.severity;
    const eventQ = req.query.event?.trim().toLowerCase();
    let filtered = sorted;
    if (unreadOnly) filtered = filtered.filter(n => !n.readBy.includes(userId));
    if (severity && severity !== 'all') filtered = filtered.filter(n => n.severity === severity);
    if (eventQ) filtered = filtered.filter(n => n.event.toLowerCase().includes(eventQ));
    // Category groups events by area (routing, provider, budget, config, security, system).
    const category = req.query.category;
    if (category && category !== 'all') filtered = filtered.filter(n => notificationCategory(n.event) === category);
    // Timestamp range filter. A date-only `from`/`to` (YYYY-MM-DD) spans the full day.
    const from = req.query.from?.trim();
    const to = req.query.to?.trim();
    if (from) {
      const since = new Date(from);
      if (from.length <= 10) since.setHours(0, 0, 0, 0);
      if (!Number.isNaN(since.getTime())) filtered = filtered.filter(n => new Date(n.timestamp) >= since);
    }
    if (to) {
      const until = new Date(to);
      if (to.length <= 10) until.setHours(23, 59, 59, 999);
      if (!Number.isNaN(until.getTime())) filtered = filtered.filter(n => new Date(n.timestamp) <= until);
    }

    // Back-compat: `limit` without `page` keeps the flat-list shape (NotificationBell).
    if (req.query.limit !== undefined && req.query.page === undefined) {
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
      return reply.send({ items: filtered.slice(0, limit).map(toDto), unreadCount, enabled });
    }

    // Server-side pagination (portal convention).
    const totalRecords = filtered.length;
    const pageSize = Math.min(Math.max(Number(req.query.pageSize ?? '20') || 20, 1), 100);
    const totalPages = Math.max(1, Math.ceil(totalRecords / pageSize));
    const page = Math.min(Math.max(Number(req.query.page ?? '1') || 1, 1), totalPages);
    const start = (page - 1) * pageSize;
    const items = filtered.slice(start, start + pageSize).map(toDto);
    return reply.send({ items, pagination: { page, pageSize, totalRecords, totalPages }, unreadCount, enabled });
  });

  // ─── GET /api/notifications/inbox/:id ──────────────────────────────────────
  // Single in-app notification (detail view). Same three gates as the list: a
  // user can only read items addressed to them, about a router they reach and
  // a subject they may read.
  fastify.get<{ Params: { id: string } }>('/api/notifications/inbox/:id', async (req, reply) => {
    const userId = req.dashUser!.id;
    const [all, scope] = await Promise.all([readConfig('notifications'), loadInboxScope(userId)]);
    const n = all.find(x => x.id === req.params.id &&
      isVisibleToUser(x, userId, req.dashUser!.permissions, scope) &&
      !(x.deletedBy ?? []).includes(userId));
    if (!n) return reply.status(404).send({ error: 'Notification not found' });
    return reply.send({
      id: n.id, event: n.event, severity: n.severity, timestamp: n.timestamp,
      details: n.details, read: n.readBy.includes(userId),
      ...(n.traceId ? { traceId: n.traceId } : {}),
      eventCount: n.events?.length ?? 1,
      ...(n.events ? { events: n.events } : {}),
    });
  });

  // ─── POST /api/notifications/inbox/read ────────────────────────────────────
  const inboxReadSchema = z.object({
    ids: z.array(z.string()).max(500).optional(),
    all: z.boolean().optional(),
  }).refine(b => b.all === true || (b.ids?.length ?? 0) > 0, { message: 'Provide ids[] or all:true' });

  fastify.post<{ Body: { ids?: string[]; all?: boolean } }>('/api/notifications/inbox/read', async (req, reply) => {
    const parsed = inboxReadSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]!.message });
    const userId = req.dashUser!.id;
    const { ids, all } = parsed.data;
    const updated = await markInbox(userId, req.dashUser!.permissions, all ? undefined : ids, (n) =>
      n.readBy.includes(userId) ? undefined : { ...n, readBy: [...n.readBy, userId] });
    audit(req, 'notification:read', 'success', all ? { all: true, updated } : { ids: ids!, updated }); // ponytail: when !all, Zod ensures ids is defined
    return reply.send({ updated });
  });

  // ─── POST /api/notifications/inbox/unread ──────────────────────────────────
  // Inverse of /read: clears the current user's read mark. Self-service.
  const inboxUnreadSchema = z.object({
    ids: z.array(z.string()).max(500).optional(),
    all: z.boolean().optional(),
  }).refine(b => b.all === true || (b.ids?.length ?? 0) > 0, { message: 'Provide ids[] or all:true' });

  fastify.post<{ Body: { ids?: string[]; all?: boolean } }>('/api/notifications/inbox/unread', async (req, reply) => {
    const parsed = inboxUnreadSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]!.message });
    const userId = req.dashUser!.id;
    const { ids, all } = parsed.data;
    const updated = await markInbox(userId, req.dashUser!.permissions, all ? undefined : ids, (n) =>
      n.readBy.includes(userId) ? { ...n, readBy: n.readBy.filter(u => u !== userId) } : undefined);
    audit(req, 'notification:unread', 'success', all ? { all: true, updated } : { ids: ids!, updated });
    return reply.send({ updated });
  });

  // ─── POST /api/notifications/inbox/delete ──────────────────────────────────
  // Per-user dismiss: marks items as deleted for the calling user only (never
  // global). Self-service — no permission gate, mirrors the read endpoint.
  const inboxDeleteSchema = z.object({
    ids: z.array(z.string()).max(500).optional(),
    all: z.boolean().optional(),
  }).refine(b => b.all === true || (b.ids?.length ?? 0) > 0, { message: 'Provide ids[] or all:true' });

  fastify.post<{ Body: { ids?: string[]; all?: boolean } }>('/api/notifications/inbox/delete', async (req, reply) => {
    const parsed = inboxDeleteSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]!.message });
    const userId = req.dashUser!.id;
    const { ids, all } = parsed.data;
    const deleted = await markInbox(userId, req.dashUser!.permissions, all ? undefined : ids, (n) =>
      ({ ...n, deletedBy: [...(n.deletedBy ?? []), userId] }));
    audit(req, 'notification:delete', 'success', all ? { all: true, deleted } : { ids: ids!, deleted });
    return reply.send({ deleted });
  });

  // ─── POST /api/test/openai-oauth ─────────────────────────────────────────────
  fastify.post<{ Body: { authFilePath?: string; connectionId?: string } }>('/api/test/openai-oauth', async (req, reply) => {
    if (!requirePerm(req, 'model:read', reply)) return;
    // Testing a stored connection refreshes (and may rotate) its credentials: a connection-management action.
    if (req.body?.connectionId && !requirePerm(req, 'connections:manage', reply)) return;
    const { resolveOpenAICodexAuth, resolveCodexToken } = await import('../reverse-proxy/lanes/openaiOAuthForward.js');
    try {
      let auth: { accessToken: string; accountId: string };
      if (req.body?.connectionId) {
        const c = (await readConfig('connections')).find((x) => x.id === req.body.connectionId);
        if (!c || c.providerId !== 'openai-oauth') return reply.status(404).send({ error: 'Not found' });
        const cr = c.credentials as Record<string, unknown>;
        auth = await resolveOpenAICodexAuth({ connectionId: c.id, authFilePath: cr['authFilePath'], oauthEnc: cr['oauthEnc'], refreshEnc: cr['refreshEnc'] } as never, req.log);
      } else {
        auth = await resolveCodexToken(req.body?.authFilePath || '~/.codex/auth.json', req.log);
      }
      const { accessToken, accountId } = auth;
      const payloadB64 = accessToken.split('.')[1] ?? '';
      const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8')) as Record<string, unknown>;
      const exp = typeof payload['exp'] === 'number' ? payload['exp'] : 0;
      const expiresAt = exp > 0 ? new Date(exp * 1000).toISOString() : null;
      return reply.send({ ok: true, accountId, expiresAt });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.send({ ok: false, error: msg });
    }
  });

  // ─── GET /api/health/providers ───────────────────────────────────────────────
  // Real-time per-model operational status computed from recent usage records.
  fastify.get('/api/health/providers', async (req, reply) => {
    if (!requirePerm(req, 'report:read', reply)) return;
    // health/observability: must still account for disabled models
    const [models, records] = await Promise.all([listEffectiveModelsIncludingDisabled(), scopedUsage(req)]);

    // Shared with the MCP tool get_model_health (ROUT-1128): one computation, one set of numbers.
    const providers = computeModelHealth(models, records);

    return reply.send({ providers });
  });

  // ─── GET /api/leaderboard (#80) ──────────────────────────────────────────────
  // Ranks models by real-world cost-performance using local usage records only.
  fastify.get<{ Querystring: { period?: string; routerId?: string; from?: string; to?: string } }>('/api/leaderboard', async (req, reply) => {
    if (!requirePerm(req, 'report:read', reply)) return;
    // health/observability: must still account for disabled models
    const [models, records] = await Promise.all([listEffectiveModelsIncludingDisabled(), scopedUsage(req)]);
    const { period = 'monthly', routerId, from, to } = req.query;

    const now = new Date();
    const { since, until } = periodWindow(period, from, to);

    let filtered = records.filter(r => {
      const ts = new Date(r.timestamp);
      return ts >= since && ts <= until;
    });
    if (routerId) filtered = filtered.filter(r => r.routerId === routerId);

    const providerByModel = new Map(models.map(m => [m.id, m.provider]));

    const trendKeys: string[] = [];
    for (let i = 6; i >= 0; i--) {
      trendKeys.push(new Date(now.getTime() - i * 86400000).toISOString().slice(0, 10));
    }

    type Acc = {
      totalRequests: number; success: number;
      totalTokens: number; latencies: number[]; totalLatencyMs: number;
      speeds: number[]; answered: StoredUsageRecord[];
    };
    const byModel = new Map<string, Acc>();
    for (const r of filtered) {
      if (r.outcome === 'blocked') continue;
      const a = byModel.get(r.modelId) ?? {
        totalRequests: 0, success: 0, totalTokens: 0,
        latencies: [], totalLatencyMs: 0, speeds: [], answered: [],
      };
      a.totalRequests++;
      if (r.outcome === 'success') {
        a.success++;
        a.answered.push(r);
        a.totalTokens += r.inputTokens + r.outputTokens;
        if (typeof r.latencyMs === 'number') { a.latencies.push(r.latencyMs); a.totalLatencyMs += r.latencyMs; }
        // Recomputed from the raw fields: the speed stored by records before 0.6.2 is never read (ROUT-1297).
        const speed = outputTokensPerSec(r);
        if ('value' in speed) a.speeds.push(speed.value);
      }
      byModel.set(r.modelId, a);
    }

    const leaderboard = [...byModel.entries()].map(([modelId, a]) => {
      const successRate = a.success / a.totalRequests; // ponytail: totalRequests >= 1 for every byModel entry (incremented before insert)
      const errorRate = 1 - successRate;
      const avgLatencyMs = a.latencies.length > 0 ? a.totalLatencyMs / a.latencies.length : 0;
      const p95LatencyMs = p95(a.latencies);
      // Cost per 1k tokens only over the successful calls whose cost and tokens are both measured (RLY-777): a call
      // with no price, no token count or a failure is left out of the ratio, never counted as free.
      const measured = a.answered.filter(r => !r.tokensUnknown && (r.cost != null || r.billing === 'subscription'));
      const measuredTokens = measured.reduce((t, r) => t + r.inputTokens + r.outputTokens, 0);
      const avgCostPer1kTokens = measuredTokens > 0 ? (knownCost(measured)! / measuredTokens) * 1000 : null;
      const tokensPerSec = a.speeds.length > 0 ? Math.round((a.speeds.reduce((t, v) => t + v, 0) / a.speeds.length) * 10) / 10 : null;
      return {
        modelId,
        provider: providerByModel.get(modelId) ?? 'unknown',
        totalRequests: a.totalRequests,
        successRate,
        avgLatencyMs,
        p95LatencyMs,
        avgCostPer1kTokens,
        // Null when no successful call has a known cost; failed calls are never part of it (RLY-777).
        totalCost: knownCost(a.answered),
        unpricedCalls: unpricedCalls(a.answered),
        unknownTokenCalls: unknownTokenCalls(a.answered),
        unknownCostCalls: unknownCostCalls(a.answered),
        // Successful calls included in a subscription (ROUT-1338): they count as a known 0 in totalCost.
        ...subscriptionFields(a.answered),
        totalTokens: a.totalTokens,
        tokensPerSec,
        errorRate,
        trend: trendKeys.map(date => ({
          date,
          cost: knownCost(a.answered.filter(r => r.timestamp.slice(0, 10) === date)),
        })),
      };
    });

    // A model without a cost per 1k tokens is ranked last (RLY-777); the comparison never yields NaN.
    const ratio = (m: typeof leaderboard[number]) =>
      m.successRate > 0 && m.avgCostPer1kTokens !== null ? m.avgCostPer1kTokens / m.successRate : Number.POSITIVE_INFINITY;
    leaderboard.sort((a, b) => {
      const x = ratio(a);
      const y = ratio(b);
      return x === y ? 0 : x < y ? -1 : 1;
    });

    return reply.send(leaderboard);
  });

  // ─── GET /api/notifications/channels ─────────────────────────────────────────
  fastify.get('/api/notifications/channels', async (req, reply) => {
    if (!requirePerm(req, 'notification:write', reply)) return;
    const settings = await readConfig('settings');
    const channels = (settings.notifications?.channels ?? []) as unknown as Record<string, unknown>[];
    return reply.send(channels.map(redactChannel));
  });

  // ─── GET /api/notifications/channels/:id ─────────────────────────────────────
  fastify.get<{ Params: { id: string } }>('/api/notifications/channels/:id', async (req, reply) => {
    if (!requirePerm(req, 'notification:write', reply)) return;
    const settings = await readConfig('settings');
    const channels = (settings.notifications?.channels ?? []) as unknown as Record<string, unknown>[];
    const channel  = channels.find(ch => ch['id'] === req.params.id);
    if (!channel) return reply.status(404).send({ error: `Channel "${req.params.id}" not found` });
    return reply.send(redactChannel(channel));
  });

  // ─── PATCH /api/notifications/channels/:id ───────────────────────────────────
  fastify.patch<{ Params: { id: string }; Body: Record<string, unknown> }>('/api/notifications/channels/:id', async (req, reply) => {
    if (!requirePerm(req, 'notification:write', reply)) return;
    let merged!: Record<string, unknown>;
    await updateConfig('settings', (settings) => {
      const channels = ((settings.notifications?.channels ?? []) as unknown) as Record<string, unknown>[];
      const idx = channels.findIndex(ch => ch['id'] === req.params.id);
      if (idx === -1) throw new ConfigUpdateAbort(404, { error: `Channel "${req.params.id}" not found` });
      const stored = channels[idx]!;
      const body = req.body; // ponytail: Fastify always provides body as Record<string,unknown> for JSON content-type
      // Reject provider change
      if ('provider' in body && body['provider'] !== stored['provider']) {
        throw new ConfigUpdateAbort(400, { error: 'Provider cannot be changed' });
      }
      const provider = stored['provider'] as ChannelProvider | undefined;
      const secrets = provider ? (CHANNEL_SECRET_FIELDS[provider] ?? []) : [];
      // Build merged channel: start with stored, apply non-secret fields from body,
      // then for each secret field update only when body provides a non-empty string.
      merged = { ...stored };
      for (const [key, val] of Object.entries(body)) {
        if (key === 'id' || key === 'provider') continue; // immutable
        if (secrets.includes(key)) {
          // Secret: update only when non-empty string provided; null removes an optional secret
          if (val === null) {
            if (!(OPTIONAL_CHANNEL_SECRET_FIELDS[provider!] ?? []).includes(key)) {
              throw new ConfigUpdateAbort(400, { error: `Secret "${key}" is required and cannot be removed` });
            }
            delete merged[key];
          } else if (typeof val === 'string' && val.length > 0) {
            merged[key] = val;
          }
          // else keep stored value (empty string or absent = no change)
        } else if (val === null) {
          delete merged[key]; // null clears an optional field; storing it breaks the GET→PUT round-trip of /api/settings
        } else {
          merged[key] = val;
        }
      }
      const urlError = channelUrlError(merged);
      if (urlError) throw new ConfigUpdateAbort(400, { error: urlError });
      const updatedChannels = [...channels];
      updatedChannels[idx] = merged;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { ...settings, notifications: { ...settings.notifications, channels: updatedChannels } } as any; // ponytail: notifications always defined when channel was found
    });
    return reply.send(redactChannel(merged));
  });

  // ─── POST /api/notifications/channels ────────────────────────────────────────
  fastify.post<{ Body: Record<string, unknown> }>('/api/notifications/channels', async (req, reply) => {
    if (!requirePerm(req, 'notification:write', reply)) return;
    const parsed = notificationChannelSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.issues[0]!.message });
    }
    const urlError = channelUrlError(parsed.data);
    if (urlError) return reply.status(400).send({ error: urlError });
    const channel = { ...parsed.data, id: parsed.data.id ?? randomUUID() };
    await updateConfig('settings', (settings) => {
      const existing = settings.notifications ?? {};
      return { ...settings, notifications: { ...existing, channels: [...(existing.channels ?? []), channel] } } as Settings;
    });
    return reply.status(201).send(redactChannel(channel as unknown as Record<string, unknown>));
  });

  // ─── DELETE /api/notifications/channels/:id ──────────────────────────────────
  fastify.delete<{ Params: { id: string } }>('/api/notifications/channels/:id', async (req, reply) => {
    if (!requirePerm(req, 'notification:write', reply)) return;
    await updateConfig('settings', (settings) => {
      const channels = settings.notifications?.channels ?? [];
      const filtered = channels.filter(ch => (ch as unknown as { id: string }).id !== req.params.id);
      if (filtered.length === channels.length) {
        throw new ConfigUpdateAbort(404, { error: `Channel "${req.params.id}" not found` });
      }
      return {
        ...settings,
        notifications: { ...settings.notifications, channels: filtered }, // ponytail: settings.notifications is always defined when filtered.length < channels.length
      };
    });
    return reply.status(204).send();
  });

  // ─── POST /api/notifications/channels/:id/test ───────────────────────────────
  fastify.post<{ Params: { id: string }; Body: { to?: string } }>('/api/notifications/channels/:id/test', async (req, reply) => {
    if (!requirePerm(req, 'notification:write', reply)) return;
    const settings = await readConfig('settings');
    const channels = ((settings.notifications?.channels ?? []) as unknown) as Array<{ id: string; provider: string; [k: string]: unknown }>;
    const channel  = channels.find(ch => ch.id === req.params.id);
    if (!channel) return reply.status(404).send({ error: `Channel "${req.params.id}" not found` });
    try {
      const recipient = resolveTestRecipient(channel.provider, req.body?.to, req.dashUser!.email);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await sendTestNotification(channel as any, recipient, req.dashUser!.id);
      return reply.send(result);
    } catch (e) {
      return reply.send({ ok: false, message: e instanceof Error ? e.message : String(e) });
    }
  });

  // ─── Integration CRUD ─────────────────────────────────────────────────────────

  /** Secret fields per integration type — redacted to '' on read, skipped if '' on update. */
  const INTEGRATION_SECRET_FIELDS: Record<string, string[]> = {
    prometheus: ['authToken'],
    otel:       [],
    datadog:    ['apiKey'],
    grafana:    ['apiKey'],
    influxdb:   ['token'],
    webhook:    ['secret'],
  };

  function redactIntegration(intg: Record<string, unknown>): Record<string, unknown> {
    const secrets = INTEGRATION_SECRET_FIELDS[intg['type'] as string] ?? [];
    const out: Record<string, unknown> = { ...intg };
    for (const field of secrets) {
      const v = out[field];
      if (v && typeof v === 'string' && v.length > 0) {
        out[field] = REDACT_MARKER;
      } else if (v === undefined || v === '') {
        delete out[field];
      }
    }
    // Header values routinely carry credentials (X-Api-Key, Authorization): keep names, mask values.
    const headers = out['headers'];
    if (headers && typeof headers === 'object') {
      out['headers'] = Object.fromEntries(Object.keys(headers).map(k => [k, REDACT_MARKER]));
    }
    return out;
  }

  // Trace export: only the sinks that can carry a per-request payload have it.
  const tracesSchema = z.object({ enabled: z.boolean(), sampleRate: z.number().min(0).max(1).optional() }).optional();

  const httpUrl = z.string().refine((v) => {
    try { return ['http:', 'https:'].includes(new URL(v).protocol); } catch { return false; }
  }, 'must be a valid http(s) URL');

  const integrationSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('prometheus'), enabled: z.boolean().optional(), authToken: z.string().optional() }).passthrough(),
    z.object({ type: z.literal('otel'),       enabled: z.boolean().optional(), endpoint: httpUrl, protocol: z.enum(['http', 'grpc']), headers: z.record(z.string(), z.string()).optional(), traces: tracesSchema }).passthrough(),
    z.object({ type: z.literal('datadog'),    enabled: z.boolean().optional(), apiKey: z.string().min(1), site: z.enum(['datadoghq.com', 'datadoghq.eu', 'us3.datadoghq.com', 'us5.datadoghq.com', 'ddog-gov.com']) }).passthrough(),
    z.object({ type: z.literal('grafana'),    enabled: z.boolean().optional(), url: httpUrl, username: z.string().min(1), apiKey: z.string().min(1) }).passthrough(),
    z.object({ type: z.literal('influxdb'),   enabled: z.boolean().optional(), url: httpUrl, token: z.string().min(1), org: z.string().min(1), bucket: z.string().min(1) }).passthrough(),
    z.object({ type: z.literal('webhook'),    enabled: z.boolean().optional(), url: httpUrl, secret: z.string().optional(), headers: z.record(z.string(), z.string()).optional(), traces: tracesSchema }).passthrough(),
  ]);

  /** Optional secrets can be removed with `null`; a required one cannot (the integration would not work). */
  const OPTIONAL_INTEGRATION_SECRETS = ['prometheus.authToken', 'webhook.secret'];

  const integrationNotFound = (id: string) => ({ error: 'integration_not_found', message: `Integration "${id}" not found` });

  /**
   * `metricsEnabled` and `prometheusAuthToken` are derived from the Prometheus integration in force.
   * Call it before every write that changes `integrations`.
   */
  function syncFlatMetrics(next: Integration[], prev: Integration[]): Partial<Settings> {
    const prom = firstPrometheus(next);
    if (prom) return { metricsEnabled: prom.enabled !== false, prometheusAuthToken: prom.authToken || undefined } as Partial<Settings>;
    // ROUT-553: removing the last one turns /metrics off (the legacy flat flag would otherwise keep it open).
    return firstPrometheus(prev) ? { metricsEnabled: false } : {};
  }

  /** Applies `change` to the stored list under the file lock; it returns a new list or refuses with ConfigUpdateAbort. */
  async function writeIntegrations(req: FastifyRequest, change: (current: Integration[]) => Integration[]) {
    await updateConfig('settings', (settings) => {
      const current = settings.integrations ?? [];
      const next = change(current);
      const updated = { ...settings, ...syncFlatMetrics(next, current), integrations: next } as Settings;
      if (opensMetrics(settings, updated)) abortTokenCaller(req, METRICS_FROM_SESSION);
      return updated;
    });
    resetTraceExportCache();
  }

  // ─── GET /api/integrations ────────────────────────────────────────────────────
  fastify.get('/api/integrations', async (req, reply) => {
    if (!requirePerm(req, 'settings:write', reply)) return;
    const settings = await readConfig('settings');
    const integrations = (settings.integrations ?? []) as unknown as Record<string, unknown>[];
    return reply.send(integrations.map(redactIntegration));
  });

  // ─── GET /api/integrations/:id ───────────────────────────────────────────────
  fastify.get<{ Params: { id: string } }>('/api/integrations/:id', async (req, reply) => {
    if (!requirePerm(req, 'settings:write', reply)) return;
    const settings = await readConfig('settings');
    const integrations = (settings.integrations ?? []) as unknown as Record<string, unknown>[];
    const intg = integrations.find(i => i['id'] === req.params.id);
    if (!intg) return reply.status(404).send(integrationNotFound(req.params.id));
    return reply.send(redactIntegration(intg));
  });

  // ─── POST /api/integrations ───────────────────────────────────────────────────
  fastify.post<{ Body: Record<string, unknown> }>('/api/integrations', async (req, reply) => {
    if (!requirePerm(req, 'settings:write', reply)) return;
    const parsed = integrationSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid integration', parsed.error));
    const intg = { ...parsed.data, id: randomUUID(), enabled: parsed.data.enabled ?? true } as unknown as Integration;
    await writeIntegrations(req, (existing) => {
      if (parsed.data.type === 'prometheus' && firstPrometheus(existing)) {
        const message = 'A Prometheus integration already exists: /metrics uses only one.';
        throw new ConfigUpdateAbort(409, { error: 'integration_exists', message, fields: [{ path: 'type', message: 'only one is allowed' }] });
      }
      return [...existing, intg];
    });
    return reply.status(201).send(redactIntegration(intg as unknown as Record<string, unknown>));
  });

  // ─── PATCH /api/integrations/:id ─────────────────────────────────────────────
  fastify.patch<{ Params: { id: string }; Body: Record<string, unknown> }>('/api/integrations/:id', async (req, reply) => {
    if (!requirePerm(req, 'settings:write', reply)) return;
    let merged!: Record<string, unknown>;
    await writeIntegrations(req, (current) => {
      const integrations = (current as unknown) as Record<string, unknown>[];
      const idx = integrations.findIndex(i => i['id'] === req.params.id);
      if (idx === -1) throw new ConfigUpdateAbort(404, integrationNotFound(req.params.id));
      const stored = integrations[idx]!;
      const secrets = INTEGRATION_SECRET_FIELDS[stored['type'] as string] ?? []; // stored type always in schema
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        const message = 'Request body must be a JSON object';
        throw new ConfigUpdateAbort(400, { error: 'validation_failed', message, fields: [] });
      }
      merged = { ...stored };
      for (const [key, val] of Object.entries(body)) {
        if (key === 'id' || key === 'type') continue;
        if (secrets.includes(key)) {
          if (val === null) {
            if (OPTIONAL_INTEGRATION_SECRETS.includes(`${stored['type']}.${key}`)) delete merged[key];
            else merged[key] = val; // rejected by the schema below
          } else if (typeof val !== 'string') {
            merged[key] = val;
          } else if (val.length > 0 && val !== REDACT_MARKER) merged[key] = val;
        } else if (key === 'headers' && val && typeof val === 'object') {
          // Masked values come back from the dashboard round-trip: keep the stored value for that header.
          const old = (stored['headers'] ?? {}) as Record<string, string>;
          const next: Record<string, string> = {};
          for (const [h, hv] of Object.entries(val as Record<string, string>)) {
            if (hv !== REDACT_MARKER) next[h] = hv;
            else if (old[h] !== undefined) next[h] = old[h];
          }
          merged[key] = next;
        } else {
          merged[key] = val;
        }
      }
      // Switching on/off or changing the trace export checks only what was sent: a record saved by an
      // older version with an invalid value must still be switchable. Any other change checks the whole result.
      const toggleOnly = Object.keys(body).every(k => k === 'enabled' || k === 'traces');
      const checked = toggleOnly
        ? z.object({ enabled: z.boolean().optional(), traces: tracesSchema }).safeParse(body)
        : integrationSchema.safeParse(merged);
      if (!checked.success) throw new ConfigUpdateAbort(400, validationFailedBody('Invalid integration', checked.error));
      const updated = [...integrations];
      updated[idx] = merged;
      return updated as unknown as Integration[];
    });
    return reply.send(redactIntegration(merged));
  });

  // ─── DELETE /api/integrations/:id ────────────────────────────────────────────
  fastify.delete<{ Params: { id: string } }>('/api/integrations/:id', async (req, reply) => {
    if (!requirePerm(req, 'settings:write', reply)) return;
    await writeIntegrations(req, (integrations) => {
      const filtered = integrations.filter(i => i.id !== req.params.id);
      if (filtered.length === integrations.length) throw new ConfigUpdateAbort(404, integrationNotFound(req.params.id));
      return filtered;
    });
    return reply.status(204).send();
  });

  // ─── POST /api/integrations/:id/test ─────────────────────────────────────────
  fastify.post<{ Params: { id: string } }>('/api/integrations/:id/test', async (req, reply) => {
    if (!requirePerm(req, 'settings:write', reply)) return;
    const settings = await readConfig('settings');
    const intg = (settings.integrations ?? []).find(i => (i as unknown as { id: string }).id === req.params.id) as Record<string, unknown> | undefined;
    if (!intg) return reply.status(404).send(integrationNotFound(req.params.id));

    const type = intg['type'] as string;

    const answer = (result: IntegrationTestResult) => reply.send(result);
    const failed = (err: unknown) => {
      const timedOut = (err as Error).name === 'AbortError';
      return answer(timedOut
        ? { ok: false, code: 'timeout', message: `No answer within ${INTEGRATION_TEST_TIMEOUT_MS / 1000} s.` }
        : { ok: false, code: 'unreachable', message: (err as Error).message });
    };
    const outcome = (res: { ok: boolean; status: number }, okCode: 'reachable' | 'accepted', okMessage: string, label: string) => answer(res.ok
      ? { ok: true, code: okCode, status: res.status, message: okMessage }
      : { ok: false, code: 'http_error', status: res.status, message: `${label} returned HTTP ${res.status}` });

    if (type === 'prometheus') {
      return answer(intg['enabled']
        ? { ok: true,  code: 'metrics_enabled', message: 'Prometheus metrics endpoint is enabled.' }
        : { ok: false, code: 'disabled', message: 'Integration is disabled.' });
    }

    if (type === 'otel') {
      const endpoint = intg['endpoint'] as string;
      const headers = (intg['headers'] as Record<string, string> | undefined) ?? {};
      try {
        const res = await fetchWithTimeout(otlpSignalUrl(endpoint, 'metrics'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ resourceMetrics: [] }),
        });
        return outcome(res, 'reachable', 'OTEL endpoint is reachable.', 'OTEL endpoint');
      } catch (err) {
        return failed(err);
      }
    }

    if (type === 'datadog') {
      const apiKey = intg['apiKey'] as string;
      const site   = intg['site']   as string;
      try {
        const res = await fetchWithTimeout(`https://api.${site}/api/v1/validate`, {
          headers: { 'DD-API-KEY': apiKey },
        });
        const status = res.status;
        if (status === 200) return answer({ ok: true, code: 'key_valid', status, message: 'Datadog API key is valid.' });
        if (status === 403) return answer({ ok: false, code: 'key_invalid', status, message: 'Invalid Datadog API key.' });
        return answer({ ok: false, code: 'http_error', status, message: `Datadog API returned HTTP ${status}` });
      } catch (err) {
        return failed(err);
      }
    }

    if (type === 'grafana') {
      const url      = intg['url']      as string;
      const username = intg['username'] as string;
      const apiKey   = intg['apiKey']   as string;
      try {
        const res = await fetchWithTimeout(url, {
          method: 'POST',
          headers: remoteWriteHeaders(username, apiKey),
          body: encodeRemoteWrite([{ name: 'routerly_connection_test', help: '', type: 'gauge', samples: [{ labels: {}, value: 1 }] }]),
        });
        return outcome(res, 'accepted', 'Grafana remote_write endpoint accepted a test write.', 'Grafana endpoint');
      } catch (err) {
        return failed(err);
      }
    }

    if (type === 'influxdb') {
      const url    = intg['url']    as string;
      const token  = intg['token']  as string;
      const org    = intg['org']    as string;
      const bucket = intg['bucket'] as string;
      try {
        // Authenticated write of one test point: /health is unauthenticated and
        // would not catch a wrong token, org or bucket. Works with write-only tokens.
        const res = await fetchWithTimeout(`${url}/api/v2/write?org=${encodeURIComponent(org)}&bucket=${encodeURIComponent(bucket)}&precision=s`, {
          method: 'POST',
          headers: { 'Authorization': `Token ${token}`, 'Content-Type': 'text/plain; charset=utf-8' },
          body: `routerly_connection_test value=1 ${Math.floor(Date.now() / 1000)}`,
        });
        const status = res.status;
        if (res.ok) return answer({ ok: true, code: 'accepted', status, message: 'InfluxDB accepted a test write (token, org and bucket are valid).' });
        if (status === 401) return answer({ ok: false, code: 'unauthorized', status, message: 'Invalid InfluxDB token (HTTP 401).' });
        if (status === 403) return answer({ ok: false, code: 'forbidden', status, message: 'InfluxDB token has no write permission on this bucket (HTTP 403).' });
        if (status === 404) return answer({ ok: false, code: 'not_found', status, message: `InfluxDB organization "${org}" or bucket "${bucket}" not found (HTTP 404).` });
        return answer({ ok: false, code: 'http_error', status, message: `InfluxDB write returned HTTP ${status}` });
      } catch (err) {
        return failed(err);
      }
    }

    if (type === 'webhook') {
      const url    = intg['url']    as string;
      const secret = intg['secret'] as string | undefined;
      const headers = (intg['headers'] as Record<string, string> | undefined) ?? {};
      const payload = JSON.stringify({ type: 'test', source: 'routerly' });
      const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json', ...headers };
      if (secret) {
        reqHeaders['X-Routerly-Signature'] = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
      }
      try {
        const res = await fetchWithTimeout(url, { method: 'POST', headers: reqHeaders, body: payload });
        return outcome(res, 'reachable', 'Webhook responded successfully.', 'Webhook');
      } catch (err) {
        return failed(err);
      }
    }

    return reply.status(400).send({ error: `Unknown integration type: ${type}` });
  });

  // ─── GET /api/traces/:id ─────────────────────────────────────────────────────
  fastify.get<{ Params: { id: string } }>('/api/traces/:id', async (req, reply) => {
    if (!requirePerm(req, 'report:read', reply)) return;
    const trace = getTrace(req.params.id);
    if (!trace || !inRouterScope(req, getTraceRouterId(req.params.id))) return reply.status(404).send({ error: 'Trace not found' });
    return reply.send({ trace: traceForViewer(req, trace, req.params.id), open: isTraceOpen(req.params.id) });
  });

  // ─── DELETE /api/traces/content (ROUT-439) ───────────────────────────────────
  // Deletes captured prompt/response text on demand. Optional filters: routerId, traceId.
  fastify.delete<{ Querystring: { routerId?: string; traceId?: string } }>('/api/traces/content', async (req, reply) => {
    if (!requirePerm(req, 'trace:capture', reply)) return;
    const { routerId, traceId } = req.query;
    if (routerId && !inRouterScope(req, routerId)) return notAssigned(reply);
    const removed = await stripStoredTraceContent(r =>
      inRouterScope(req, r.routerId) && (!routerId || r.routerId === routerId) && (!traceId || r.traceId === traceId));
    audit(req, 'trace:content-delete', 'success', { removed, ...(routerId ? { routerId } : {}), ...(traceId ? { traceId } : {}) });
    return reply.send({ removed });
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // ROLES
  // ══════════════════════════════════════════════════════════════════════════════

  fastify.get('/api/roles', async (req, reply) => {
    if (!requirePerm(req, 'user:read', reply)) return;
    const customRoles = await readConfig('roles');
    const allRoles = getEffectiveRoles(customRoles);
    return reply.send(allRoles.map(r => ({ ...r, builtin: BUILT_IN_ROLES.some(b => b.id === r.id) })));
  });

  fastify.post<{ Body: { id: string; name: string; permissions: Permission[] } }>('/api/roles', async (req, reply) => {
    if (!requirePerm(req, 'user:write', reply, ['role:write'])) return;
    const { id, name, permissions } = req.body;
    if (!id || !name) {
      const missing = [...(id ? [] : ['id']), ...(name ? [] : ['name'])];
      return reply.status(400).send(apiError('required_fields', { fields: missing.join(', ') }, missing.map(path => ({ path, message: 'required' }))));
    }
    if (!requireCovers(req, permissions ?? [], reply)) return;
    if (BUILT_IN_ROLES.some(r => r.id === id)) {
      return reply.status(409).send(apiError('role_builtin', { role: id }));
    }
    const role: RoleConfig = { id, name, permissions: permissions ?? [] };
    await updateConfig('roles', roles => {
      if (roles.some(r => r.id === id)) throw new ConfigUpdateAbort(409, apiError('role_exists', { role: id }));
      return [...roles, role];
    });
    audit(req, 'role:create', 'success', { id: role.id });
    return reply.status(201).send({ ...role, builtin: false });
  });

  fastify.put<{ Params: { id: string }; Body: { name?: string; permissions?: Permission[] } }>('/api/roles/:id', async (req, reply) => {
    if (!requirePerm(req, 'user:write', reply, ['role:write'])) return;
    if (BUILT_IN_ROLES.some(r => r.id === req.params.id)) {
      return reply.status(403).send(apiError('role_builtin', { role: req.params.id }));
    }
    if (req.body.permissions && !requireCovers(req, req.body.permissions, reply)) return;
    let role!: RoleConfig;
    await updateConfig('roles', roles => {
      const current = roles.find(r => r.id === req.params.id);
      if (!current) throw new ConfigUpdateAbort(404, apiError('role_not_found'));
      role = {
        ...current,
        ...(req.body.name ? { name: req.body.name } : {}),
        ...(req.body.permissions ? { permissions: req.body.permissions } : {}),
      };
      return roles.map(r => (r === current ? role : r));
    });
    audit(req, 'role:update', 'success', { id: req.params.id });
    return reply.send({ ...role, builtin: false });
  });

  fastify.delete<{ Params: { id: string } }>('/api/roles/:id', async (req, reply) => {
    if (!requirePerm(req, 'user:write', reply, ['role:write'])) return;
    if (BUILT_IN_ROLES.some(r => r.id === req.params.id)) {
      return reply.status(403).send(apiError('role_builtin', { role: req.params.id }));
    }
    await updateConfig('roles', async roles => {
      const role = roles.find(r => r.id === req.params.id);
      if (!role) throw new ConfigUpdateAbort(404, apiError('role_not_found'));
      const filtered = roles.filter(r => r !== role);
      const assigned = (await readConfig('users')).filter(u => u.roleId === req.params.id).map(u => u.email);
      if (assigned.length > 0) {
        throw new ConfigUpdateAbort(409, apiError('role_assigned', { role: role.name, total: assigned.length, emails: assigned.join(', ') }));
      }
      return filtered;
    });
    audit(req, 'role:delete', 'success', { id: req.params.id });
    return reply.status(204).send();
  });

  // ══════════════════════════════════════════════════════════════════════════════
  // AUDIT LOG
  // ══════════════════════════════════════════════════════════════════════════════

  fastify.get<{
    Querystring: { userId?: string; action?: string; result?: string; from?: string; to?: string; page?: string; pageSize?: string; withChanges?: string; routerId?: string };
  }>('/api/audit', async (req, reply) => {
    if (!requirePerm(req, 'audit:read', reply)) return;
    const entries = await readConfig('audit');
    const { userId, action, result, from, to, page, pageSize, withChanges, routerId } = req.query;
    const size = Math.min(200, Math.max(1, parseInt(pageSize ?? '50', 10) || 50));
    const p    = Math.max(1, parseInt(page ?? '1', 10) || 1);

    let filtered = [...entries].reverse(); // most recent first
    if (userId) filtered = filtered.filter(e => e.userId === userId || e.email?.includes(userId));
    if (action) filtered = filtered.filter(e => e.action.includes(action));
    if (result && result !== 'all') filtered = filtered.filter(e => e.result === result);
    if (from) filtered = filtered.filter(e => e.timestamp >= from);
    // date-only `to` includes the whole day (UTC), as in /api/usage
    if (to) { const end = to.length <= 10 ? `${to}T23:59:59.999Z` : to; filtered = filtered.filter(e => e.timestamp <= end); }
    if (withChanges === 'true') filtered = filtered.filter(e => Array.isArray(e.details?.['changes']) && auditChangesVisible(req, e));
    if (routerId) filtered = filtered.filter(e => auditRouterId(e) === routerId);

    const totalRecords = filtered.length;
    const totalPages   = Math.max(1, Math.ceil(totalRecords / size));
    const clampedPage  = Math.min(p, totalPages);
    // A user assigned to some routers sees what changed only on those (ROUT-1204); the entry itself stays listed.
    const data         = filtered.slice((clampedPage - 1) * size, clampedPage * size).map(e => (auditChangesVisible(req, e) ? e : withoutChanges(e)));

    return reply.send({
      entries: data,
      pagination: { page: clampedPage, pageSize: size, totalRecords, totalPages },
    });
  });

  fastify.get<{ Params: { id: string } }>('/api/audit/:id', async (req, reply) => {
    if (!requirePerm(req, 'audit:read', reply)) return;
    const all = await readConfig('audit');
    const entry = all.find(e => e.id === req.params.id);
    if (!entry || !auditChangesVisible(req, entry)) return reply.status(404).send({ error: 'Not found' });
    // ROUT-1234: whether it was already undone and what undoing it needs, so clients need not try and get 409/403.
    const revertedBy = all.filter(e => e.details?.['revertOf'] === entry.id && auditChangesVisible(req, e)).map(e => e.id);
    const plan = planRevert(entry);
    const revert = 'status' in plan
      ? { fields: [], skipped: [], requires: [], reason: plan.body.error, message: plan.body.message }
      : { fields: plan.reverted, skipped: plan.skipped, requires: revertRequirements(plan) };
    return reply.send({ ...entry, revert, revertedBy });
  });

  // ROUT-1205: undo a configuration change. The request goes back through the route that made it, as the
  // caller (permissions, router scope and validation are that route's), and records a new entry (`revertOf`).
  fastify.post<{ Params: { id: string }; Body: { confirmDisableSecurity?: boolean; confirmDataLoss?: boolean } | undefined }>('/api/audit/:id/revert', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply, ['settings:write', 'profiles:manage'])) return;
    const entry = (await readConfig('audit')).find(e => e.id === req.params.id);
    if (!entry) return reply.status(404).send({ error: 'Not found' });
    const plan = planRevert(entry);
    if ('status' in plan) return reply.status(plan.status).send(plan.body);
    if (req.body?.confirmDisableSecurity === true && plan.url.startsWith('/api/routers/')) plan.body['confirmDisableSecurity'] = true;
    if (req.body?.confirmDataLoss === true && plan.url === '/api/settings') plan.body['confirmDataLoss'] = true;
    const conflict = (fields: unknown) => reply.status(409).send({ error: 'config_change_conflict', message: 'The configuration changed after this entry; undo it from the current state instead', fields, revertOf: entry.id });
    // Early answer; the write route repeats the check under its own lock, which is the one that counts.
    const stored = plan.target.kind === 'router' ? (await readConfig('routers')).find(r => r.id === plan.target.id)
      : plan.target.kind === 'profile' ? (await readConfig('profiles')).find(p => p.id === plan.target.id)
      : await readConfig('settings');
    if (!stored) return conflict([{ field: '*', expected: null, current: null }]);
    const mismatch = expectedMismatch(stored, plan.expect, plan.fieldClasses);
    if (mismatch.length) return conflict(mismatch);
    const res = await injectAsCaller(
      (o) => fastify.inject(o),
      { userId: req.dashUser!.id, ...(req.authVia?.tokenId ? { tokenId: req.authVia.tokenId } : {}), via: req.authVia?.via ?? 'session' },
      { method: plan.method, url: plan.url, body: plan.body, revertOf: entry.id, expect: plan.expect },
    );
    let inner: unknown = res.payload;
    try { inner = JSON.parse(res.payload); } catch { /* not JSON */ }
    const obj = inner && typeof inner === 'object' ? inner as Record<string, unknown> : { message: String(inner) };
    if (res.statusCode >= 400) {
      // A router or profile removed after the entry is a conflict; any other refusal is the route's own, as it is.
      if (res.statusCode === 404 && obj['error'] === 'Not found') return conflict([{ field: '*', expected: null, current: null }]);
      return reply.status(res.statusCode).send({ ...obj, revertOf: entry.id });
    }
    return reply.send({ revertOf: entry.id, ...(typeof obj['changeId'] === 'string' ? { changeId: obj['changeId'] } : {}), reverted: plan.reverted, skipped: plan.skipped });
  });

};
