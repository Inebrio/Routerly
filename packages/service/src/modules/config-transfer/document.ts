import type {
  ConfigExportDocument, ConfigExportSecretPayload, ConfigExportSection, ExperimentConfig, ExportedToken, ModelInstance,
  Profile, ProviderConnection, RouterConfig, RouterToken, SpendGroupConfig,
} from '@routerly/shared';
import { CREDENTIAL_PLAIN_TO_ENC, SAFE_CRED_FIELDS } from '../api/connections.js';
import { decryptCredential } from '../../lib/crypto-cred.js';

/**
 * What a configuration export carries (ROUT-1308). Every table is typed on `keyof` like ROUTER_CHANGE_FIELDS, so a new
 * field in `shared` breaks tsc until somebody decides whether it travels. `export` = in clear, `secret` = only inside
 * the encrypted block and only when asked for, `skip` = derived, runtime or per-instance state that never travels.
 */
export type FieldUse = 'export' | 'secret' | 'skip';

export const CONNECTION_EXPORT_FIELDS: Record<keyof ProviderConnection, FieldUse> = {
  id: 'export', providerId: 'export', providerName: 'export', label: 'export', endpoint: 'export', enabled: 'export',
  privacy: 'export', catalogSync: 'export', quota: 'export', quotaBased: 'export', quotaCost: 'export',
  credentials: 'secret', catalogSeen: 'skip',
};

export const MODEL_EXPORT_FIELDS: Record<keyof ModelInstance, FieldUse> = {
  id: 'export', connectionId: 'export', upstreamModelId: 'export', cost: 'export', contextWindow: 'export',
  timeout: 'export', limits: 'export', capabilities: 'export', fieldOverrides: 'export', privacy: 'export', enabled: 'export',
  catalogDefaults: 'export', source: 'export',
  conformance: 'skip', isNew: 'skip', unavailable: 'skip', unavailableBy: 'skip', autoDisabled: 'skip',
  // Read from the server it runs against: the target installation probes it again (ROUT-1322).
  detectedDefaults: 'skip',
};

export const SPEND_GROUP_EXPORT_FIELDS: Record<keyof SpendGroupConfig, FieldUse> = {
  id: 'export', name: 'export', description: 'export', parentId: 'export', routerIds: 'export', limits: 'export',
  createdAt: 'skip',
};

export type AnyProfileKey = keyof Profile | keyof Extract<Profile, { kind: 'routing' }> | keyof Extract<Profile, { kind: 'optimizer' }> | keyof Extract<Profile, { kind: 'security' }>;
export const PROFILE_EXPORT_FIELDS: Record<AnyProfileKey, FieldUse> = {
  id: 'export', kind: 'export', label: 'export', baseId: 'export', policies: 'export', selector: 'export',
  fallbackStrategy: 'export', callConfig: 'export', privacyRequirements: 'export', rankingAlgorithm: 'export',
  rankingDecision: 'export', traceContent: 'export', optimizers: 'export', guardrails: 'export', pii: 'export',
  version: 'skip', builtin: 'skip',
};

export const ROUTER_EXPORT_FIELDS: Record<keyof RouterConfig, FieldUse> = {
  id: 'export', slug: 'export', name: 'export', description: 'export', kind: 'export', candidates: 'export',
  routingModelId: 'export', autoRouting: 'export', fallbackRoutingModelIds: 'export', policies: 'export',
  rankingAlgorithm: 'export', rankingDecision: 'export', models: 'export', timeoutMs: 'export', guardrails: 'export',
  pii: 'export', notifications: 'export', routingProfileId: 'export', optimizerProfileId: 'export',
  securityProfileId: 'export', securityEnabled: 'export', forwardUnreadableRequests: 'export', profileId: 'export', optimizersEnabled: 'export',
  optimizers: 'export', compactor: 'export', rewrite: 'export', traceContent: 'export', reasoningOutput: 'export', moderationFallback: 'export',
  quotaPriority: 'export', quotaLastResort: 'export', quotaConsumptionAlert: 'export', usageAlerts: 'export',
  keepModelInToolLoop: 'export', auxiliaryRequests: 'export', inhibitCacheRewrites: 'export',
  inhibitCostlierModels: 'export', callConfig: 'export', privacyRequirements: 'export', exceptions: 'export',
  tokens: 'secret',
  members: 'skip', playgroundPresets: 'skip', effectiveRouting: 'skip', routingWarnings: 'skip', revision: 'skip',
};

export const EXPERIMENT_EXPORT_FIELDS: Record<keyof ExperimentConfig, FieldUse> = {
  id: 'export', name: 'export', description: 'export', rotation: 'export', stickyKey: 'export', variants: 'export',
  judge: 'export', minSamplesPerVariant: 'export',
  tokens: 'secret',
  judgeScores: 'skip', createdAt: 'skip',
};

export const TOKEN_EXPORT_FIELDS: Record<keyof RouterToken, FieldUse> = {
  id: 'export', token: 'export', tokenSnippet: 'export', createdAt: 'export', expiresAt: 'export', models: 'export',
  labels: 'export', scopes: 'export', tags: 'export',
  lastUsedAt: 'skip', revision: 'skip',
  userId: 'skip', // accounts do not travel between installations
};

/**
 * Credential fields that travel in clear: the public ones of the connection API without `awsAccessKeyId`, which
 * identifies an AWS key pair and so stays with the secrets.
 */
export const EXPORT_PUBLIC_CRED_FIELDS: readonly string[] = SAFE_CRED_FIELDS.filter(f => f !== 'awsAccessKeyId');

/** Credentials stored encrypted with the instance key, exported decrypted under their `POST /api/connections` input name. */
const ENC_TO_PLAIN: Record<string, string> = Object.fromEntries(
  Object.values(CREDENTIAL_PLAIN_TO_ENC).flat().map(([plain, enc]) => [enc, plain]),
);

/** A connection whose stored credential this instance cannot decrypt (secret changed since it was saved). */
export class CredentialUnreadableError extends Error {
  constructor(public readonly connectionId: string) { super('credential_unreadable'); }
}

function pick<T extends object>(obj: T, fields: Record<string, FieldUse>): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, use] of Object.entries(fields)) {
    const v = (obj as Record<string, unknown>)[k];
    if (use === 'export' && v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

export interface ExportState {
  connections?: ProviderConnection[];
  instances?: ModelInstance[];
  spendGroups?: SpendGroupConfig[];
  profiles?: Profile[];
  routers?: RouterConfig[];
  experiments?: ExperimentConfig[];
}

/** Whether the caller may reach a router: `inRouterScope` of api.ts, bound to the request. */
export type RouterScope = (routerId: string) => boolean;
/** An experiment's tokens reach every variant's router, so they need all of them in scope. */
const experimentInScope = (inScope: RouterScope, e: ExperimentConfig) => e.variants.every(v => inScope(v.routerId));

function publicConnection(c: ProviderConnection): Partial<ProviderConnection> {
  const out = pick(c, CONNECTION_EXPORT_FIELDS);
  const creds: Record<string, unknown> = {};
  for (const f of EXPORT_PUBLIC_CRED_FIELDS) if (c.credentials?.[f] !== undefined) creds[f] = c.credentials[f];
  return Object.keys(creds).length > 0 ? { ...out, credentials: creds } : out;
}

/** Where each section lives on the instance (`models` are the stored `instances`). */
export const STATE_KEY = {
  connections: 'connections', models: 'instances', spendGroups: 'spendGroups', profiles: 'profiles', routers: 'routers', experiments: 'experiments',
} as const satisfies Record<ConfigExportSection, keyof ExportState>;

/** The export table of each section: what travels, and the field classes of the import preview's comparison. */
export const SECTION_EXPORT_FIELDS: Record<ConfigExportSection, Record<string, FieldUse>> = {
  connections: CONNECTION_EXPORT_FIELDS, models: MODEL_EXPORT_FIELDS, spendGroups: SPEND_GROUP_EXPORT_FIELDS,
  profiles: PROFILE_EXPORT_FIELDS, routers: ROUTER_EXPORT_FIELDS, experiments: EXPERIMENT_EXPORT_FIELDS,
};

/** One stored entry as the export file carries it in clear (connections with their public credentials only). */
export function projectEntry(section: ConfigExportSection, entry: object): Record<string, unknown> {
  return section === 'connections'
    ? publicConnection(entry as ProviderConnection) as Record<string, unknown>
    : pick(entry, SECTION_EXPORT_FIELDS[section]) as Record<string, unknown>;
}

/** Stored entries of a section that travel: built-in presets are code on every instance, only the operator's own profiles. */
export function sectionEntries(state: ExportState, section: ConfigExportSection): Array<{ id: string }> {
  const list = (state[STATE_KEY[section]] ?? []) as Array<{ id: string; builtin?: boolean }>;
  return section === 'profiles' ? list.filter(p => !p.builtin) : list;
}

/** The clear-text sections. Routers outside the caller's scope are left out; the rest mirrors what the GET routes show. */
export function buildSections(state: ExportState, sections: readonly ConfigExportSection[], inScope: RouterScope): Partial<ConfigExportDocument> {
  return Object.fromEntries(sections.map(s => [s, sectionEntries(state, s)
    .filter(e => s !== 'routers' || inScope(e.id))
    .map(e => projectEntry(s, e))])) as Partial<ConfigExportDocument>;
}

const exportedTokens = (tokens: RouterToken[] | undefined): ExportedToken[] =>
  (tokens ?? []).map(t => pick(t, TOKEN_EXPORT_FIELDS) as ExportedToken);

/** A connection's secret credentials in `POST /api/connections` input form, decrypted; `CredentialUnreadableError` if it cannot be. */
export function secretCredentials(c: ProviderConnection): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(c.credentials ?? {})) {
    if (EXPORT_PUBLIC_CRED_FIELDS.includes(k) || v === undefined) continue;
    const plainName = ENC_TO_PLAIN[k];
    if (plainName && typeof v === 'string') {
      try {
        out[plainName] = decryptCredential(v);
      } catch {
        throw new CredentialUnreadableError(c.id);
      }
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** The payload of the encrypted block: only what was asked for, only of the selected sections and of routers in scope. */
export function buildSecretPayload(
  state: ExportState,
  sections: readonly ConfigExportSection[],
  want: { tokens: boolean; credentials: boolean },
  inScope: RouterScope,
): ConfigExportSecretPayload {
  const out: ConfigExportSecretPayload = {};
  if (want.tokens && sections.includes('routers')) {
    out.routerTokens = Object.fromEntries((state.routers ?? []).filter(r => inScope(r.id)).map(r => [r.id, exportedTokens(r.tokens)]));
  }
  if (want.tokens && sections.includes('experiments')) {
    out.experimentTokens = Object.fromEntries((state.experiments ?? []).filter(e => experimentInScope(inScope, e)).map(e => [e.id, exportedTokens(e.tokens)]));
  }
  if (want.credentials && sections.includes('connections')) {
    out.connectionCredentials = Object.fromEntries(
      (state.connections ?? []).map(c => [c.id, secretCredentials(c)] as const).filter(([, creds]) => Object.keys(creds).length > 0),
    );
  }
  return out;
}
