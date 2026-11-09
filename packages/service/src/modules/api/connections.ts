import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import type { ProviderConnection, ModelInstance, Permission } from '@routerly/shared';
import { suggestConnectionLabel, isConnectionLabelTaken } from '@routerly/shared';
import { readConfig, writeConfig } from '../config/loader.js';
import { logAudit } from '../audit/logger.js';
import type { AuditEntry } from '../audit/logger.js';
import { isKnownProvider, providerDescriptorRegistry, getProviderDescriptor } from '../provider/descriptor.js';
import { encryptCredential } from '../../lib/crypto-cred.js';
import { startOpenAILogin, pollOpenAILogin, cancelOpenAILogin } from '../provider/openai-oauth-login.js';
import { resolveOpenAICodexAuth, listCodexAccountModels } from '../reverse-proxy/lanes/openaiOAuthForward.js';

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

const connectionSchema = z.object({
  providerId: z.string().refine(isKnownProvider, { message: 'Unknown providerId' }),
  // Names the upstream service behind a custom connection; free text, never dispatched on.
  providerName: z.string().optional(),
  // Blank or absent means "name it after the provider": the server generates a free slug.
  label: z.string().optional(),
  credentials: credentialFieldsSchema,
  endpoint: z.string().optional(),
  enabled: z.boolean(),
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

const limitSchema = z.object({
  metric: z.enum(['cost', 'calls', 'input_tokens', 'output_tokens', 'total_tokens']),
  windowType: z.enum(['period', 'rolling']),
  period: z.enum(['hourly', 'daily', 'weekly', 'monthly', 'yearly']).optional(),
  rollingAmount: z.number().optional(),
  rollingUnit: z.enum(['second', 'minute', 'hour', 'day', 'week', 'month']).optional(),
  value: z.number(),
});

const capabilitiesSchema = z.object({
  thinking: z.boolean().optional(),
  vision: z.boolean().optional(),
  functionCalling: z.boolean().optional(),
  json: z.boolean().optional(),
  embedding: z.boolean().optional(),
});

const instanceSchema = z.object({
  connectionId: z.string(),
  upstreamModelId: z.string(),
  cost: tokenCostSchema,
  contextWindow: z.number(),
  timeout: z.number().int().positive().optional(),
  limits: z.array(limitSchema).optional(),
  capabilities: capabilitiesSchema.optional(),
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
    // openai-oauth likewise needs a login (token pair) or an explicit auth.json path: no implicit ~/.codex default.
    if (parsed.data.providerId === 'openai-oauth' && !credentials.oauthEnc && !credentials.authFilePath) {
      return reply.status(400).send({ error: 'oauth_credentials_required', message: 'Connect an OpenAI account with the login flow, or provide the path of an auth.json file' });
    }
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
    } as ProviderConnection;
    connections.push(connection);
    await writeConfig('connections', connections);
    audit(req, 'connection:create', 'success', { id: connection.id });
    return reply.send(redactConnection(connection));
  });

  fastify.patch<{ Params: { id: string }; Body: unknown }>('/api/connections/:id', async (req, reply) => {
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
    connections[index] = updated;
    await writeConfig('connections', connections);
    audit(req, 'connection:update', 'success', { id: req.params.id });
    return reply.send(redactConnection(updated));
  });

  fastify.delete<{ Params: { id: string } }>('/api/connections/:id', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const connections = await readConfig('connections');
    const filtered = connections.filter(c => c.id !== req.params.id);
    if (filtered.length === connections.length) return reply.status(404).send({ error: 'Not found' });
    const usedBy = (await readConfig('instances')).filter(i => i.connectionId === req.params.id).map(i => i.id);
    if (usedBy.length) {
      return reply.status(409).send({ error: `Connection is used by model(s): ${usedBy.join(', ')}`, usedBy });
    }
    await writeConfig('connections', filtered);
    audit(req, 'connection:delete', 'success', { id: req.params.id });
    return reply.status(204).send();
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

  fastify.get<{ Params: { id: string } }>('/api/connections/:id/models', async (req, reply) => {
    if (!requirePerm(req, 'connections:read', reply)) return;
    const c = (await readConfig('connections')).find((x) => x.id === req.params.id);
    if (!c) return reply.status(404).send({ error: 'Not found' });
    if (c.providerId !== 'openai-oauth') return reply.status(400).send({ error: 'unsupported', message: 'Account model discovery is available for openai-oauth connections only' });
    try {
      const cr = c.credentials as Record<string, unknown>;
      const { accessToken, accountId } = await resolveOpenAICodexAuth(
        { connectionId: c.id, authFilePath: cr['authFilePath'], oauthEnc: cr['oauthEnc'], refreshEnc: cr['refreshEnc'] } as never, req.log,
      );
      return reply.send({ models: await listCodexAccountModels(accessToken, accountId) });
    } catch (err) {
      return reply.status(502).send({ error: 'discovery_failed', message: err instanceof Error ? err.message : String(err) });
    }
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
    const instance = { id: uuidv4(), ...parsed.data } as ModelInstance;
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

    const updated = { ...instances[index]!, ...parsed.data } as ModelInstance;
    instances[index] = updated;
    await writeConfig('instances', instances);
    audit(req, 'instance:update', 'success', { id: req.params.id });
    return reply.send(updated);
  });

  fastify.delete<{ Params: { id: string } }>('/api/instances/:id', async (req, reply) => {
    if (!requirePerm(req, 'connections:manage', reply)) return;
    const instances = await readConfig('instances');
    const filtered = instances.filter(i => i.id !== req.params.id);
    if (filtered.length === instances.length) return reply.status(404).send({ error: 'Not found' });
    await writeConfig('instances', filtered);
    audit(req, 'instance:delete', 'success', { id: req.params.id });
    return reply.status(204).send();
  });
};
