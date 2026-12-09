import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { DEFAULT_ROUTER_TIMEOUT_MS, type OptimizerProfile, type RouterConfig, type RoutingProfile, type SecurityProfile, type Settings } from '@routerly/shared';
import { logAudit } from './logger.js';
import { currentRevert } from '../mcp/management-client.js';

/** One changed top-level field. `redacted` entries name the field and carry no values. */
export interface FieldChange { field: string; before?: unknown; after?: unknown; redacted?: true }

/**
 * Allowlist, never a denylist: `safe` records before/after, `name` records only that the
 * field changed, `excluded` records nothing. A `Record<keyof T, ...>` makes tsc reject a
 * field added to the type without a decision; a key unknown at runtime is treated as `name`.
 */
export type FieldClass = 'safe' | 'name' | 'excluded';

export const ROUTER_CHANGE_FIELDS: Record<keyof RouterConfig, FieldClass> = {
  id: 'excluded', slug: 'excluded', tokens: 'excluded', members: 'excluded', playgroundPresets: 'excluded',
  effectiveRouting: 'excluded', routingWarnings: 'excluded', revision: 'excluded',
  name: 'safe', description: 'safe', kind: 'safe', candidates: 'safe', routingModelId: 'safe', autoRouting: 'safe',
  fallbackRoutingModelIds: 'safe', policies: 'safe', rankingAlgorithm: 'safe', rankingDecision: 'safe', models: 'safe',
  timeoutMs: 'safe', guardrails: 'safe', pii: 'safe', notifications: 'safe', routingProfileId: 'safe',
  optimizerProfileId: 'safe', securityProfileId: 'safe', securityEnabled: 'safe', profileId: 'safe',
  optimizersEnabled: 'safe', optimizers: 'safe', compactor: 'safe', rewrite: 'safe', traceContent: 'safe', reasoningOutput: 'safe',
  moderationFallback: 'safe', quotaPriority: 'safe', quotaLastResort: 'safe', quotaConsumptionAlert: 'safe', usageAlerts: 'safe',
  keepModelInToolLoop: 'safe', auxiliaryRequests: 'safe', inhibitCacheRewrites: 'safe', inhibitCostlierModels: 'safe', callConfig: 'safe',
  privacyRequirements: 'safe', exceptions: 'safe',
};

type AnyProfileKey = keyof RoutingProfile | keyof OptimizerProfile | keyof SecurityProfile;
export const PROFILE_CHANGE_FIELDS: Record<AnyProfileKey, FieldClass> = {
  id: 'excluded', version: 'excluded', builtin: 'excluded', baseId: 'excluded', kind: 'excluded',
  label: 'safe', policies: 'safe', selector: 'safe', fallbackStrategy: 'safe', callConfig: 'safe',
  privacyRequirements: 'safe', rankingAlgorithm: 'safe', rankingDecision: 'safe', traceContent: 'safe',
  optimizers: 'safe', guardrails: 'safe', pii: 'safe',
};

export const SETTINGS_CHANGE_FIELDS: Record<keyof Settings, FieldClass> = {
  localLoginRecoveredAt: 'excluded',
  notifications: 'name', integrations: 'name', prometheusAuthToken: 'name', sso: 'name',
  port: 'safe', host: 'safe', dashboardEnabled: 'safe', logLevel: 'safe', publicUrl: 'safe', channel: 'safe',
  metricsEnabled: 'safe', telemetry: 'safe', requireMfa: 'safe', defaultLanguage: 'safe', providerRepos: 'safe',
  usageRetention: 'safe', traceContentRetentionHours: 'safe', localLogin: 'safe',
};

/** JSON round trip so a missing key and `undefined` compare equal; absent values become null. */
const norm = (v: unknown): unknown => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

/** Value a missing field has in effect; routes write these on every save, so null -> default is not a change. */
const ABSENT_AS: Record<string, unknown> = { autoRouting: true, timeoutMs: DEFAULT_ROUTER_TIMEOUT_MS };
/** Missing, false and an empty list all mean "off": a form that sends `false` for an unset switch changed nothing. */
const isOff = (v: unknown): boolean => v === null || v === false || (Array.isArray(v) && v.length === 0);

/**
 * A router's profile fields have two empty states: missing is its own settings ('custom', as the dashboard reads it),
 * null is no profile at all (optimizer, security). Recorded apart, so a change between them can be listed and undone.
 */
const PROFILE_ID_FIELDS = new Set(['routingProfileId', 'optimizerProfileId', 'securityProfileId']);
const valueOf = (o: Record<string, unknown>, field: string): unknown =>
  o[field] === undefined && PROFILE_ID_FIELDS.has(field) ? 'custom' : norm(o[field]);

/** Top-level diff of two objects, restricted by the allowlist. Empty when nothing recordable changed. */
export function diffConfig(before: object, after: object, fields: Record<string, FieldClass>): FieldChange[] {
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  const out: FieldChange[] = [];
  for (const field of new Set([...Object.keys(b), ...Object.keys(a)])) {
    const cls = fields[field] ?? 'name';
    if (cls === 'excluded') continue;
    const bv = valueOf(b, field);
    const av = valueOf(a, field);
    if (isDeepStrictEqual(bv, av) || (isOff(bv) && isOff(av) && !(field in ABSENT_AS))) continue;
    if (field in ABSENT_AS && isDeepStrictEqual(bv ?? ABSENT_AS[field], av ?? ABSENT_AS[field])) continue;
    out.push(cls === 'name' ? { field, redacted: true } : { field, before: bv, after: av });
  }
  return out;
}

/** A field whose stored value is no longer the one an undo expects (ROUT-1205). */
export interface ConfigConflict { field: string; expected: unknown; current: unknown }

/** Fields of `current` that no longer hold the value in `expect`, with the same equivalences as the change diff. */
export function expectedMismatch(current: object, expect: Record<string, unknown>, fields: Record<string, FieldClass>): ConfigConflict[] {
  return diffConfig(current, { ...current, ...expect }, fields).map((d) => ({ field: d.field, expected: d.after ?? null, current: d.before ?? null }));
}

/**
 * Inside the write of an undo: the 409 body when `current` no longer holds what the undone entry left,
 * otherwise undefined. A normal request (no undo in progress) is never refused here.
 */
export function revertConflictBody(current: object | undefined, fields: Record<string, FieldClass>): { error: 'config_change_conflict'; message: string; fields: ConfigConflict[] } | undefined {
  const rev = currentRevert();
  if (!rev) return undefined;
  const conflicts = current ? expectedMismatch(current, rev.expect, fields) : [{ field: '*', expected: null, current: null }];
  return conflicts.length ? { error: 'config_change_conflict', message: 'The configuration changed after this entry; undo it from the current state instead', fields: conflicts } : undefined;
}

/** How the caller authenticated; never the token value. Set by the auth middleware. */
export interface AuthVia { via: 'session' | 'api_token' | 'mcp'; tokenId?: string }

/**
 * Records a successful configuration write. `changes` empty means nothing changed: the entry
 * is still written (the save happened) but carries no `changes`, and no id is returned.
 */
export async function recordChange(
  req: FastifyRequest,
  action: string,
  details: Record<string, unknown>,
  changes: FieldChange[],
): Promise<string | undefined> {
  const via = (req as FastifyRequest & { authVia?: AuthVia }).authVia ?? { via: 'session' as const };
  const id = await logAudit({
    userId: req.dashUser?.id ?? 'unknown',
    email: req.dashUser?.email ?? 'unknown',
    endpoint: `${req.method} ${req.url}`,
    action,
    result: 'success',
    details: { ...details, ...(currentRevert() ? { revertOf: currentRevert()!.revertOf } : {}), via: via.via, ...(via.tokenId ? { tokenId: via.tokenId } : {}), ...(changes.length ? { changes } : {}) },
  });
  return changes.length ? id : undefined;
}
