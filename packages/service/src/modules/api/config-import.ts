import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ExperimentConfig, RouterConfig, RouterToken } from '@routerly/shared';
import { ConfigUpdateAbort } from '../config/loader.js';
import { limitSchema } from '../budget/limit-schema.js';
import { INTERNAL_KEY_PREFIX } from '../mcp/management-client.js';
import { validationFailedBody } from './schemas.js';
import { withTokenLock } from '../tokens/router-token.js';
import { limitExpiry } from '../tokens/routes.js';

/**
 * What a creation route keeps from the body when the configuration import calls it (ROUT-1316):
 * the `id`, and for routers and experiments the `tokens`. Only `req.configImport`, set by the auth
 * hook for a call minted by `injectForImport`, opens this; from any other caller both fields are
 * ignored and the route generates them as it always did.
 */

/** Generated ids are uuids; imported ones keep to the same safe characters (no spaces, no path tricks). */
export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/;
/**
 * Model instance ids are `<connection label>/<upstream model>` (catalog import and sync): the label is
 * free text, so any id the product generates passes: printable, no control characters, no
 * surrounding blanks. They never become file paths; clients encode them in URLs.
 */
export const INSTANCE_ID_RE = /^(?!\s)[^\p{Cc}]{1,512}(?<!\s)$/u;

export const idSchema = (re: RegExp) => z.string().regex(re, 'invalid id').refine(v => !v.split('/').some(s => s === '' || s === '.' || s === '..'), 'invalid id');
export const instanceIdSchema = z.string().regex(INSTANCE_ID_RE, 'invalid id');

export const tokenSchema = z.object({
  id: idSchema(ID_RE),
  // Any printable value the gateway matched before the export; an internal management key never.
  token: z.string().regex(/^[\x21-\x7e]{16,512}$/, 'invalid token value').refine(v => !v.startsWith(INTERNAL_KEY_PREFIX), 'invalid token value'),
  createdAt: z.string().datetime({ offset: true }).optional(),
  // Kept as it was: an expired token stays expired.
  expiresAt: z.string().datetime({ offset: true }).optional(),
  labels: z.array(z.string()).optional(),
  scopes: z.array(z.string()).optional(),
  tags: z.record(z.string().max(128), z.string().max(512)).refine(t => Object.keys(t).length <= 50, 'tags: maximum 50 entries').optional(),
  models: z.array(z.object({
    modelId: z.string().min(1),
    limitsMode: z.enum(['replace', 'extend', 'disable']).optional(),
    limits: z.array(limitSchema).optional(),
  })).optional(),
});

type ImportedToken = z.infer<typeof tokenSchema>;
export type ImportFields = { id: string; tokens: RouterToken[] };
type Refusal = { status: 400; body: ReturnType<typeof validationFailedBody> };

/** The stored form: the snippet is recomputed, `lastUsedAt` never travels. */
export function toStoredToken(t: ImportedToken): RouterToken {
  return {
    id: t.id,
    token: t.token,
    tokenSnippet: t.token.substring(0, 10),
    createdAt: t.createdAt ?? new Date().toISOString(),
    ...(t.expiresAt ? { expiresAt: t.expiresAt } : {}),
    ...(t.labels ? { labels: t.labels } : {}),
    ...(t.scopes ? { scopes: t.scopes } : {}),
    ...(t.tags ? { tags: t.tags } : {}),
    ...(t.models ? { models: t.models.map(({ limitsMode, ...m }) => (limitsMode && limitsMode !== 'replace' ? { ...m, limitsMode } : m)) as RouterToken['models'] } : {}),
  } as RouterToken;
}

/**
 * The imported `id` (and `tokens` when the route has them) of a creation call, `null` outside an
 * import. A missing `tokens` means none: an export without secrets creates routers with no token.
 */
export function importFields(req: FastifyRequest, opts: { tokens?: boolean; instance?: boolean } = {}): ImportFields | null | Refusal {
  if (!req.configImport) return null;
  const schema = z.object({
    id: opts.instance ? instanceIdSchema : idSchema(ID_RE),
    ...(opts.tokens ? { tokens: z.array(tokenSchema).optional() } : {}),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return { status: 400, body: validationFailedBody('Invalid imported id or tokens', parsed.error) };
  const tokens = ((parsed.data as { tokens?: ImportedToken[] }).tokens ?? []).map(t => limitExpiry(req, toStoredToken(t)));
  return { id: parsed.data.id, tokens };
}

/** One imported token for `POST /api/routers/:id/tokens` and `/api/experiments/:id/tokens`, `null` outside an import. */
export function importToken(req: FastifyRequest): RouterToken | null | Refusal {
  if (!req.configImport) return null;
  const parsed = tokenSchema.safeParse(req.body);
  if (!parsed.success) return { status: 400, body: validationFailedBody('Invalid imported token', parsed.error) };
  return limitExpiry(req, toStoredToken(parsed.data));
}

export const isRefusal = (v: unknown): v is Refusal => typeof v === 'object' && v !== null && 'status' in v && 'body' in v;

/** 409 `id_taken` when the id already names an entry of the list (checked under the write lock). */
export function assertIdFree(list: readonly { id: string }[], id: string): void {
  if (list.some(e => e.id === id)) throw new ConfigUpdateAbort(409, { error: 'id_taken', message: `The id "${id}" is already in use`, fields: [{ path: 'id', message: 'already in use' }] });
}

/**
 * A token value authenticates one router or experiment only, and a token id names one token:
 * 409 `token_in_use` / `id_taken` when either is already held by any router or experiment, or
 * repeated within the request.
 */
export function assertTokensFree(tokens: readonly RouterToken[], routers: readonly RouterConfig[], experiments: readonly ExperimentConfig[]): void {
  const held = [...routers.flatMap(r => r.tokens ?? []), ...experiments.flatMap(e => e.tokens ?? [])];
  const values = new Set(held.map(t => t.token));
  const ids = new Set(held.map(t => t.id));
  tokens.forEach((t, i) => {
    if (values.has(t.token)) throw new ConfigUpdateAbort(409, { error: 'token_in_use', message: `Token ${t.tokenSnippet}… is already used by another router or experiment`, fields: [{ path: `tokens[${i}].token`, message: 'already in use' }] });
    if (ids.has(t.id)) throw new ConfigUpdateAbort(409, { error: 'id_taken', message: `The token id "${t.id}" is already in use`, fields: [{ path: `tokens[${i}].id`, message: 'already in use' }] });
    values.add(t.token);
    ids.add(t.id);
  });
}

/**
 * Routers and experiments live in two files with a lock each: the check of one file against the
 * other runs inside the token lock, the same one manual token creations take (ROUT-1313), so an
 * imported and a typed token with the same value cannot both pass.
 * Generated tokens are random and need no queue.
 */
export const queueTokenWrite = withTokenLock;
