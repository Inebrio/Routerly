import { v4 as uuidv4 } from 'uuid';
import { PASSTHROUGH_MODEL_ID, sameNameScope, type RouterConfig, type RouterKind } from '@routerly/shared';
import { ConfigUpdateAbort } from '../config/loader.js';
import { generateRouterToken } from '../tokens/router-token.js';

/**
 * True when another router of the same name scope already has `name` (trim and case-insensitive).
 * The one rule behind creation, edit and copy; `exceptId` leaves out the router being edited.
 */
export function routerNameTaken(routers: readonly RouterConfig[], name: string, kind: RouterKind | undefined, exceptId?: string): boolean {
  const wanted = name.trim().toLowerCase();
  return routers.some(p => (exceptId === undefined || p.id !== exceptId) && sameNameScope(kind, p.kind) && p.name.trim().toLowerCase() === wanted);
}

/** The 409 of a router name already in use, in the error contract (`{ error, message, fields }`). */
export function nameTakenAbort(name: string): ConfigUpdateAbort {
  const message = `A router named "${name}" already exists`;
  return new ConfigUpdateAbort(409, { error: 'router_name_taken', message, fields: [{ path: 'name', message }] });
}

/**
 * What a copy does with each field of a router. A field added to `RouterConfig` fails to compile
 * here until it is classified: `copied` fields are deep-copied as stored (nothing is defaulted, nothing
 * switched on), `new` fields are built for the copy, `excluded` ones are derived on read or belong to the source only.
 */
const COPY_RULE: Record<keyof RouterConfig, 'new' | 'excluded' | 'copied'> = {
  id: 'new', name: 'new', slug: 'new', tokens: 'new', members: 'new',
  revision: 'excluded', effectiveRouting: 'excluded', routingWarnings: 'excluded',
  description: 'copied', kind: 'copied', candidates: 'copied', routingModelId: 'copied', autoRouting: 'copied',
  fallbackRoutingModelIds: 'copied', policies: 'copied', rankingAlgorithm: 'copied', rankingDecision: 'copied',
  models: 'copied', timeoutMs: 'copied', guardrails: 'copied', pii: 'copied', notifications: 'copied',
  playgroundPresets: 'copied', routingProfileId: 'copied', optimizerProfileId: 'copied', securityProfileId: 'copied',
  securityEnabled: 'copied', forwardUnreadableRequests: 'copied', profileId: 'copied', optimizersEnabled: 'copied', optimizers: 'copied', compactor: 'copied',
  rewrite: 'copied', traceContent: 'copied', reasoningOutput: 'copied', moderationFallback: 'copied',
  quotaPriority: 'copied', quotaLastResort: 'copied', quotaConsumptionAlert: 'copied', usageAlerts: 'copied',
  keepModelInToolLoop: 'copied', auxiliaryRequests: 'copied', inhibitCacheRewrites: 'copied',
  inhibitCostlierModels: 'copied', callConfig: 'copied', privacyRequirements: 'copied', exceptions: 'copied',
};

export interface CloneOptions {
  name: string;
  /** The user making the copy: its only member, as admin and creator. */
  userId: string;
  /** False = no token. A passthrough with no real model gets none either, as at creation. */
  issueToken?: boolean;
  /** Passthrough only: the new slug, chosen by the caller against the stored routers. */
  slug?: string;
}

/**
 * The configuration of a copy of `source` and the raw token to show once (when one is issued).
 * Pure: the caller picks the name and slug under the config lock, checks permissions and writes.
 * Not carried over: existing tokens (and their limits), members, `revision`, `effectiveRouting`, `routingWarnings`.
 */
export function cloneRouterConfig(source: RouterConfig, opts: CloneOptions): { router: RouterConfig; rawToken?: string } {
  const kind: RouterKind = source.kind ?? 'router';
  const hasRealModel = (source.models ?? []).some(m => m.modelId !== PASSTHROUGH_MODEL_ID);
  const rawToken = opts.issueToken !== false && (kind !== 'passthrough' || hasRealModel) ? generateRouterToken() : undefined;
  const copied = Object.fromEntries(
    (Object.keys(source) as (keyof RouterConfig)[])
      .filter(k => COPY_RULE[k] === 'copied')
      .map(k => [k, structuredClone(source[k])]),
  );
  const router = {
    ...copied,
    id: uuidv4(),
    name: opts.name,
    ...(kind === 'passthrough' && opts.slug !== undefined ? { slug: opts.slug } : {}),
    tokens: rawToken === undefined ? [] : [{ id: uuidv4(), token: rawToken, tokenSnippet: rawToken.substring(0, 10), createdAt: new Date().toISOString() }],
    members: [{ userId: opts.userId, role: 'admin' as const, origin: 'creator' as const }],
  } as RouterConfig;
  return { router, ...(rawToken !== undefined ? { rawToken } : {}) };
}
