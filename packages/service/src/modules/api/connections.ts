import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { limitSchema, validateLimits } from '../budget/limit-schema.js';

export { validateLimits };
import type { ProviderConnection, ModelInstance, Permission, CatalogSyncSummary } from '@routerly/shared';
import { modelKind, suggestConnectionLabel, isConnectionLabelTaken, routerUsesModel, CATALOG_SYNC_DEFAULT_OFF } from '@routerly/shared';
import { readConfig, writeConfig, updateConfig } from '../config/loader.js';
import { validationFailedBody } from './schemas.js';
import { syncConnectionsFromCatalog, instanceFromCatalogEntry, catalogListEntry, upstreamIdsOf } from '../catalog/sync.js';
import { catalogFetcher, isProposable } from '../catalog/fetcher.js';
import type { ProviderCatalog } from '../catalog/fetcher.js';
import { PRODUCT_VERSION } from '../../core/version.js';
import { logAudit } from '../audit/logger.js';
import type { AuditEntry } from '../audit/logger.js';
import { isKnownProvider, providerDescriptorRegistry, getProviderDescriptor } from '../provider/descriptor.js';
import { deleteInstance } from './instance-delete.js';
import { capabilitiesSchema, toStoredCapabilities } from './capabilities.js';
import { encryptCredential } from '../../lib/crypto-cred.js';
import { privacyMetadataSchema } from '../routing/privacy.js';
import { getConnectionQuotaWindows } from '../budget/budget.js';
import { listUpstreamModels, listingSupported, normalizeUpstreamId, UpstreamListError, invalidateUpstreamModels } from '../provider/upstream-models.js';
import { testModelConfig } from '../provider/model-test.js';
import { resolveEffectiveModel, defaultUpstreamModelId } from '../provider/resolve.js';
import { mapLimit } from '../../lib/map-limit.js';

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

function requirePerm(req: FastifyRequest, perm: Permission, reply: FastifyReply): boolean {
  if (!req.dashUser?.permissions.includes(perm)) {
    reply.status(403).send({ error: 'Forbidden', message: `Required permission: ${perm}` });
    audit(req, perm, 'forbidden');
    return false;
  }
  return true;
}

// Non-secret cloud credential fields safe to return (identifiers/region/resource names,
// never secrets or ciphertext). Mirrors the cloud subset of MODEL_SAFE_FIELDS in api.ts so
// the connection edit form can prefill them exactly like the model detail form does.
const SAFE_CRED_FIELDS = [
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

function redactConnection(connection: ProviderConnection): Omit<ProviderConnection, 'credentials'> & { credentials?: Record<string, unknown> } {
  const safe: Record<string, unknown> = {};
  for (const f of SAFE_CRED_FIELDS) {
    const v = connection.credentials?.[f];
    if (v !== undefined) safe[f] = v;
  }
  // With exactOptionalPropertyTypes an optional prop is cleared by dropping the
  // key, not by assigning undefined. Same JSON either way.
  const { credentials: _secret, ...rest } = connection;
  return Object.keys(safe).length > 0 ? { ...rest, credentials: safe } : rest;
}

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
  const plainToEnc: Array<[string, string]> = supportLevel === 'oauth'
    ? [['oauthPlain', 'oauthEnc'], ['refreshPlain', 'refreshEnc']]
    : [['cookiePlain', 'cookieEnc'], ['cfClearancePlain', 'cfClearanceEnc']];

  for (const [plainKey, encKey] of plainToEnc) {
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
export function buildConnectionCredentials(
  provider: string,
  fields: ConnectionCredentialFields,
): Record<string, unknown> {
  const supportLevel = getProviderDescriptor(provider)?.supportLevel;
  const plain: Record<string, unknown> = {};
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
  return encryptConnectionCredentials(provider, plain);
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
}).partial();

const isoDate = z.string().refine(v => !Number.isNaN(Date.parse(v)), 'must be an ISO date');

/** Quota sources of a connection (ROUT-570). Window keys are the ones `Limit.providerWindow` uses. */
export const connectionQuotaSchema = z.object({
  header: z.boolean().optional(),
  headerMaxAgeSec: z.number().int().positive().max(31 * 86_400).optional(),
  declared: z.array(z.object({
    window: z.string().regex(/^[a-z0-9-]{1,40}$/, 'window must be a provider window key such as unified-5h'),
    unit: z.enum(['percent', 'units']),
    used: z.number().min(0),
    limit: z.number().positive().optional(),
    resetsAt: isoDate.optional(),
    declaredAt: isoDate,
    ttlSec: z.number().int().positive().max(31 * 86_400).optional(),
  }).superRefine((w, ctx) => {
    if (w.unit === 'units' && w.limit === undefined) ctx.addIssue({ code: 'custom', path: ['limit'], message: 'limit is required when unit is units' });
  })).max(20).optional(),
});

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

const pricingTierSchema = z.object({
  metric: z.string(),
  above: z.number(),
  inputPerMillion: z.number(),
  outputPerMillion: z.number(),
  cachePerMillion: z.number().optional(),
});

const tokenCostSchema = z.object({
  inputPerMillion: z.number(),
  outputPerMillion: z.number(),
  cachePerMillion: z.number().optional(),
  cacheWritePerMillion: z.number().optional(),
  pricingTiers: z.array(pricingTierSchema).optional(),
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
});

const instancePatchSchema = instanceSchema.partial();

export const connectionsRoutes: FastifyPluginAsync = async (fastify) => {
  // ══════════════════════════════════════════════════════════════════════════
  // PROVIDER DESCRIPTORS
  // ══════════════════════════════════════════════════════════════════════════

  fastify.get('/api/providers/descriptors', async (req, reply) => {
    if (!requirePerm(req, 'connections:read', reply)) return;
    return reply.send(providerDescriptorRegistry.ordered());
  });

  // ══════════════════════════════════════════════════════════════════════════
  // CONNECTIONS
  // ══════════════════════════════════════════════════════════════════════════

  fastify.get('/api/connections', async (req, reply) => {
    if (!requirePerm(req, 'connections:read', reply)) return;
    const connections = await readConfig('connections');
    return reply.send(connections.map(redactConnection));
  });

  // Real-quota windows of the connection, each resolved along the source chain (header, declared, measured).
  fastify.get<{ Params: { id: string } }>('/api/connections/:id/quota', async (req, reply) => {
    if (!requirePerm(req, 'connections:read', reply)) return;
    if (!(await readConfig('connections')).some(c => c.id === req.params.id)) return reply.status(404).send({ error: 'not_found', message: 'Connection not found' });
    return reply.send({ windows: await getConnectionQuotaWindows(req.params.id) });
  });

  // Models the provider says it serves (ROUT-862), read with the connection's key (never returned), cached 10 minutes
  // (`?refresh=1` forces a read). Each id carries its kind, whether the catalog knows it and the instance that already
  // has it. Upstream failures are 502, not 401: a 401 from the management API means "session expired".
  async function upstreamView(connection: ProviderConnection, refresh: boolean) {
    const [list, instances, catalog] = await Promise.all([
      listUpstreamModels(connection, { refresh }),
      readConfig('instances'),
      catalogFetcher.get(PRODUCT_VERSION).catch(() => ({}) as ProviderCatalog),
    ]);
    const entries = new Map((catalog[connection.providerId]?.models ?? []).map(m => [normalizeUpstreamId(m.id), m]));
    const have = new Map(instances.filter(i => i.connectionId === connection.id)
      .map(i => [normalizeUpstreamId(i.upstreamModelId === i.id ? defaultUpstreamModelId(i.id) : i.upstreamModelId ?? ''), i.id]));
    return { list, entries, have };
  }

  const listingFailure = (err: unknown) => {
    if (!(err instanceof UpstreamListError)) throw err;
    const status = err.code === 'connection_listing_unsupported' ? 422 : 502;
    return { status, body: { error: err.code, message: err.message } };
  };

  fastify.get<{ Params: { id: string }; Querystring: { refresh?: string } }>('/api/connections/:id/models', async (req, reply) => {
    if (!requirePerm(req, 'connections:read', reply)) return;
    const connection = (await readConfig('connections')).find(c => c.id === req.params.id);
    if (!connection) return reply.status(404).send({ error: 'not_found', message: 'Connection not found' });
    try {
      const { list, entries, have } = await upstreamView(connection, req.query.refresh === '1' || req.query.refresh === 'true');
      const models = list.map(m => {
        const key = normalizeUpstreamId(m.id);
        const entry = entries.get(key);
        const instanceId = have.get(key);
        return {
          id: m.id,
          ...(m.ownedBy ? { ownedBy: m.ownedBy } : {}),
          kind: modelKind({ id: m.id, capabilities: entry?.capabilities }),
          inCatalog: entry !== undefined && isProposable(entry), // verified entries only (ROUT-870)
          configured: instanceId !== undefined,
          ...(instanceId !== undefined ? { instanceId } : {}),
        };
      });
      return reply.send({ models, source: 'upstream' });
    } catch (err) {
      const f = listingFailure(err);
      req.log.warn({ connectionId: connection.id, err: f.body.message }, 'upstream model list failed');
      return reply.status(f.status).send(f.body);
    }
  });

  // Test models the provider offers that are not (yet) instances: same probe as `POST /api/models/test`, built from the
  // catalog entry when there is one, else from connection + id. Nothing is stored.
  fastify.post<{ Params: { id: string }; Body: unknown }>('/api/connections/:id/models/test', async (req, reply) => {
    if (!requirePerm(req, 'connections:read', reply) || !requirePerm(req, 'model:read', reply)) return;
    const parsed = z.object({ upstreamIds: z.array(z.string().min(1)).min(1).max(200) }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid test request', parsed.error));
    const connection = (await readConfig('connections')).find(c => c.id === req.params.id);
    if (!connection) return reply.status(404).send({ error: 'not_found', message: 'Connection not found' });
    if (!listingSupported(connection)) {
      return reply.status(422).send({ error: 'connection_listing_unsupported', message: `The provider "${connection.providerId}" has no model list: test the configured models instead` });
    }
    const catalog = await catalogFetcher.get(PRODUCT_VERSION).catch(() => ({}) as ProviderCatalog);
    const entries = new Map((catalog[connection.providerId]?.models ?? []).map(m => [normalizeUpstreamId(m.id), m]));
    const results = await mapLimit([...new Set(parsed.data.upstreamIds)], 4, async (upstreamId) => {
      // The catalog adds only verified data (ROUT-870): an unverified entry gives no price, like an id outside the catalog.
      const found = entries.get(normalizeUpstreamId(upstreamId));
      const entry = found && isProposable(found) ? found : undefined;
      const id = `${connection.label}/${upstreamId}`;
      const instance: ModelInstance = entry
        ? instanceFromCatalogEntry(connection.id, id, { ...entry, id: upstreamId }, { enabled: true })
        : { id, connectionId: connection.id, upstreamModelId: upstreamId, cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 0 };
      return { upstreamId, ...(await testModelConfig(resolveEffectiveModel(instance, connection), req.log)) };
    });
    return reply.send({ results });
  });

  fastify.post<{ Body: unknown }>('/api/connections', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const parsed = connectionSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });

    const connections = await readConfig('connections');
    const resolved = resolveConnectionLabel(
      parsed.data.label, parsed.data.providerId, parsed.data.providerName, connections,
    );
    if ('error' in resolved) return reply.status(400).send({ error: 'label_taken', message: resolved.error });

    const credentials = buildConnectionCredentials(parsed.data.providerId, parsed.data.credentials ?? {});
    // An anthropic-oauth connection without its token can never work: reject it at creation.
    // (openai-oauth is exempt: blank means the default ~/.codex/auth.json.)
    if (parsed.data.providerId === 'anthropic-oauth' && !credentials.oauthEnc) {
      return reply.status(400).send({ error: 'oauth_token_required', message: 'OAuth token is required' });
    }
    if (getProviderDescriptor(parsed.data.providerId)?.supportLevel === 'web' && !credentials.cookieEnc) {
      return reply.status(400).send({ error: 'cookie_required', message: 'Access/session token is required' });
    }
    const connection = {
      id: uuidv4(),
      ...parsed.data,
      label: resolved.label,
      credentials,
      catalogSync: parsed.data.catalogSync ?? !(CATALOG_SYNC_DEFAULT_OFF as readonly string[]).includes(parsed.data.providerId),
    } as ProviderConnection;
    if (parsed.data.privacy === null) delete connection.privacy;
    if (parsed.data.quota === null) delete connection.quota;
    connections.push(connection);
    await writeConfig('connections', connections);
    audit(req, 'connection:create', 'success', { id: connection.id });
    const sync = connection.catalogSync ? await syncConnection(req, connection.id) : emptySync();
    return reply.status(201).send({ ...redactConnection(connection), sync });
  });

  fastify.patch<{ Params: { id: string }; Body: unknown }>('/api/connections/:id', async (req, reply) => {
    invalidateUpstreamModels(req.params.id); // endpoint or key may change: the cached list is no longer this connection's
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const parsed = connectionPatchSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });

    const connections = await readConfig('connections');
    const index = connections.findIndex(c => c.id === req.params.id);
    if (index === -1) return reply.status(404).send({ error: 'Not found' });

    const effectiveProviderId = parsed.data.providerId ?? connections[index]!.providerId;

    const patchData = { ...parsed.data } as Partial<ProviderConnection>;
    if (parsed.data.label !== undefined) {
      const others = connections.filter((_, i) => i !== index);
      const effectiveProviderName = parsed.data.providerName ?? connections[index]!.providerName;
      const resolved = resolveConnectionLabel(parsed.data.label, effectiveProviderId, effectiveProviderName, others);
      if ('error' in resolved) return reply.status(400).send({ error: 'label_taken', message: resolved.error });
      patchData.label = resolved.label;
    }
    if (parsed.data.credentials) {
      // Partial-preserving: merge only the mapped, non-empty fields onto the stored credentials so
      // patching one field never clobbers the others. Absent `credentials` leaves the record intact.
      patchData.credentials = {
        ...connections[index]!.credentials,
        ...buildConnectionCredentials(effectiveProviderId, parsed.data.credentials),
      };
    }
    const updated = { ...connections[index]!, ...patchData } as ProviderConnection;
    if (parsed.data.privacy === null) delete updated.privacy;
    if (parsed.data.quota === null) delete updated.quota;
    const catalogSyncTurnedOn = updated.catalogSync === true && connections[index]!.catalogSync !== true;
    connections[index] = updated;
    await writeConfig('connections', connections);
    audit(req, 'connection:update', 'success', { id: req.params.id });
    if (!catalogSyncTurnedOn) return reply.send(redactConnection(updated));
    return reply.send({ ...redactConnection(updated), sync: await syncConnection(req, updated.id) });
  });

  fastify.delete<{ Params: { id: string } }>('/api/connections/:id', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const connections = await readConfig('connections');
    const filtered = connections.filter(c => c.id !== req.params.id);
    if (filtered.length === connections.length) return reply.status(404).send({ error: 'Not found' });
    const [instances, routers] = await Promise.all([readConfig('instances'), readConfig('routers')]);
    const own = instances.filter(i => i.connectionId === req.params.id);
    // Catalog-loaded models no router uses go with the connection; anything else blocks the delete.
    const removable = own.filter(i => i.source === 'catalog' && !routers.some(r => routerUsesModel(r, i.id))).map(i => i.id);
    const usedBy = own.map(i => i.id).filter(id => !removable.includes(id));
    if (usedBy.length) {
      return reply.status(409).send({ error: `Connection is used by model(s): ${usedBy.join(', ')}`, usedBy });
    }
    if (removable.length) {
      await updateConfig('instances', (current) => current.filter(i => !removable.includes(i.id)));
    }
    await writeConfig('connections', filtered);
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
    // The sync audits itself when it changed something; an explicit run that found nothing is still recorded.
    if (!summary.added.length && !summary.unavailable.length && !summary.restored.length && !summary.skipped.length) {
      audit(req, 'catalog:sync', 'success', { ...summary, connectionId: connection.id });
    }
    return reply.send(summary);
  });

  // Catalog of the connection's provider, with `present` = already on THIS connection (connection + upstream id).
  // A provider with no catalog (custom, azure-openai...) is a business-rule error: the models come from the upstream.
  async function connectionCatalog(connectionId: string, opts: { forImport?: boolean } = {}) {
    const connection = (await readConfig('connections')).find(c => c.id === connectionId);
    if (!connection) return { status: 404 as const, body: { error: 'not_found', message: 'Connection not found' } };
    const catalog = await catalogFetcher.get(PRODUCT_VERSION).catch(() => ({}) as ProviderCatalog);
    const live = (catalog[connection.providerId]?.models ?? []).filter(m => !m.deprecated);
    const models = live.filter(isProposable);
    // An import names its models: one that exists but is not verified is answered per model (`not_verified`), not with this error.
    if (models.length === 0 && !(opts.forImport && live.length > 0)) {
      return { status: 422 as const, body: { error: 'connection_without_catalog', message: `The catalog has no verified models for provider "${connection.providerId}" yet (it lists only verified models); list the upstream models with: routerly connections models ${connection.label}` } };
    }
    return { connection, models, live };
  }

  /** Ids the provider serves, or undefined when its list cannot be read (never read as "serves nothing"). */
  async function offeredSet(connection: ProviderConnection): Promise<Set<string> | undefined> {
    try { return new Set((await listUpstreamModels(connection)).map(m => normalizeUpstreamId(m.id))); } catch { return undefined; }
  }

  fastify.get<{ Params: { id: string } }>('/api/connections/:id/catalog', async (req, reply) => {
    if (!requirePerm(req, 'connections:read', reply) || !requirePerm(req, 'model:read', reply)) return;
    const res = await connectionCatalog(req.params.id);
    if ('status' in res) return reply.status(res.status).send(res.body);
    const have = upstreamIdsOf(await readConfig('instances'), res.connection.id);
    const offered = await offeredSet(res.connection);
    // `offered`: does the provider serve it (true/false), or null when the provider's list cannot be read.
    return reply.send(res.models.map(m => ({ ...catalogListEntry(res.connection.providerId, m), present: have.has(m.id), offered: offered ? offered.has(normalizeUpstreamId(m.id)) : null })));
  });

  // Import chosen catalog models into one connection (the user picked them: enabled unless `enabled: false`, not "new").
  // Partial: models that cannot be imported are reported in `skipped`, the rest is created. Idempotent. Works with
  // catalogSync on or off; the instance is built by the same helper as the sync.
  fastify.post<{ Params: { id: string }; Body: unknown }>('/api/connections/:id/models/import', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply) || !requirePerm(req, 'model:write', reply)) return;
    const parsed = z.object({ models: z.array(z.string().min(1)).min(1).max(2000), enabled: z.boolean().optional() }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid import request', parsed.error));
    const res = await connectionCatalog(req.params.id, { forImport: true });
    if ('status' in res) return reply.status(res.status).send(res.body);
    const { connection, models, live } = res;
    const enabled = parsed.data.enabled ?? true;
    const added: string[] = [];
    const skipped: { upstreamModelId: string; reason: 'not_in_catalog' | 'not_verified' | 'already_present' | 'id_taken' | 'not_offered' }[] = [];
    const offered = await offeredSet(connection);
    await updateConfig('instances', (instances) => {
      const next = [...instances];
      const present = upstreamIdsOf(next, connection.id);
      for (const upstreamModelId of new Set(parsed.data.models)) {
        const entry = models.find(m => m.id === upstreamModelId);
        if (!entry) { skipped.push({ upstreamModelId, reason: live.some(m => m.id === upstreamModelId) ? 'not_verified' : 'not_in_catalog' }); continue; }
        if (present.has(upstreamModelId)) { skipped.push({ upstreamModelId, reason: 'already_present' }); continue; }
        if (offered && !offered.has(normalizeUpstreamId(upstreamModelId))) { skipped.push({ upstreamModelId, reason: 'not_offered' }); continue; }
        const id = `${connection.label}/${upstreamModelId}`;
        if (next.some(i => i.id === id)) { skipped.push({ upstreamModelId, reason: 'id_taken' }); continue; }
        next.push(instanceFromCatalogEntry(connection.id, id, entry, { enabled }));
        added.push(id);
      }
      return added.length ? next : instances;
    });
    audit(req, 'catalog:import', 'success', { id: connection.id, added, skipped, enabled });
    return reply.send({ added, skipped });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // INSTANCES
  // ══════════════════════════════════════════════════════════════════════════

  fastify.get('/api/instances', async (req, reply) => {
    if (!requirePerm(req, 'connections:read', reply)) return;
    const instances = await readConfig('instances');
    return reply.send(instances);
  });

  fastify.post<{ Body: unknown }>('/api/instances', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const parsed = instanceSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });

    const instances = await readConfig('instances');
    const { capabilities, ...data } = parsed.data;
    const stored = capabilities ? toStoredCapabilities(capabilities) : undefined;
    const instance = { id: uuidv4(), ...data, ...(stored ? { capabilities: stored } : {}) } as ModelInstance;
    if (parsed.data.privacy === null) delete instance.privacy;
    instances.push(instance);
    await writeConfig('instances', instances);
    audit(req, 'instance:create', 'success', { id: instance.id });
    return reply.send(instance);
  });

  fastify.patch<{ Params: { id: string }; Body: unknown }>('/api/instances/:id', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const parsed = instancePatchSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });

    const instances = await readConfig('instances');
    const index = instances.findIndex(i => i.id === req.params.id);
    if (index === -1) return reply.status(404).send({ error: 'Not found' });

    // `capabilities: null` or `{}` clears them.
    const { capabilities, ...data } = parsed.data;
    const updated = { ...instances[index]!, ...data } as ModelInstance;
    if (parsed.data.privacy === null) delete updated.privacy;
    if (capabilities !== undefined) {
      const stored = capabilities ? toStoredCapabilities(capabilities) : undefined;
      if (stored) updated.capabilities = stored; else delete updated.capabilities;
    }
    instances[index] = updated;
    await writeConfig('instances', instances);
    audit(req, 'instance:update', 'success', { id: req.params.id });
    return reply.send(updated);
  });

  fastify.delete<{ Params: { id: string }; Querystring: { cascade?: string } }>('/api/instances/:id', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const res = await deleteInstance(req.params.id, req.query.cascade === 'true' || req.query.cascade === '1');
    if (!res.ok) return reply.status(res.status).send(res.body);
    audit(req, 'instance:delete', 'success', { id: req.params.id });
    return reply.status(204).send();
  });
};
