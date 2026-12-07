import { DEFAULT_ROUTER_TIMEOUT_MS } from '@routerly/shared';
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

/** Fields the router PUT takes, and what an absent `before` means for each (the PUT omits or clears the rest). */
const ROUTER_PUT_FIELDS = new Set(['name', 'routingModelId', 'autoRouting', 'fallbackRoutingModelIds', 'policies', 'models', 'timeoutMs', 'guardrails', 'pii', 'optimizers', 'optimizersEnabled', 'securityEnabled', 'compactor', 'rewrite', 'callConfig', 'privacyRequirements', 'notifications', 'traceContent', 'moderationFallback', 'quotaPriority', 'quotaLastResort', 'quotaConsumptionAlert', 'keepModelInToolLoop', 'auxiliaryRequests', 'inhibitCacheRewrites', 'inhibitCostlierModels', 'kind', 'candidates', 'rankingAlgorithm', 'rankingDecision', 'exceptions']);
const ROUTER_ABSENT: Record<string, unknown> = { autoRouting: true, timeoutMs: DEFAULT_ROUTER_TIMEOUT_MS, securityEnabled: false, optimizersEnabled: false, inhibitCacheRewrites: false, inhibitCostlierModels: false, kind: 'router', exceptions: [] };
/** Fields the route cannot be told to clear: left out when there is nothing to put back. */
const ROUTER_NO_CLEAR = new Set(['name', 'models', 'candidates']);
const ASSIGN_FIELD: Record<string, 'routing' | 'optimizer' | 'security'> = { routingProfileId: 'routing', optimizerProfileId: 'optimizer', securityProfileId: 'security' };
const PROFILE_PATCH_FIELDS = new Set(['label', 'policies', 'selector', 'fallbackStrategy', 'callConfig', 'privacyRequirements', 'rankingAlgorithm', 'rankingDecision', 'traceContent', 'optimizers', 'guardrails', 'pii']);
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
    if (entry.action === 'router:profiles:update') body[ASSIGN_FIELD[c.field]!] = before ?? { mode: 'custom' };
    else if (before === null && entry.action === 'router:update') {
      if (ROUTER_NO_CLEAR.has(c.field)) { skipped.push({ field: c.field, reason: 'not_revertible' }); continue; }
      body[c.field] = c.field in ROUTER_ABSENT ? ROUTER_ABSENT[c.field] : null;
    } else {
      if (before === null && entry.action === 'settings:update' && SETTINGS_NO_CLEAR.has(c.field)) { skipped.push({ field: c.field, reason: 'not_revertible' }); continue; }
      body[c.field] = before;
    }
    expect[c.field] = c.after ?? null;
    reverted.push(c.field);
  }
  if (!reverted.length) return refuse('Every changed field is redacted or cannot be undone');
  return { method, url, body, expect, fieldClasses: classes, target: { kind, ...(typeof id === 'string' ? { id } : {}) }, reverted, skipped };
}
