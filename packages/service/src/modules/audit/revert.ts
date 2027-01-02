import { DEFAULT_ROUTER_TIMEOUT_MS, type Permission } from '@routerly/shared';
import type { AuditEntry } from './logger.js';
import { PROFILE_CHANGE_FIELDS, ROUTER_CHANGE_FIELDS, SETTINGS_CHANGE_FIELDS, type FieldChange, type FieldClass } from './config-changes.js';

/**
 * Turns an audit entry with `changes` into the request that puts the `before` values back (ROUT-1205).
 * The request goes to the route that made the change, so validation, scope and permissions are that route's.
 */
export interface RevertPlan {
  method: 'PUT' | 'PATCH';
  url: string;
  body: Record<string, unknown>;
  /** The value each reverted field must still hold (the entry's `after`). */
  expect: Record<string, unknown>;
  fieldClasses: Record<string, FieldClass>;
  /** Which stored object the pre-check reads. */
  target: { kind: 'router' | 'profile' | 'settings'; id?: string };
  reverted: string[];
  skipped: { field: string; reason: 'redacted' | 'not_revertible' }[];
}

export type RevertRefusal = { status: 422; body: { error: 'config_change_not_revertible'; message: string } };

const refuse = (message: string): RevertRefusal => ({ status: 422, body: { error: 'config_change_not_revertible', message } });

/**
 * True when the object the entry changed is gone: its route answers 404 with its own code (`<kind>_not_found`),
 * or with the old `Not found` that the router PUT still writes. A 404 for another object is not a conflict.
 */
export const targetGone = (kind: string, status: number, error: unknown) => status === 404 && (error === 'Not found' || error === `${kind}_not_found`);

/** Fields the router PUT takes, and what an absent `before` means for each (the PUT omits or clears the rest). */
export const ROUTER_PUT_FIELDS = new Set(['name', 'routingModelId', 'autoRouting', 'fallbackRoutingModelIds', 'policies', 'models', 'timeoutMs', 'guardrails', 'pii', 'optimizers', 'optimizersEnabled', 'securityEnabled', 'forwardUnreadableRequests', 'compactor', 'rewrite', 'callConfig', 'privacyRequirements', 'notifications', 'traceContent', 'moderationFallback', 'quotaPriority', 'quotaLastResort', 'quotaConsumptionAlert', 'usageAlerts', 'keepModelInToolLoop', 'reasoningOutput', 'auxiliaryRequests', 'inhibitCacheRewrites', 'inhibitCostlierModels', 'kind', 'candidates', 'rankingAlgorithm', 'rankingDecision', 'exceptions']);
export const ROUTER_ABSENT: Record<string, unknown> = { autoRouting: true, timeoutMs: DEFAULT_ROUTER_TIMEOUT_MS, securityEnabled: false, forwardUnreadableRequests: false, optimizersEnabled: false, inhibitCacheRewrites: false, inhibitCostlierModels: false, kind: 'router', exceptions: [] };
/** Fields the route cannot be told to clear: left out when there is nothing to put back. */
export const ROUTER_NO_CLEAR = new Set(['name', 'models', 'candidates']);
const ASSIGN_FIELD: Record<string, 'routing' | 'optimizer' | 'security'> = { routingProfileId: 'routing', optimizerProfileId: 'optimizer', securityProfileId: 'security' };
export const PROFILE_PATCH_FIELDS = new Set(['label', 'policies', 'selector', 'fallbackStrategy', 'callConfig', 'privacyRequirements', 'rankingAlgorithm', 'rankingDecision', 'traceContent', 'optimizers', 'guardrails', 'pii']);
const SETTINGS_PUT_FIELDS = new Set(['port', 'host', 'metricsEnabled', 'logLevel', 'dashboardEnabled', 'publicUrl', 'channel', 'requireMfa', 'providerRepos', 'usageRetention', 'traceContentRetentionHours', 'defaultLanguage', 'telemetry']);

/** Settings whose PUT rejects null (required or validated): a first-time value cannot be put back to absent. */
const SETTINGS_NO_CLEAR = new Set(['port', 'host', 'dashboardEnabled', 'logLevel', 'channel']);

export function planRevert(entry: AuditEntry): RevertPlan | RevertRefusal {
  const changes = entry.details?.['changes'];
  if (entry.result !== 'success' || !Array.isArray(changes) || changes.length === 0) return refuse('This entry did not record a configuration change');
  const id = entry.details?.['id'];
  let kind: RevertPlan['target']['kind'];
  let supported: (field: string) => boolean;
  let classes: Record<string, FieldClass>;
  let method: RevertPlan['method'] = 'PUT';
  let url: string;
  switch (entry.action) {
    case 'router:update':
    case 'router:profiles:update':
      if (typeof id !== 'string') return refuse('The entry names no router');
      kind = 'router'; classes = ROUTER_CHANGE_FIELDS;
      if (entry.action === 'router:update') { supported = (f) => ROUTER_PUT_FIELDS.has(f); url = `/api/routers/${encodeURIComponent(id)}`; }
      else { supported = (f) => f in ASSIGN_FIELD; url = `/api/routers/${encodeURIComponent(id)}/profiles`; }
      break;
    case 'profile:update':
      if (typeof id !== 'string') return refuse('The entry names no profile');
      kind = 'profile'; classes = PROFILE_CHANGE_FIELDS; supported = (f) => PROFILE_PATCH_FIELDS.has(f);
      method = 'PATCH'; url = `/api/profiles/${encodeURIComponent(id)}`;
      break;
    case 'settings:update':
      kind = 'settings'; classes = SETTINGS_CHANGE_FIELDS; supported = (f) => SETTINGS_PUT_FIELDS.has(f); url = '/api/settings';
      break;
    default:
      return refuse(`Entries of type ${entry.action} cannot be undone`);
  }
  const body: Record<string, unknown> = {};
  const expect: Record<string, unknown> = {};
  const reverted: string[] = [];
  const skipped: RevertPlan['skipped'] = [];
  for (const c of changes as FieldChange[]) {
    if (c.redacted) { skipped.push({ field: c.field, reason: 'redacted' }); continue; }
    if (!supported(c.field)) { skipped.push({ field: c.field, reason: 'not_revertible' }); continue; }
    const before = c.before ?? null;
    // 'custom' is the router's own settings; null is no profile, except for routing, which has no such state (entries before ROUT-1236).
    if (entry.action === 'router:profiles:update') body[ASSIGN_FIELD[c.field]!] = before === 'custom' || (before === null && c.field === 'routingProfileId') ? { mode: 'custom' } : before;
    else if (before === null && entry.action === 'router:update') {
      if (ROUTER_NO_CLEAR.has(c.field)) { skipped.push({ field: c.field, reason: 'not_revertible' }); continue; }
      body[c.field] = c.field in ROUTER_ABSENT ? ROUTER_ABSENT[c.field] : null;
    } else {
      if (before === null && entry.action === 'settings:update' && SETTINGS_NO_CLEAR.has(c.field)) { skipped.push({ field: c.field, reason: 'not_revertible' }); continue; }
      // The profile PATCH rejects null for traceContent; absent means off.
      body[c.field] = before === null && entry.action === 'profile:update' && c.field === 'traceContent' ? false : before;
    }
    expect[c.field] = c.after ?? (c.field === 'routingProfileId' ? 'custom' : null);
    reverted.push(c.field);
  }
  if (!reverted.length) return refuse('Every changed field is redacted or cannot be undone');
  return { method, url, body, expect, fieldClasses: classes, target: { kind, ...(typeof id === 'string' ? { id } : {}) }, reverted, skipped };
}

const OPTIMIZER_FIELDS = new Set(['optimizers', 'optimizersEnabled', 'compactor', 'rewrite', 'inhibitCacheRewrites']);

/**
 * The permissions the write route of `plan` asks for the reverted fields (ROUT-1234). The routes stay the authority;
 * this mirrors them so a client knows before trying, and api.revert.test.ts checks each field against the real route.
 * trace:capture is listed whenever traceContent / traceContentRetentionHours is reverted (the route asks only when the
 * value differs, which a revert always does for a recorded change).
 */
export function revertRequirements(plan: RevertPlan): Permission[] {
  const need = new Set<Permission>([plan.target.kind === 'router' ? 'router:write' : plan.target.kind === 'profile' ? 'profiles:manage' : 'settings:write']);
  for (const f of plan.reverted) {
    if (plan.target.kind === 'router' && !plan.url.endsWith('/profiles')) {
      if (OPTIMIZER_FIELDS.has(f)) need.add('optimizers:manage');
      if (f === 'notifications') need.add('notification:write');
    }
    if (f === 'traceContent' || f === 'traceContentRetentionHours') need.add('trace:capture');
  }
  return [...need];
}
