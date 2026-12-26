import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { limitSchema, validateLimits } from '../budget/limit-schema.js';

export { validateLimits };
import type { ProviderConnection, ModelInstance, Permission, CatalogSyncSummary, ConnectionPause, QuotaWindowStatus, RouterConfig } from '@routerly/shared';
import { PRICE_WINDOW_DAYS, PASSTHROUGH_MODEL_ID } from '@routerly/shared';
import { suggestConnectionLabel, isConnectionLabelTaken, routerUsesModel, CATALOG_SYNC_DEFAULT_OFF, API_KEY_REQUIRED_PROVIDERS, providersConf, oauthTokenHasInnerWhitespace } from '@routerly/shared';
import { ConfigUpdateAbort, readConfig, updateConfig } from '../config/loader.js';
import { updateModels } from './model-store.js';
import { assertIdFree, importFields, isRefusal } from './config-import.js';
import { validationFailedBody, pricingScheduleError } from './schemas.js';
import { syncConnectionsFromCatalog, instanceFromCatalogEntry, catalogListEntry, upstreamIdsOf } from '../catalog/sync.js';
import { catalogFetcher, isProposable } from '../catalog/fetcher.js';
import type { ProviderCatalog } from '../catalog/fetcher.js';
import { PRODUCT_VERSION } from '../../core/version.js';
import { logAudit } from '../audit/logger.js';
import type { AuditEntry } from '../audit/logger.js';
import { isKnownProvider, providerDescriptorRegistry, getProviderDescriptor } from '../provider/descriptor.js';
import { deleteInstance } from './instance-delete.js';
import { connectionEndpoint } from '../provider/resolve.js';
import { capabilitiesSchema, toStoredCapabilities, resolveModelKind, instanceKind, reasoningRefusal } from './capabilities.js';
import { isOllamaProvider, refreshDetectedReasoning, refreshDetectedReasoningInBackground } from '../provider/ollama-detect.js';
import { encryptCredential } from '../../lib/crypto-cred.js';
import { startOpenAILogin, pollOpenAILogin, cancelOpenAILogin } from '../provider/openai-oauth-login.js';
import { resolveOpenAICodexAuth, listCodexAccountModels, OpenAIOAuthCredentialError, checkCodexAuthFile } from '../reverse-proxy/lanes/openaiOAuthForward.js';
import { privacyMetadataSchema } from '../routing/privacy.js';
import { getConnectionQuotaWindows } from '../budget/budget.js';
import { auxiliaryRuleOf } from '../routing/auxiliary-request.js';
import { resolveRoutingProfile } from '../routing/profiles/store.js';
import { withThrottle } from '../routing/policies/quota-throttle.js';
import { inRouterScope, notAssigned } from './router-scope.js';
import { getResilienceStore } from '../resilience/index.js';
import { forgetConnectionLimits } from '../resilience/limits-file.js';
import { forgetProviderRead } from '../budget/provider-quota.js';
import { providerReadStatus, refreshProviderQuota, hasQuotaReader } from '../budget/provider-read.js';
import type { ProviderId } from '@routerly/shared';
import { PROVIDER_MIN_INTERVAL_SEC } from '../budget/quota-source.js';
import { effectiveQuotaWeights } from '../routing/quota-price.js';
import { connectionPause } from '../resilience/pause.js';
import {
  startCopilotDeviceFlow, pollCopilotDeviceFlow, exchangeCopilotToken,
  keepAuthorization, peekAuthorization, consumeAuthorization, CopilotAuthError,
  listCopilotModels,
} from '../provider/github-copilot.js';

// ── Route-local auth helpers (mirrors api.ts; no shared route-helper module exists) ──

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

/** Swaps `authorizationId` for the token the service kept; `null` when it cannot be used. */
function withAuthorization<T extends { authorizationId?: string | undefined; oauthPlain?: string | undefined }>(
  req: FastifyRequest, providerId: string, credentials: T,
): T | null {
  if (!credentials.authorizationId) return credentials;
  const token = providerId === 'github-copilot'
    ? peekAuthorization(credentials.authorizationId, req.dashUser?.id ?? 'unknown')
    : undefined;
  return token ? { ...credentials, oauthPlain: token } : null;
}

const AUTHORIZATION_EXPIRED = {
  error: 'authorization_expired',
  message: 'The GitHub authorization is unknown, expired or already used: authorize again',
};

function requirePerm(req: FastifyRequest, perm: Permission, reply: FastifyReply): boolean {
  if (!req.dashUser?.permissions.includes(perm)) {
    reply.status(403).send({ error: 'Forbidden', message: `Required permission: ${perm}` });
    audit(req, perm, 'forbidden');
    return false;
  }
  return true;
}

/** The routers whose models serve `router`: itself, or the candidates of an orchestrator, each visited once. */
function servingRouters(router: RouterConfig, routers: RouterConfig[], seen = new Set<string>()): RouterConfig[] {
  if (seen.has(router.id)) return [];
  seen.add(router.id);
  if (router.kind !== 'orchestrator') return [router];
  return (router.candidates ?? []).flatMap(c => {
    const candidate = routers.find(r => r.id === c.routerId);
    return candidate ? servingRouters(candidate, routers, seen) : [];
  });
}

/** The connections `router` can call: those of its target models and of its dedicated accessory models. */
function routerConnectionIds(router: RouterConfig, routers: RouterConfig[], instances: ModelInstance[]): Set<string> {
  const modelIds = servingRouters(router, routers).flatMap(r => [
    ...r.models.map(m => m.modelId).filter(id => id !== PASSTHROUGH_MODEL_ID),
    ...(auxiliaryRuleOf(r, 'other')?.modelIds ?? []),
  ]);
  return new Set(modelIds.flatMap(id => instances.find(m => m.id === id)?.connectionId ?? []));
}

/**
 * The quota reads asked for one router (ROUT-1397): which connections it can call and, with its
 * `quota-throttle` policy on, what the policy applies to their windows. `null` = already answered
 * with 403 or 404. Needs `router:read` and the router (id or name) in the caller's scope.
 */
async function routerQuotaView(req: FastifyRequest, reply: FastifyReply, routerId: string, instances: ModelInstance[]) {
  if (!requirePerm(req, 'router:read', reply)) return null;
  const routers = await readConfig('routers');
  // The name is resolved against every router, so a router outside the caller's scope answers 403 by id or by name.
  const router = routers.find(r => r.id === routerId) ?? routers.find(r => r.name === routerId);
  if (!router) {
    reply.status(404).send({ error: 'router_not_found', message: 'Router not found' });
    return null;
  }
  if (!inRouterScope(req, router.id)) {
    notAssigned(reply);
    return null;
  }
  // An orchestrator ranks routers, not connections: each candidate applies its own caps, so no marks here.
  // A router with a single model skips every policy (`single_candidate_bypass`): a cap there would be false.
  // Counted as `routing/router.ts` does, without the pass-through entry.
  const policy = (router.kind ?? 'router') === 'router' && router.models.filter(m => m.modelId !== PASSTHROUGH_MODEL_ID).length > 1
    ? (await resolveRoutingProfile(router)).policies.find(p => p.type === 'quota-throttle' && p.enabled)
    : undefined;
  const connectionIds = routerConnectionIds(router, routers, instances);
  const at = new Date();
  return {
    connectionIds,
    mark: (connectionId: string, windows: QuotaWindowStatus[]) =>
      policy && connectionIds.has(connectionId) ? withThrottle(connectionId, windows, policy.config, at) : windows,
  };
}

// Non-secret cloud credential fields safe to return (identifiers/region/resource names,
// never secrets or ciphertext). Mirrors the cloud subset of MODEL_SAFE_FIELDS in api.ts so
// the connection edit form can prefill them exactly like the model detail form does.
export const SAFE_CRED_FIELDS = [
  'awsAccessKeyId', 'awsRegion', 'azureResourceName', 'azureDeploymentId', 'azureApiVersion',
  'vertexProjectId', 'vertexLocation',
] as const;

const emptySync = (): CatalogSyncSummary => ({ added: [], unavailable: [], restored: [], skipped: [], catalogAvailable: false });

const syncActor = (req: FastifyRequest) =>
  ({ id: req.dashUser?.id ?? 'unknown', email: req.dashUser?.email ?? 'unknown', endpoint: `${req.method} ${req.url}` });

/** Per-connection catalog sync on behalf of the request's user. Best-effort: a catalog failure is an empty summary. */
function syncConnection(req: FastifyRequest, connectionId: string): Promise<CatalogSyncSummary> {
  return syncConnectionsFromCatalog(PRODUCT_VERSION, { connectionId, actor: syncActor(req) }).catch(emptySync);
}

/** Endpoint the connection really talks to (its own, else its provider's default), for lists that show it. */
function resolvedEndpoint(connection: ProviderConnection): string | undefined {
  return connectionEndpoint(connection) || (providersConf as Record<string, { endpoint?: string }>)[connection.providerId]?.endpoint || undefined;
}

/**
 * `{ pause }` of a connection, derived from the resilience store at read time and never saved (ROUT-1277).
 * Without a store (module off) the field is absent: the state is unknown, never "no pause".
 */
function connectionPauseReader(instances: ModelInstance[]): (connectionId: string) => { pause?: ConnectionPause | null } {
  const snapshot = getResilienceStore()?.snapshot();
  if (!snapshot) return () => ({});
  return (connectionId) => ({
    pause: connectionPause(snapshot, connectionId, instances.filter(m => m.connectionId === connectionId).map(m => m.id), Date.now()),
  });
}

function redactConnection(connection: ProviderConnection): Omit<ProviderConnection, 'credentials'> & { credentials?: Record<string, unknown>; resolvedEndpoint?: string } {
  const safe: Record<string, unknown> = {};
  for (const f of SAFE_CRED_FIELDS) {
    const v = connection.credentials?.[f];
    if (v !== undefined) safe[f] = v;
  }
  // With exactOptionalPropertyTypes an optional prop is cleared by dropping the
  // key, not by assigning undefined. Same JSON either way.
  const { credentials: _secret, ...base } = connection;
  const endpoint = resolvedEndpoint(connection);
  const rest = endpoint ? { ...base, resolvedEndpoint: endpoint } : base;
  return Object.keys(safe).length > 0 ? { ...rest, credentials: safe } : rest;
}

/** Input name -> stored name of the credentials encrypted with the instance key, per provider support level. */
export const CREDENTIAL_PLAIN_TO_ENC: Record<'oauth' | 'web', Array<[string, string]>> = {
  oauth: [['oauthPlain', 'oauthEnc'], ['refreshPlain', 'refreshEnc']],
  web: [['cookiePlain', 'cookieEnc'], ['cfClearancePlain', 'cfClearanceEnc']],
};

/**
 * Encrypts plaintext oauth/web credential fields before persistence, per provider
 * supportLevel. `native`/`compatible` providers (e.g. plaintext `apiKey`) pass through
 * untouched — that plaintext-at-rest behavior is intentional (see Task 13 self-review).
 *
 * - oauth: `oauthPlain` -> `oauthEnc` (required to populate), `refreshPlain` -> `refreshEnc`
 *   (optional). `expiresAt` and any other field pass through untouched.
 * - web: `cookiePlain` -> `cookieEnc`, `cfClearancePlain` -> `cfClearanceEnc` (optional).
 *
 * Only fields actually present in `credentials` are transformed — safe to call on a
 * partial PATCH body.
 */
export function encryptConnectionCredentials(
  providerId: string,
  credentials: Record<string, unknown>,
): Record<string, unknown> {
  const supportLevel = getProviderDescriptor(providerId)?.supportLevel;
  if (supportLevel !== 'oauth' && supportLevel !== 'web') return credentials;

  const result: Record<string, unknown> = { ...credentials };
  for (const [plainKey, encKey] of CREDENTIAL_PLAIN_TO_ENC[supportLevel]) {
    const plain = result[plainKey];
    if (typeof plain === 'string') {
      result[encKey] = encryptCredential(plain);
      delete result[plainKey];
    }
  }
  return result;
}

/** Cloud-provider credential fields — stored plaintext at rest (intentional): they pass through
 *  `encryptConnectionCredentials` untouched. Secret ones are still redacted in model responses. */
export const CLOUD_CREDENTIAL_FIELDS = [
  'azureResourceName', 'azureDeploymentId', 'azureApiVersion',
  'awsRegion', 'awsAccessKeyId', 'awsSecretAccessKey', 'awsSessionToken',
  'vertexProjectId', 'vertexLocation', 'vertexServiceAccountKey',
] as const;

/** The single flat, provider-aware credential input shape shared by the model and connection
 *  API paths. `apiKey`/`cfClearance` are the model-form convenience inputs; the oauth/web plain
 *  fields are the connection-path convention inputs; the cloud fields pass straight through. */
export interface ConnectionCredentialFields {
  apiKey?: string | undefined;
  cfClearance?: string | undefined;
  oauthPlain?: string | undefined;
  refreshPlain?: string | undefined;
  authFilePath?: string | undefined;
  expiresAt?: number | undefined;
  cookiePlain?: string | undefined;
  cfClearancePlain?: string | undefined;
  azureResourceName?: string | undefined;
  azureDeploymentId?: string | undefined;
  azureApiVersion?: string | undefined;
  awsRegion?: string | undefined;
  awsAccessKeyId?: string | undefined;
  awsSecretAccessKey?: string | undefined;
  awsSessionToken?: string | undefined;
  vertexProjectId?: string | undefined;
  vertexLocation?: string | undefined;
  vertexServiceAccountKey?: string | undefined;
}

/**
 * Single source of truth for turning the flat credential input into the stored credential
 * record, for BOTH the model API path and the connection API path.
 *
 * - Maps the model-form `apiKey`/`cfClearance` onto the provider's convention field names by
 *   supportLevel: web → cookiePlain/cfClearancePlain; oauth → oauthPlain; native/compatible →
 *   apiKey/cfClearance (plaintext, intentional).
 * - Forwards the oauth/web convention fields (oauthPlain/refreshPlain/expiresAt, cookiePlain/
 *   cfClearancePlain) supplied directly by the connection path.
 * - Copies every present, non-empty cloud field straight through under its own key (blank/absent
 *   fields are dropped so a partial update never clobbers a stored value with empty).
 *
 * `encryptConnectionCredentials` then encrypts the oauth/web plain fields; everything else
 * (apiKey, cloud fields) passes through untouched → stored as-is.
 */
/** An imported auth.json that cannot be used is refused when saved, with the same actionable, path-free message.
 *  Takes the mapped credentials, so the path is checked whichever input field carried it (apiKey or authFilePath). */
export async function authFileProblem(
  provider: string, credentials: Record<string, unknown>, field: string,
): Promise<{ error: string; message: string; fields: { path: string; message: string }[] } | null> {
  if (provider !== 'openai-oauth' || typeof credentials.authFilePath !== 'string') return null;
  try {
    await checkCodexAuthFile(credentials.authFilePath);
    return null;
  } catch (err) {
    const message = (err as Error).message;
    return { error: 'auth_file_invalid', message, fields: [{ path: field, message }] };
  }
}

/** The input field that carried the auth.json path (authFilePath wins over apiKey, as in buildConnectionCredentials). */
const authFileField = (input: ConnectionCredentialFields) => input.authFilePath?.trim() ? 'credentials.authFilePath' : 'credentials.apiKey';

export function buildConnectionCredentials(
  provider: string,
  fields: ConnectionCredentialFields,
): Record<string, unknown> {
  return encryptConnectionCredentials(provider, mapConnectionCredentials(provider, fields));
}

/** `buildConnectionCredentials` before encryption: the stored shape with the oauth/web secrets still under their plain names. */
export function mapConnectionCredentials(
  provider: string,
  fields: ConnectionCredentialFields,
): Record<string, unknown> {
  const supportLevel = getProviderDescriptor(provider)?.supportLevel;
  const plain: Record<string, unknown> = {};
  if (supportLevel === 'oauth') {
    // Ends of an OAuth token are trimmed on save (ROUT-935); inner whitespace is refused before this.
    const trim = (value: string | undefined) => value?.trim();
    fields = {
      ...fields,
      apiKey: trim(fields.apiKey),
      authFilePath: trim(fields.authFilePath),
      oauthPlain: trim(fields.oauthPlain),
      refreshPlain: trim(fields.refreshPlain),
    };
  }
  if (supportLevel === 'web') {
    if (fields.apiKey) plain.cookiePlain = fields.apiKey;
    if (fields.cfClearance) plain.cfClearancePlain = fields.cfClearance;
    if (fields.cookiePlain) plain.cookiePlain = fields.cookiePlain;
    if (fields.cfClearancePlain) plain.cfClearancePlain = fields.cfClearancePlain;
  } else if (supportLevel === 'oauth') {
    // openai-oauth's form field is the Codex auth file path, not a token.
    if (fields.apiKey) plain[provider === 'openai-oauth' ? 'authFilePath' : 'oauthPlain'] = fields.apiKey;
    if (fields.authFilePath) plain.authFilePath = fields.authFilePath;
    if (fields.oauthPlain) plain.oauthPlain = fields.oauthPlain;
    if (fields.refreshPlain) plain.refreshPlain = fields.refreshPlain;
    if (typeof fields.expiresAt === 'number') plain.expiresAt = fields.expiresAt;
  } else {
    if (fields.apiKey) plain.apiKey = fields.apiKey;
    if (fields.cfClearance) plain.cfClearance = fields.cfClearance;
  }
  for (const key of CLOUD_CREDENTIAL_FIELDS) {
    const value = fields[key];
    if (typeof value === 'string' && value !== '') plain[key] = value;
  }
  return plain;
}

/** Providers whose every request answers 401 without a key (API_KEY_REQUIRED_PROVIDERS, ROUT-975). */
export function isApiKeyRequired(providerId: string): boolean {
  return (API_KEY_REQUIRED_PROVIDERS as readonly string[]).includes(providerId);
}

/** Error body for a connection of `providerId` without its key (ROUT-832 names and signature). */
export function apiKeyRequiredBody(providerId: string): { error: 'api_key_required'; message: string; fields: { path: string; message: string }[] } {
  const message = providerId === 'minimax'
    ? 'API key is required for MiniMax. Create one at https://platform.minimax.io'
    : 'API key is required for Ollama Cloud. Create one at https://ollama.com/settings/keys';
  return { error: 'api_key_required', message, fields: [{ path: 'credentials.apiKey', message }] };
}

/**
 * Error body when a connection of `providerId` with these stored credentials (the output of
 * `buildConnectionCredentials`) could never work, `null` otherwise. One rule for the creation route and the import
 * preview, which reports such a connection as `credentials_required`.
 */
export function missingCredentialBody(providerId: string, credentials: Record<string, unknown>): { error: string; message: string; fields?: { path: string; message: string }[] } | null {
  // An anthropic-oauth connection without its token can never work: reject it at creation.
  // openai-oauth likewise needs a login (token pair) or an explicit auth.json path: no implicit ~/.codex default.
  if (providerId === 'openai-oauth' && !credentials.oauthEnc && !credentials.authFilePath) {
    return { error: 'oauth_credentials_required', message: 'Connect an OpenAI account with the login flow, or provide the path of an auth.json file' };
  }
  if ((providerId === 'anthropic-oauth' || providerId === 'github-copilot') && !credentials.oauthEnc) {
    return { error: 'oauth_token_required', message: 'OAuth token is required' };
  }
  // Ollama Cloud and MiniMax reject every request without a key (401): refuse the connection up front.
  if (isApiKeyRequired(providerId) && !credentials.apiKey) return apiKeyRequiredBody(providerId);
  if (getProviderDescriptor(providerId)?.supportLevel === 'web' && !credentials.cookieEnc) {
    return { error: 'cookie_required', message: 'Access/session token is required' };
  }
  return null;
}

export const OAUTH_TOKEN_WHITESPACE_MESSAGE = 'The OAuth token contains spaces or line breaks inside. Paste the whole token again, without them.';

/** Error body for an OAuth token input with whitespace inside (ROUT-935), or null when every input is clean.
 *  Run before anything is written. `pathOf` names each input in `fields` (e.g. `credentials.oauthPlain`).
 *  openai-oauth's apiKey is the Codex auth file path, not a token, so it is not checked. */
export function oauthTokenWhitespaceBody(
  providerId: string,
  values: { apiKey?: string | undefined; oauthPlain?: string | undefined; refreshPlain?: string | undefined },
  pathOf: (key: string) => string,
  message = OAUTH_TOKEN_WHITESPACE_MESSAGE,
): { error: 'oauth_token_whitespace'; message: string; fields: { path: string; message: string }[] } | null {
  if (getProviderDescriptor(providerId)?.supportLevel !== 'oauth') return null;
  const keys = providerId === 'openai-oauth' ? ['oauthPlain', 'refreshPlain'] : ['apiKey', 'oauthPlain', 'refreshPlain'];
  const bad = keys.filter(key => {
    const value = values[key as keyof typeof values];
    return typeof value === 'string' && oauthTokenHasInnerWhitespace(value);
  });
  if (bad.length === 0) return null;
  return { error: 'oauth_token_whitespace', message, fields: bad.map(key => ({ path: pathOf(key), message })) };
}

// ── Zod schemas ────────────────────────────────────────────────────────────────

/** Flat, provider-aware credential fields accepted by the connection API path. Unknown keys are
 *  stripped; empty values are dropped downstream by `buildConnectionCredentials`. */
const credentialFieldsSchema = z.object({
  apiKey: z.string(),
  cfClearance: z.string(),
  oauthPlain: z.string(),
  refreshPlain: z.string(),
  authFilePath: z.string(),
  expiresAt: z.number(),
  cookiePlain: z.string(),
  cfClearancePlain: z.string(),
  azureResourceName: z.string(),
  azureDeploymentId: z.string(),
  azureApiVersion: z.string(),
  awsRegion: z.string(),
  awsAccessKeyId: z.string(),
  awsSecretAccessKey: z.string(),
  awsSessionToken: z.string(),
  vertexProjectId: z.string(),
  vertexLocation: z.string(),
  vertexServiceAccountKey: z.string(),
  // github-copilot: single-use id of a finished device authorization (the token stays in the service).
  authorizationId: z.string(),
}).partial();

const isoDate = z.string().refine(v => !Number.isNaN(Date.parse(v)), 'must be an ISO date');

/** Quota sources of a connection (ROUT-570). Window keys are the ones `Limit.providerWindow` uses. */
export const connectionQuotaSchema = z.object({
  header: z.boolean().optional(),
  headerMaxAgeSec: z.number().int().positive().max(31 * 86_400).optional(),
  declared: z.array(z.object({
    window: z.string().regex(/^[a-z0-9_-]{1,40}$/, 'window must be a provider window key such as unified-5h'),
    unit: z.enum(['percent', 'units']),
    used: z.number().min(0),
    limit: z.number().positive().optional(),
    resetsAt: isoDate.optional(),
    declaredAt: isoDate,
    ttlSec: z.number().int().positive().max(31 * 86_400).optional(),
  }).superRefine((w, ctx) => {
    if (w.unit === 'units' && w.limit === undefined) ctx.addIssue({ code: 'custom', path: ['limit'], message: 'limit is required when unit is units' });
  })).max(20).optional(),
  freeWindow: z.string().regex(/^[a-z0-9_-]{1,40}$/, 'freeWindow must be a window key such as unified-5h').optional(),
  // Quota weight per token kind, relative to input (ROUT-1258). A component left out = from the model price.
  weights: z.object({
    input: z.number().finite().min(0).optional(),
    output: z.number().finite().min(0).optional(),
    cacheRead: z.number().finite().min(0).optional(),
    cacheWrite: z.number().finite().min(0).optional(),
  }).strict().optional(),
  // Alert thresholds of the subscription windows (ROUT-1294): whole percentages, at most 10, no repeats. Absent or [] = no alert.
  alertAt: z.array(z.number().int().min(1).max(100)).max(10).superRefine((list, ctx) => {
    list.forEach((v, i) => { if (list.indexOf(v) !== i) ctx.addIssue({ code: 'custom', path: [i], message: `${v} is already in the list` }); });
  }).transform(list => [...list].sort((a, b) => a - b)).optional(), // stored ascending: one order on every surface (ROUT-1091)
  // Provider read of the account's quota (ROUT-1362). Off unless `enabled` is true.
  provider: z.object({
    enabled: z.boolean().optional(),
    intervalSec: z.number().int().min(PROVIDER_MIN_INTERVAL_SEC).max(3600).optional(),
    maxAgeSec: z.number().int().positive().max(31 * 86_400).optional(),
    historyHours: z.number().int().min(1).max(744).optional(),
  }).strict().optional(),
});

const usdPerMillion = z.number().finite().min(0);
/** Equivalent price of a quota connection, read by `cheapest` and `decision` (ROUT-1061, ROUT-1049). Both prices, nothing else. */
const quotaCostSchema = z.object({ inputPerMillion: usdPerMillion, outputPerMillion: usdPerMillion }).strict();

const connectionSchema = z.object({
  providerId: z.string().refine(isKnownProvider, { message: 'Unknown providerId' }),
  // Names the upstream service behind a custom connection; free text, never dispatched on.
  providerName: z.string().optional(),
  // Blank or absent means "name it after the provider": the server generates a free slug.
  label: z.string().optional(),
  credentials: credentialFieldsSchema,
  endpoint: z.string().optional(),
  enabled: z.boolean(),
  // null clears the stored declaration (PATCH); on create it means "none".
  privacy: privacyMetadataSchema.nullable().optional(),
  catalogSync: z.boolean().optional(),
  // null clears the quota sources (PATCH); on create it means "none".
  quota: connectionQuotaSchema.nullable().optional(),
  // Explicit quota flag (ROUT-1059): true = the models draw on a quota, false = pay-per-use. null clears it (absent = decided by the provider).
  quotaBased: z.boolean().nullable().optional(),
  // Equivalent price compared by `cheapest` for the quota models (ROUT-1061). null clears it (absent = public list price of each model).
  quotaCost: quotaCostSchema.nullable().optional(),
});

const connectionPatchSchema = connectionSchema.partial();

/**
 * Settles the name a connection is stored under. A blank name is generated from what the
 * connection points at; a name typed by hand is kept as typed but has to be free, since
 * every list that references a connection shows only its name.
 *
 * `others` is every connection except the one being written.
 */
function resolveConnectionLabel(
  label: string | undefined,
  providerId: string,
  providerName: string | undefined,
  others: ProviderConnection[],
): { label: string } | { error: string } {
  const taken = others.map(c => c.label);
  const wanted = (label ?? '').trim();
  if (!wanted) return { label: suggestConnectionLabel(providerId, providerName, taken) };
  if (isConnectionLabelTaken(wanted, taken)) {
    return { error: `Label "${wanted}" is already used by another connection` };
  }
  return { label: wanted };
}

/**
 * The part of a credential write that needs no stored data (authorization, mapping, encryption, auth.json check),
 * done before the file lock. A refusal is returned, not sent: the caller answers it after its own checks.
 */
async function prepareCredentials(req: FastifyRequest, providerId: string, raw: z.infer<typeof credentialFieldsSchema>) {
  const input = withAuthorization(req, providerId, raw);
  if (!input) return { rejection: AUTHORIZATION_EXPIRED };
  const credentials = buildConnectionCredentials(providerId, input);
  // Checked on the mapped path: CLI --api-key and the dashboard form send it as credentials.apiKey.
  // Only a newly supplied path is checked; a stored one is left as it is.
  const invalid = await authFileProblem(providerId, credentials, authFileField(input));
  return invalid ? { rejection: invalid } : { input, credentials };
}

const pricingTierSchema = z.object({
  metric: z.string(),
  above: z.number(),
  inputPerMillion: z.number(),
  outputPerMillion: z.number(),
  cachePerMillion: z.number().optional(),
});

const priceWindowSchema = z.object({
  label: z.string().optional(),
  days: z.array(z.enum(PRICE_WINDOW_DAYS)).optional(),
  from: z.string(),
  to: z.string(),
  timezone: z.string(),
  inputPerMillion: z.number(),
  outputPerMillion: z.number(),
  cachePerMillion: z.number().optional(),
  cacheWritePerMillion: z.number().optional(),
  pricingTiers: z.array(pricingTierSchema).optional(),
});

const tokenCostSchema = z.object({
  inputPerMillion: z.number(),
  outputPerMillion: z.number(),
  cachePerMillion: z.number().optional(),
  cacheWritePerMillion: z.number().optional(),
  pricingTiers: z.array(pricingTierSchema).optional(),
  pricingSchedule: z.array(priceWindowSchema).optional(),
});

const instanceSchema = z.object({
  connectionId: z.string(),
  upstreamModelId: z.string(),
  cost: tokenCostSchema,
  contextWindow: z.number(),
  timeout: z.number().int().positive().optional(),
  limits: z.array(limitSchema).optional(),
  privacy: privacyMetadataSchema.nullable().optional(),
  capabilities: capabilitiesSchema.nullable().optional(),
  /** chat | embedding | decision (ROUT-1106): validated and written as the capability flags by resolveModelKind. */
  kind: z.unknown().optional(),
});

/**
 * The import recreates what the export carries, and the catalog stores a model whose price is not tracked as `cost: {}`
 * (ROUT-1319): there the two prices may be absent. Everywhere else they stay required.
 */
const importedInstanceSchema = instanceSchema.extend({
  cost: tokenCostSchema.extend({ inputPerMillion: z.number().optional(), outputPerMillion: z.number().optional() }),
});

const instancePatchSchema = instanceSchema.partial();
const importedInstancePatchSchema = importedInstanceSchema.partial();

/** An instance as the API returns it: the stored record plus its kind (ROUT-1106), never stored. */
const withKindField = (i: ModelInstance, connections: ProviderConnection[]) =>
  ({ ...i, kind: instanceKind(i, connections.find(c => c.id === i.connectionId)?.providerId) });

export const connectionsRoutes: FastifyPluginAsync = async (fastify) => {
  // ══════════════════════════════════════════════════════════════════════════
  // PROVIDER DESCRIPTORS
  // ══════════════════════════════════════════════════════════════════════════

  fastify.get('/api/providers/descriptors', async (req, reply) => {
    if (!requirePerm(req, 'connections:read', reply)) return;
    return reply.send(providerDescriptorRegistry.ordered().map(d => ({ ...d, quotaRead: hasQuotaReader(d.id as ProviderId) })));
  });

  // ══════════════════════════════════════════════════════════════════════════
  // CONNECTIONS
  // ══════════════════════════════════════════════════════════════════════════

  // With `routerId`: only the connections that router can call, windows marked by its quota-throttle policy.
  fastify.get<{ Querystring: { quota?: string; routerId?: string } }>('/api/connections', async (req, reply) => {
    if (!requirePerm(req, 'connections:read', reply)) return;
    const [all, instances] = await Promise.all([readConfig('connections'), readConfig('instances')]);
    const { routerId } = req.query;
    const view = routerId === undefined ? undefined : await routerQuotaView(req, reply, routerId, instances);
    if (view === null) return reply;
    const connections = view ? all.filter(c => view.connectionIds.has(c.id)) : all;
    const windowsOf = async (id: string) => {
      const windows = await getConnectionQuotaWindows(id);
      return view ? view.mark(id, windows) : windows;
    };
    const pauseOf = connectionPauseReader(instances);
    const withQuota = req.query.quota === '1';
    // shortcut: one measured-usage read per connection with windowed limits; merge them if lists grow large
    return reply.send(await Promise.all(connections.map(async c => ({
      ...redactConnection(c),
      ...pauseOf(c.id),
      ...(withQuota ? { windows: await windowsOf(c.id), providerRead: providerReadStatus(c) } : {}),
    }))));
  });

  // Real-quota windows of the connection, each resolved along the source chain (provider, header, declared, measured),
  // the effective quota weights of each of its models (ROUT-1258) and the alert thresholds, [] = no alert (ROUT-1294).
  fastify.get<{ Params: { id: string }; Querystring: { routerId?: string } }>('/api/connections/:id/quota', async (req, reply) => {
    if (!requirePerm(req, 'connections:read', reply)) return;
    const instances = await readConfig('instances');
    const { routerId } = req.query;
    const view = routerId === undefined ? undefined : await routerQuotaView(req, reply, routerId, instances);
    if (view === null) return reply;
    const connection = (await readConfig('connections')).find(c => c.id === req.params.id);
    if (!connection) return reply.status(404).send({ error: 'not_found', message: 'Connection not found' });
    const models = instances.filter(m => m.connectionId === connection.id);
    const windows = await getConnectionQuotaWindows(req.params.id);
    return reply.send({
      windows: view ? view.mark(connection.id, windows) : windows,
      weights: models.map(m => effectiveQuotaWeights(m, connection)),
      alertAt: connection.quota?.alertAt ?? [],
      providerRead: providerReadStatus(connection),
      ...connectionPauseReader(models)(connection.id),
    });
  });

  // Reads the provider's quota now (ROUT-1369). 200 even when the read fails: see `providerRead.errorCategory`.
  fastify.post<{ Params: { id: string } }>('/api/connections/:id/quota/refresh', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const connection = (await readConfig('connections')).find(c => c.id === req.params.id);
    if (!connection) return reply.status(404).send({ error: 'not_found', message: 'Connection not found' });
    const { state } = providerReadStatus(connection);
    if (state === 'disabled') return reply.status(409).send({ error: 'quota_provider_disabled', message: 'The provider quota read is not enabled on this connection' });
    if (state === 'unsupported') return reply.status(409).send({ error: 'quota_provider_unsupported', message: 'This provider has no quota read' });
    const read = await refreshProviderQuota(connection);
    audit(req, 'connection:quota-refresh', 'success', { id: connection.id, read });
    return reply.send({ read, providerRead: providerReadStatus(connection), windows: await getConnectionQuotaWindows(connection.id) });
  });

  fastify.post<{ Body: unknown }>('/api/connections', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const parsed = connectionSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid connection', parsed.error));
    // The configuration import keeps the id, which may be `conn-for-<model id>` (instance id rule, ROUT-1319).
    const imp = importFields(req, { instance: true });
    if (isRefusal(imp)) return reply.status(imp.status).send(imp.body);

    const badToken = oauthTokenWhitespaceBody(parsed.data.providerId, parsed.data.credentials ?? {}, key => `credentials.${key}`);
    const prepared = badToken
      ? { rejection: badToken }
      : await prepareCredentials(req, parsed.data.providerId, parsed.data.credentials ?? {});
    // An imported connection whose file carries no secret is created disabled (L12): it asks for the credential later.
    const rejection = 'rejection' in prepared
      ? prepared.rejection
      : imp && parsed.data.enabled === false ? null : missingCredentialBody(parsed.data.providerId, prepared.credentials);
    const id = imp?.id ?? uuidv4();

    let connection!: ProviderConnection;
    try {
      // Under the file lock: the label and the imported id are checked against the list the connection lands in.
      await updateConfig('connections', (current) => {
        const resolved = resolveConnectionLabel(
          parsed.data.label, parsed.data.providerId, parsed.data.providerName, current,
        );
        if ('error' in resolved) throw new ConfigUpdateAbort(400, { error: 'label_taken', message: resolved.error });
        if (rejection || 'rejection' in prepared) throw new ConfigUpdateAbort(400, rejection);
        if (imp) assertIdFree(current, id);
        connection = {
          id,
          ...parsed.data,
          label: resolved.label,
          credentials: prepared.credentials,
          catalogSync: parsed.data.catalogSync ?? !(CATALOG_SYNC_DEFAULT_OFF as readonly string[]).includes(parsed.data.providerId),
        } as ProviderConnection;
        if (parsed.data.privacy === null) delete connection.privacy;
        if (parsed.data.quota === null) delete connection.quota;
        if (parsed.data.quotaBased === null) delete connection.quotaBased;
        if (parsed.data.quotaCost === null) delete connection.quotaCost;
        return [...current, connection];
      });
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    const authorizationId = 'input' in prepared ? prepared.input.authorizationId : undefined;
    if (authorizationId) consumeAuthorization(authorizationId);
    audit(req, 'connection:create', 'success', { id: connection.id });
    // The import brings the connection's models from the file: a sync would add others.
    const sync = connection.catalogSync && !imp ? await syncConnection(req, connection.id) : emptySync();
    return reply.status(201).send({ ...redactConnection(connection), sync });
  });

  fastify.patch<{ Params: { id: string }; Body: unknown }>('/api/connections/:id', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const parsed = connectionPatchSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid connection', parsed.error));

    const whitespaceBody = (providerId: string) => parsed.data.credentials
      ? oauthTokenWhitespaceBody(providerId, parsed.data.credentials, key => `credentials.${key}`)
      : null;

    let updated!: ProviderConnection;
    let prepared: Awaited<ReturnType<typeof prepareCredentials>> | undefined;
    let catalogSyncTurnedOn = false;
    let accountChanged = false;
    // Credentials are mapped outside the lock for the provider read here; if another save changed the provider
    // meanwhile (body without `providerId`), nothing is written and they are mapped again.
    let providerChanged: boolean;
    try {
      do {
        providerChanged = false;
        const read = (await readConfig('connections')).find(c => c.id === req.params.id);
        if (!read) return reply.status(404).send({ error: 'Not found' });
        const preparedFor = parsed.data.providerId ?? read.providerId;
        prepared = parsed.data.credentials && !whitespaceBody(preparedFor)
          ? await prepareCredentials(req, preparedFor, parsed.data.credentials)
          : undefined;

        await updateConfig('connections', (connections) => {
          const before = connections.find(c => c.id === req.params.id);
          if (!before) throw new ConfigUpdateAbort(404, { error: 'Not found' });
          const effectiveProviderId = parsed.data.providerId ?? before.providerId;
          if (effectiveProviderId !== preparedFor) {
            providerChanged = true;
            return connections;
          }
          const badToken = whitespaceBody(effectiveProviderId);
          if (badToken) throw new ConfigUpdateAbort(400, badToken);

          const patchData = { ...parsed.data } as Partial<ProviderConnection>;
          if (parsed.data.label !== undefined) {
            const others = connections.filter(c => c !== before);
            const effectiveProviderName = parsed.data.providerName ?? before.providerName;
            const resolved = resolveConnectionLabel(parsed.data.label, effectiveProviderId, effectiveProviderName, others);
            if ('error' in resolved) throw new ConfigUpdateAbort(400, { error: 'label_taken', message: resolved.error });
            patchData.label = resolved.label;
          }
          if (prepared) {
            if ('rejection' in prepared) throw new ConfigUpdateAbort(400, prepared.rejection);
            // Partial-preserving: merge only the mapped, non-empty fields onto the stored credentials so
            // patching one field never clobbers the others. Absent `credentials` leaves the record intact.
            patchData.credentials = { ...before.credentials, ...prepared.credentials };
          }
          updated = { ...before, ...patchData } as ProviderConnection;
          // A patch cannot leave a key-required connection without its key either.
          if (isApiKeyRequired(updated.providerId) && !updated.credentials?.apiKey) {
            throw new ConfigUpdateAbort(400, apiKeyRequiredBody(updated.providerId));
          }
          if (parsed.data.privacy === null) delete updated.privacy;
          if (parsed.data.quota === null) delete updated.quota;
          if (parsed.data.quotaBased === null) delete updated.quotaBased;
          if (parsed.data.quotaCost === null) delete updated.quotaCost;
          catalogSyncTurnedOn = updated.catalogSync === true && before.catalogSync !== true;
          // Another account or endpoint: what was read there says nothing about this one (ROUT-1362).
          accountChanged = updated.providerId !== before.providerId
            || (updated.endpoint || '') !== (before.endpoint || '')
            || JSON.stringify(updated.credentials) !== JSON.stringify(before.credentials);
          return connections.map(c => (c === before ? updated : c));
        });
      } while (providerChanged);
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    if (accountChanged) forgetProviderRead(updated.id);
    const authorizationId = prepared && 'input' in prepared ? prepared.input.authorizationId : undefined;
    if (authorizationId) consumeAuthorization(authorizationId);
    audit(req, 'connection:update', 'success', { id: req.params.id });
    if (!catalogSyncTurnedOn) return reply.send(redactConnection(updated));
    return reply.send({ ...redactConnection(updated), sync: await syncConnection(req, updated.id) });
  });

  // ── GitHub Copilot: device-flow authorization ────────────────────────────────
  // The GitHub token never reaches the client, the logs or the audit: the caller gets a single-use
  // `authorizationId` and sends it with the connection create/patch.
  const unreachable = (reply: FastifyReply) =>
    reply.status(502).send({ error: 'github_unreachable', message: 'GitHub could not be reached: try again' });

  fastify.post('/api/connections/github-copilot/device-code', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    try {
      const d = await startCopilotDeviceFlow();
      audit(req, 'connection:github-copilot:device-code', 'success');
      return reply.send(d);
    } catch {
      return unreachable(reply);
    }
  });

  fastify.post<{ Body: unknown }>('/api/connections/github-copilot/device-poll', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const parsed = z.object({ deviceCode: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });
    let r: Awaited<ReturnType<typeof pollCopilotDeviceFlow>>;
    try {
      r = await pollCopilotDeviceFlow(parsed.data.deviceCode);
    } catch {
      return unreachable(reply);
    }
    if (r.status !== 'authorized') return reply.send(r);
    // Probe exchange: an account without Copilot is reported now, not at the first call.
    // A transient failure keeps the authorization: it is verified at first use.
    try {
      await exchangeCopilotToken(r.accessToken);
    } catch (err) {
      if (err instanceof CopilotAuthError && (err.status === 401 || err.status === 403)) {
        return reply.send({ status: 'no_access' });
      }
    }
    audit(req, 'connection:github-copilot:authorized', 'success');
    return reply.send({ status: 'authorized', authorizationId: keepAuthorization(r.accessToken, req.dashUser?.id ?? 'unknown') });
  });

  fastify.delete<{ Params: { id: string } }>('/api/connections/:id', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    let removable: string[] = [];
    try {
      // Checked and removed under both file locks, so no model can be bound to it in between.
      await updateModels(async (instances, connections) => {
        const filtered = connections.filter(c => c.id !== req.params.id);
        if (filtered.length === connections.length) throw new ConfigUpdateAbort(404, { error: 'Not found' });
        const routers = await readConfig('routers');
        const own = instances.filter(i => i.connectionId === req.params.id);
        // Catalog-loaded models no router uses go with the connection; anything else blocks the delete.
        removable = own.filter(i => i.source === 'catalog' && !routers.some(r => routerUsesModel(r, i.id))).map(i => i.id);
        const usedBy = own.map(i => i.id).filter(id => !removable.includes(id));
        if (usedBy.length) {
          throw new ConfigUpdateAbort(409, { error: `Connection is used by model(s): ${usedBy.join(', ')}`, usedBy });
        }
        return { instances: removable.length ? instances.filter(i => !removable.includes(i.id)) : instances, connections: filtered };
      });
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    await forgetConnectionLimits(getResilienceStore(), req.params.id, removable);
    audit(req, 'connection:delete', 'success', { id: req.params.id, removedModels: removable });
    return reply.status(204).send();
  });

  fastify.post<{ Params: { id: string } }>('/api/connections/:id/sync', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const connection = (await readConfig('connections')).find(c => c.id === req.params.id);
    if (!connection) return reply.status(404).send({ error: 'Not found' });
    if (connection.catalogSync !== true) {
      return reply.status(400).send({ error: 'catalog_sync_disabled', message: 'Catalog sync is off for this connection' });
    }
    const summary = await syncConnectionsFromCatalog(PRODUCT_VERSION, { connectionId: connection.id, actor: syncActor(req) });
    // Ollama: the reasoning probe runs with the sync and reports in the summary; it never fails the sync (ROUT-1322).
    if (isOllamaProvider(connection.providerId)) {
      summary.reasoning = await refreshDetectedReasoning({ connectionId: connection.id })
        .catch(() => ({ detected: [], unchanged: [], failed: [] }));
    }
    // The sync audits itself when it changed something; an explicit run that found nothing is still recorded.
    if (!summary.added.length && !summary.unavailable.length && !summary.restored.length && !summary.skipped.length) {
      audit(req, 'catalog:sync', 'success', { ...summary, connectionId: connection.id });
    }
    return reply.send(summary);
  });

  // Catalog of the connection's provider, with `present` = already on THIS connection (connection + upstream id).
  // A provider with no catalog (custom, azure-openai...) is a business-rule error: the models come from the upstream.
  // Every proposable catalog model of the provider (see isProposable) is listed and importable.
  async function connectionCatalog(connectionId: string) {
    const connection = (await readConfig('connections')).find(c => c.id === connectionId);
    if (!connection) return { status: 404 as const, body: { error: 'not_found', message: 'Connection not found' } };
    const catalog = await catalogFetcher.get(PRODUCT_VERSION).catch(() => ({}) as ProviderCatalog);
    let listed = catalog[connection.providerId]?.models ?? [];
    // GitHub Copilot: what a subscription offers is read from the account; a catalog entry, when there is one,
    // supplies price and limits. A model only the account knows is not `fromCatalog`, so no sync withdraws it.
    const fromCatalog = new Set(listed.map(m => m.id));
    if (connection.providerId === 'github-copilot') {
      try {
        const known = new Map(listed.map(m => [m.id, m]));
        listed = (await listCopilotModels(connection)).map(m => known.get(m.id) ?? m);
      } catch (err) {
        if (!(err instanceof CopilotAuthError)) throw err;
        // Never a 401: for the dashboard that means its own session expired.
        return err.status === 401 || err.status === 403
          ? { status: 422 as const, body: { error: 'authorization_expired', message: err.message } }
          : { status: 502 as const, body: { error: 'github_unreachable', message: err.message } };
      }
    }
    if (connection.providerId === 'openai-oauth') {
      // ChatGPT subscription: the models this account can use come from the account (AC5), not from a fixed list.
      // Usage counts against the subscription quota, so the entries carry no per-token price.
      try {
        const known = new Map(listed.map(m => [m.id, m]));
        const cr = connection.credentials as Record<string, unknown>;
        const { accessToken, accountId } = await resolveOpenAICodexAuth(
          { connectionId: connection.id, authFilePath: cr['authFilePath'], oauthEnc: cr['oauthEnc'], refreshEnc: cr['refreshEnc'] } as never, fastify.log,
        );
        listed = (await listCodexAccountModels(accessToken, accountId)).map(m => known.get(m.id) ?? { id: m.id });
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        // The login is no longer valid (or was never completed): the dashboard asks to reconnect, never a 401.
        return err instanceof OpenAIOAuthCredentialError || code === 'authorization_expired'
          ? { status: 422 as const, body: { error: 'authorization_expired', message: (err as Error).message } }
          : { status: 502 as const, body: { error: 'account_unreachable', message: (err as Error).message } };
      }
    }
    const models = listed.filter(m => isProposable(connection.providerId, m));
    if (models.length === 0) {
      return { status: 422 as const, body: { error: 'connection_without_catalog', message: `The catalog has no models for provider "${connection.providerId}"; add the model by hand` } };
    }
    return { connection, models, fromCatalog };
  }

  fastify.get<{ Params: { id: string } }>('/api/connections/:id/catalog', async (req, reply) => {
    if (!requirePerm(req, 'connections:read', reply) || !requirePerm(req, 'model:read', reply)) return;
    const res = await connectionCatalog(req.params.id);
    if ('status' in res) return reply.status(res.status).send(res.body);
    const have = upstreamIdsOf(await readConfig('instances'), res.connection.id);
    return reply.send(res.models.map(m => ({ ...catalogListEntry(res.connection.providerId, m), present: have.has(m.id) })));
  });

  // Import chosen catalog models into one connection (the user picked them: enabled unless `enabled: false`, not "new").
  // Partial: models that cannot be imported are reported in `skipped`, the rest is created. Idempotent. Works with
  // catalogSync on or off; the instance is built by the same helper as the sync.
  fastify.post<{ Params: { id: string }; Body: unknown }>('/api/connections/:id/models/import', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply) || !requirePerm(req, 'model:write', reply)) return;
    const parsed = z.object({
      models: z.array(z.string().min(1)).min(1).max(2000), enabled: z.boolean().optional(),
      // One kind for every selected model (ROUT-1106); absent = what the catalog says.
      kind: z.unknown().optional(),
    }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid import request', parsed.error));
    const res = await connectionCatalog(req.params.id);
    if ('status' in res) return reply.status(res.status).send(res.body);
    const { connection, models, fromCatalog } = res;
    const kind = parsed.data.kind;
    const withKind = (upstreamId: string, base: ModelInstance['capabilities']) =>
      resolveModelKind({ kind, base, upstreamId, provider: connection.providerId, create: false });
    // The kind is checked once: with no declared capabilities only the value and the provider can refuse it, the same for every model.
    const kindCheck = withKind('', undefined);
    if ('error' in kindCheck) return reply.status(400).send(kindCheck.error);
    const enabled = parsed.data.enabled ?? true;
    const added: string[] = [];
    const skipped: { upstreamModelId: string; reason: 'not_in_catalog' | 'already_present' | 'id_taken' }[] = [];
    const imported = await updateConfig('instances', async (instances) => {
      // Deleted while the catalog was read: its models would be left without a connection.
      if (!(await readConfig('connections')).some(c => c.id === connection.id)) {
        throw new ConfigUpdateAbort(404, { error: 'not_found', message: 'Connection not found' });
      }
      const next = [...instances];
      const present = upstreamIdsOf(next, connection.id);
      for (const upstreamModelId of new Set(parsed.data.models)) {
        const entry = models.find(m => m.id === upstreamModelId);
        if (!entry) { skipped.push({ upstreamModelId, reason: 'not_in_catalog' }); continue; }
        if (present.has(upstreamModelId)) { skipped.push({ upstreamModelId, reason: 'already_present' }); continue; }
        const id = `${connection.label}/${upstreamModelId}`;
        if (next.some(i => i.id === id)) { skipped.push({ upstreamModelId, reason: 'id_taken' }); continue; }
        const instance = instanceFromCatalogEntry(connection.id, id, entry, { enabled });
        if (!fromCatalog.has(upstreamModelId)) delete instance.source;
        const kinded = withKind(upstreamModelId, instance.capabilities);
        if (!('error' in kinded) && kinded.pin) {
          if (kinded.capabilities) instance.capabilities = kinded.capabilities; else delete instance.capabilities;
          instance.fieldOverrides = { ...instance.fieldOverrides, capabilities: true };
        }
        next.push(instance);
        added.push(id);
      }
      return added.length ? next : instances;
    }).catch((e: unknown) => {
      if (e instanceof ConfigUpdateAbort) return e;
      throw e;
    });
    if (imported instanceof ConfigUpdateAbort) return reply.status(imported.status).send(imported.body);
    audit(req, 'catalog:import', 'success', { id: connection.id, added, skipped, enabled, ...(kindCheck.kind ? { kind: kindCheck.kind } : {}) });
    if (added.length && isOllamaProvider(connection.providerId)) refreshDetectedReasoningInBackground({ modelIds: added }, req.log);
    return reply.send({ added, skipped });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // OPENAI OAUTH: device login + account models
  // ══════════════════════════════════════════════════════════════════════════

  const loginErr = (reply: FastifyReply, err: unknown) =>
    reply.status((err as { statusCode?: number }).statusCode ?? 500).send({ error: 'login_failed', message: err instanceof Error ? err.message : String(err) });

  fastify.post<{ Body: unknown }>('/api/oauth/openai/login', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const parsed = z.object({ label: z.string().max(100).optional(), connectionId: z.string().optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });
    try {
      const s = await startOpenAILogin(parsed.data);
      audit(req, 'connection:oauth-login-start', 'success', { loginId: s.loginId, ...(parsed.data.connectionId ? { id: parsed.data.connectionId } : {}) });
      return reply.send(s);
    } catch (err) { return loginErr(reply, err); }
  });

  fastify.get<{ Params: { loginId: string } }>('/api/oauth/openai/login/:loginId', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const s = await pollOpenAILogin(req.params.loginId);
    if (!s) return reply.status(404).send({ error: 'Not found' });
    if (s.status === 'completed') audit(req, 'connection:oauth-login', 'success', { id: s.connectionId });
    return reply.send(s);
  });

  fastify.delete<{ Params: { loginId: string } }>('/api/oauth/openai/login/:loginId', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const s = cancelOpenAILogin(req.params.loginId);
    if (!s) return reply.status(404).send({ error: 'Not found' });
    audit(req, 'connection:oauth-login-cancel', 'success', { loginId: s.loginId });
    return reply.send(s);
  });

  // ══════════════════════════════════════════════════════════════════════════
  // INSTANCES
  // ══════════════════════════════════════════════════════════════════════════

  fastify.get('/api/instances', async (req, reply) => {
    if (!requirePerm(req, 'connections:read', reply)) return;
    const [instances, connections] = await Promise.all([readConfig('instances'), readConfig('connections')]);
    return reply.send(instances.map(i => withKindField(i, connections)));
  });

  fastify.post<{ Body: unknown }>('/api/instances', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const parsed = (req.configImport ? importedInstanceSchema : instanceSchema).safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid instance', parsed.error));
    // The same check as /api/models and the catalog sync (ROUT-1041): a bad window is never stored silently.
    const scheduleError = pricingScheduleError(parsed.data.cost as ModelInstance['cost']);
    if (scheduleError) return reply.status(400).send(scheduleError);

    // The configuration import keeps the instance id, `<connection slug>/<upstream>` (ROUT-1316).
    const imp = importFields(req, { instance: true });
    if (isRefusal(imp)) return reply.status(imp.status).send(imp.body);
    const { capabilities, kind, ...data } = parsed.data;
    const connections = await readConfig('connections');
    const connection = connections.find(c => c.id === data.connectionId);
    const kindRes = resolveModelKind({
      kind, declared: capabilities, base: capabilities ? toStoredCapabilities(capabilities) : undefined,
      upstreamId: data.upstreamModelId, provider: connection?.providerId, create: true,
    });
    if ('error' in kindRes) return reply.status(400).send(kindRes.error);
    const stored = kindRes.capabilities;
    const instance = {
      id: imp?.id ?? uuidv4(), ...data, ...(stored ? { capabilities: stored } : {}),
      ...(kindRes.pin ? { fieldOverrides: { capabilities: true } } : {}),
    } as ModelInstance;
    if (parsed.data.privacy === null) delete instance.privacy;
    // Under the file lock, so an imported id is checked against the list it lands in.
    try {
      await updateConfig('instances', (instances) => {
        if (imp) assertIdFree(instances, imp.id);
        return [...instances, instance];
      });
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    audit(req, 'instance:create', 'success', { id: instance.id, ...(kindRes.kind ? { kind: kindRes.kind } : {}) });
    if (connection && isOllamaProvider(connection.providerId)) refreshDetectedReasoningInBackground({ modelIds: [instance.id] }, req.log);
    return reply.send(withKindField(instance, connections));
  });

  fastify.patch<{ Params: { id: string }; Body: unknown }>('/api/instances/:id', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const parsed = (req.configImport ? importedInstancePatchSchema : instancePatchSchema).safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid instance', parsed.error));
    const scheduleError = pricingScheduleError(parsed.data.cost as ModelInstance['cost']);
    if (scheduleError) return reply.status(400).send(scheduleError);

    // `capabilities: null` or `{}` clears them; `kind` rewrites the embedding/decision flags.
    const { capabilities, kind, ...data } = parsed.data;
    // What the change was made from, for the steps that follow the save.
    let done!: {
      updated: ModelInstance; rebound: boolean; kind: string | undefined;
      connections: ProviderConnection[]; connection: ProviderConnection | undefined;
    };
    try {
      await updateConfig('instances', async (instances) => {
        const existing = instances.find(i => i.id === req.params.id);
        if (!existing) throw new ConfigUpdateAbort(404, { error: 'Not found' });
        const updated = { ...existing, ...data } as ModelInstance;
        if (parsed.data.privacy === null) delete updated.privacy;
        const connections = await readConfig('connections');
        const connection = connections.find(c => c.id === updated.connectionId);
        const kindRes = resolveModelKind({
          kind, declared: capabilities,
          base: capabilities !== undefined ? (capabilities ? toStoredCapabilities(capabilities) : undefined) : updated.capabilities,
          upstreamId: updated.upstreamModelId || updated.id, provider: connection?.providerId, create: false,
        });
        if ('error' in kindRes) throw new ConfigUpdateAbort(400, kindRes.error);
        // The detection is about this connection and upstream model: a rebind drops it until the new probe.
        const rebound = updated.connectionId !== existing.connectionId || updated.upstreamModelId !== existing.upstreamModelId;
        const reasoningErr = reasoningRefusal(kindRes.capabilities, existing.capabilities, rebound ? undefined : existing.detectedDefaults);
        if (reasoningErr) throw new ConfigUpdateAbort(400, reasoningErr);
        if (rebound) delete updated.detectedDefaults;
        if (kindRes.capabilities) updated.capabilities = kindRes.capabilities; else delete updated.capabilities;
        if (kindRes.pin) updated.fieldOverrides = { ...updated.fieldOverrides, capabilities: true };
        done = { updated, rebound, kind: kindRes.kind, connections, connection };
        return instances.map(i => (i === existing ? updated : i));
      });
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    const { updated, rebound, connections, connection } = done;
    audit(req, 'instance:update', 'success', { id: req.params.id, ...(done.kind ? { kind: done.kind } : {}) });
    if (rebound && connection && isOllamaProvider(connection.providerId)) refreshDetectedReasoningInBackground({ modelIds: [updated.id] }, req.log);
    return reply.send(withKindField(updated, connections));
  });

  fastify.delete<{ Params: { id: string }; Querystring: { cascade?: string } }>('/api/instances/:id', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const res = await deleteInstance(req.params.id, req.query.cascade === 'true' || req.query.cascade === '1');
    if (!res.ok) return reply.status(res.status).send(res.body);
    audit(req, 'instance:delete', 'success', { id: req.params.id });
    return reply.status(204).send();
  });
};
