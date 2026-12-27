import type { ConfigExportSection, ExperimentConfig, ModelInstance, ProviderConnection, RouterConfig, SpendGroupConfig } from '@routerly/shared';
import { ROUTER_ABSENT, ROUTER_NO_CLEAR, ROUTER_PUT_FIELDS, PROFILE_PATCH_FIELDS } from '../audit/revert.js';
import type { AnyProfileKey } from './document.js';

/**
 * Through which route each exported field reaches the instance on import (ROUT-1318, used by ROUT-1319). Typed on
 * `keyof` like the export tables: a field added in `shared` breaks tsc until somebody decides its route. Decided by
 * reading each route's schema, and checked against the real routes field by field in routes-map.test.ts.
 *
 * `id`: kept by the creation route in import context (ROUT-1316). `post`: the creation body. `patch`/`put`: only the
 * update route takes it. `profiles`: `PUT /api/routers/:id/profiles`. `tokens`: the creation body for a new element,
 * the token routes for an existing one. `state`: `POST /api/models/state`. `none`: no route writes it.
 */
export type RouterStep = 'id' | 'post' | 'put' | 'profiles' | 'tokens' | 'none';
export type Step = 'id' | 'post' | 'patch' | 'none';

export const CONNECTION_IMPORT_STEPS: Record<keyof ProviderConnection, Step> = {
  // The connection POST keeps the id in import context (ROUT-1319).
  id: 'id', providerId: 'post', providerName: 'post', label: 'post', endpoint: 'post', enabled: 'post', privacy: 'post',
  catalogSync: 'post', quota: 'post', quotaBased: 'post', quotaCost: 'post', credentials: 'post',
  catalogSeen: 'none',
};

export const MODEL_IMPORT_STEPS: Record<keyof ModelInstance, Step | 'state'> = {
  id: 'id', connectionId: 'post', upstreamModelId: 'post', cost: 'post', contextWindow: 'post', timeout: 'post',
  limits: 'post', privacy: 'post', capabilities: 'post',
  enabled: 'state',
  fieldOverrides: 'none', catalogDefaults: 'none', source: 'none',
  conformance: 'none', isNew: 'none', detectedDefaults: 'none', unavailable: 'none', unavailableBy: 'none', autoDisabled: 'none',
};

export const SPEND_GROUP_IMPORT_STEPS: Record<keyof SpendGroupConfig, Step> = {
  id: 'id', name: 'post', description: 'post', parentId: 'post', routerIds: 'post', limits: 'post',
  createdAt: 'none',
};

export const PROFILE_IMPORT_STEPS: Record<AnyProfileKey, Step> = {
  id: 'id', kind: 'post', label: 'post', policies: 'post', selector: 'post', fallbackStrategy: 'post', callConfig: 'post',
  privacyRequirements: 'post', rankingAlgorithm: 'post', rankingDecision: 'post', optimizers: 'post', guardrails: 'post',
  pii: 'post',
  traceContent: 'patch',
  baseId: 'none', version: 'none', builtin: 'none',
};

export const ROUTER_IMPORT_STEPS: Record<keyof RouterConfig, RouterStep> = {
  id: 'id', slug: 'post', name: 'post', kind: 'post', candidates: 'post', routingModelId: 'post', autoRouting: 'post',
  fallbackRoutingModelIds: 'post', policies: 'post', rankingAlgorithm: 'post', rankingDecision: 'post', models: 'post',
  timeoutMs: 'post', guardrails: 'post', pii: 'post', optimizers: 'post', optimizersEnabled: 'post',
  securityEnabled: 'post', forwardUnreadableRequests: 'post', compactor: 'post', rewrite: 'post', auxiliaryRequests: 'post', reasoningOutput: 'post', callConfig: 'post',
  privacyRequirements: 'post', quotaPriority: 'post', quotaLastResort: 'post', quotaConsumptionAlert: 'post',
  usageAlerts: 'post', inhibitCacheRewrites: 'post', inhibitCostlierModels: 'post',
  notifications: 'put', traceContent: 'put', moderationFallback: 'put', keepModelInToolLoop: 'put', exceptions: 'put',
  routingProfileId: 'profiles', optimizerProfileId: 'profiles', securityProfileId: 'profiles',
  tokens: 'tokens',
  description: 'none', profileId: 'none',
  members: 'none', playgroundPresets: 'none', effectiveRouting: 'none', routingWarnings: 'none', revision: 'none',
};

export const EXPERIMENT_IMPORT_STEPS: Record<keyof ExperimentConfig, Step | 'tokens'> = {
  id: 'id', name: 'post', description: 'post', rotation: 'post', stickyKey: 'post', variants: 'post', judge: 'post',
  minSamplesPerVariant: 'post',
  tokens: 'tokens',
  judgeScores: 'none', createdAt: 'none',
};

export const IMPORT_STEPS: Record<ConfigExportSection, Record<string, string>> = {
  connections: CONNECTION_IMPORT_STEPS,
  models: MODEL_IMPORT_STEPS,
  spendGroups: SPEND_GROUP_IMPORT_STEPS,
  profiles: PROFILE_IMPORT_STEPS,
  routers: ROUTER_IMPORT_STEPS,
  experiments: EXPERIMENT_IMPORT_STEPS,
};

/** Exported fields no route writes: the preview notes them `not_importable` when the file has a value. */
export const NOT_IMPORTABLE_REASON: Partial<Record<ConfigExportSection, Record<string, string>>> = {
  routers: {
    description: 'no route writes a router description',
    profileId: 'deprecated: migrated to routingProfileId at startup',
  },
  models: {
    fieldOverrides: 'set by the route from the capabilities, not taken from the body',
    catalogDefaults: 'written by the catalog sync only',
    source: 'written by the catalog sync only',
  },
  profiles: {
    baseId: 'set only when a profile is cloned from another',
  },
};

/** Fields of `element` the import cannot write, in file order. */
export function notImportableFields(section: ConfigExportSection, element: Record<string, unknown>): string[] {
  const reasons = NOT_IMPORTABLE_REASON[section] ?? {};
  return Object.keys(element).filter(k => k in reasons && element[k] !== undefined);
}

/**
 * What replacing an existing element writes (ROUT-1320). `NOT_UPDATABLE`: fields only the creation route takes (an
 * existing element keeps them). `CLEAR_VALUE`: what an update sends for a field the file lacks and the instance has,
 * `null` or the empty value the route reads as "none"; a field not listed cannot be emptied by its update route and is
 * left as it is (`not_clearable`). Routers reuse the tables of the undo (`audit/revert.ts`): one decision, not two.
 * replace.test.ts sends each entry to the real route, so this table cannot age unnoticed.
 */
export const NOT_UPDATABLE: Partial<Record<ConfigExportSection, string[]>> = { routers: ['slug'], profiles: ['kind'] };

export const CLEAR_VALUE: Record<Exclude<ConfigExportSection, 'routers'>, Record<string, unknown>> = {
  connections: { privacy: null, quota: null, quotaBased: null, quotaCost: null },
  models: { privacy: null, capabilities: null, limits: [] },
  spendGroups: { description: '', parentId: null, routerIds: [], limits: [] },
  profiles: { rankingAlgorithm: null, rankingDecision: null, traceContent: false, fallbackStrategy: null, callConfig: null, privacyRequirements: null },
  experiments: {},
};

/** Whether the update route of `section` takes `field` (the preview lists a field the creation route alone writes too). */
export function updatable(section: ConfigExportSection, field: string): boolean {
  if (NOT_UPDATABLE[section]?.includes(field)) return false;
  if (section === 'routers') return ROUTER_PUT_FIELDS.has(field);
  if (section === 'profiles') return PROFILE_PATCH_FIELDS.has(field);
  return true;
}

/** The value that empties `field` on update, `undefined` when the route cannot. */
export function clearValue(section: ConfigExportSection, field: string): { value: unknown } | undefined {
  if (section === 'routers') return ROUTER_NO_CLEAR.has(field) ? undefined : { value: field in ROUTER_ABSENT ? ROUTER_ABSENT[field] : null };
  const table = CLEAR_VALUE[section];
  return field in table ? { value: table[field] } : undefined;
}
