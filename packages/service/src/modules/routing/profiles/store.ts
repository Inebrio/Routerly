import { randomUUID } from 'node:crypto';
import type {
  OptimizerProfile,
  Profile,
  ProfileKind,
  RouterConfig,
  RouterEffectiveRouting,
  RouterProfileRef,
  RoutingProfile,
  SecurityProfile,
} from '@routerly/shared';
import { readConfig } from '../../config/loader.js';
import { BUILTIN_PROFILES, DEFAULT_PROFILE_ID, getBuiltin, listBuiltins } from './presets.js';
import { llmRoutingModels } from '../llm-routing-models.js';

/**
 * Profile resolution for the three profile kinds.
 *
 * A router either points at a profile (built-in preset or user overlay) or
 * carries its own inline config. The inline case is reported as an ephemeral
 * profile with id `custom`, so callers have one shape to handle and nothing in
 * routers.json ever needs rewriting to introduce profiles.
 * // ponytail: inline config stays where it is, wrapped at read time, not migrated
 */

/** Id of the ephemeral profile that wraps a router's own inline config. */
export const CUSTOM_PROFILE_ID = 'custom';

/** Looks a profile up among user overlays first, then the built-in presets (current or legacy). */
async function findProfile(id: string): Promise<Profile | undefined> {
  const overlays = await readConfig('profiles');
  return overlays.find(p => p.id === id) ?? getBuiltin(id);
}

/**
 * Resolves an id to a profile of the expected kind. A mismatched kind is treated
 * as unresolved: an id can only ever have been written by the wrong surface, and
 * silently applying an optimizer profile as routing config would be worse.
 */
async function resolveOfKind<T extends Profile>(
  id: string | undefined,
  kind: T['kind'],
): Promise<T | undefined> {
  if (!id) return undefined;
  const found = await findProfile(id);
  return found?.kind === kind ? (structuredClone(found) as T) : undefined;
}

/**
 * Resolves the routing profile a router should use.
 *
 * Unlike the other two kinds, routing always yields a profile: a router with
 * neither a profile nor policies still has to be routed, and falls back to the
 * default preset.
 */
export async function resolveRoutingProfile(router: RouterConfig): Promise<RoutingProfile> {
  const bound = await resolveOfKind<RoutingProfile>(
    router.routingProfileId ?? router.profileId,
    'routing',
  );
  if (bound) return bound;

  const fallback = getBuiltin(DEFAULT_PROFILE_ID.routing) as RoutingProfile;
  return {
    ...structuredClone(fallback),
    id: CUSTOM_PROFILE_ID,
    label: 'Custom',
    builtin: false,
    baseId: fallback.id,
    version: 1,
    policies: structuredClone(router.policies ?? fallback.policies),
    ...(router.callConfig ? { callConfig: structuredClone(router.callConfig) } : {}),
    ...(router.rankingAlgorithm !== undefined ? { rankingAlgorithm: router.rankingAlgorithm } : {}),
    ...(router.rankingDecision !== undefined ? { rankingDecision: router.rankingDecision } : {}),
  };
}

/** Resolves the optimizer profile, or undefined when the router runs no optimizers. */
export async function resolveOptimizerProfile(
  router: RouterConfig,
): Promise<OptimizerProfile | undefined> {
  // null = profile mode with no profile: nothing runs, saved custom steps are ignored.
  if (router.optimizerProfileId === null) return undefined;
  const bound = await resolveOfKind<OptimizerProfile>(router.optimizerProfileId, 'optimizer');
  if (bound) return bound;
  if (!router.optimizers) return undefined;
  return {
    id: CUSTOM_PROFILE_ID,
    kind: 'optimizer',
    version: 1,
    label: 'Custom',
    builtin: false,
    optimizers: structuredClone(router.optimizers),
  };
}

const toRef = (p: Profile): RouterProfileRef => ({ id: p.id, label: p.label, version: p.version, builtin: p.builtin });

/**
 * Describes what the routing really applies to a router (ROUT-685), for the management API.
 * Built on the same resolvers as the routing itself: a bound profile that does not resolve
 * is reported as unresolved and the default policies are shown, as the router uses them.
 */
export async function describeEffectiveRouting(router: RouterConfig): Promise<RouterEffectiveRouting> {
  const routingId = router.routingProfileId ?? router.profileId;
  // Off optimizers (ROUT-923) run nothing: the description says so, the saved profile is not shown as applied.
  const optimizersOn = router.optimizersEnabled === true;
  const [routing, optimizer] = await Promise.all([resolveRoutingProfile(router), optimizersOn ? resolveOptimizerProfile(router) : undefined]);
  const bound = routing.id !== CUSTOM_PROFILE_ID;
  // The llm policy really asks the models of the precedence in llm-routing-models (ROUT-1118).
  const llmPolicy = routing.policies.find(p => p.type === 'llm' && p.enabled);
  const llm = llmPolicy ? llmRoutingModels(llmPolicy.config, router) : undefined;
  const llmRouting = llm?.model !== undefined
    ? { model: llm.model, fallbackModelIds: llm.fallbackModelIds, ...(llm.timeoutMs !== undefined ? { timeoutMs: llm.timeoutMs } : {}), source: llm.source }
    : undefined;
  return {
    routingProfile: bound ? toRef(routing) : null,
    optimizerProfile: optimizersOn && optimizer && optimizer.id !== CUSTOM_PROFILE_ID ? toRef(optimizer) : null,
    policies: routing.policies,
    policiesSource: bound ? 'profile' : 'router',
    rankingAlgorithm: routing.rankingAlgorithm ?? 'default',
    ...(routing.rankingDecision ? { rankingDecision: routing.rankingDecision } : {}),
    ...(llmRouting ? { llmRouting } : {}),
    ...(routingId && !bound ? { unresolvedProfileId: routingId } : {}),
    ...(optimizersOn && router.optimizerProfileId && optimizer?.id !== router.optimizerProfileId ? { unresolvedOptimizerProfileId: router.optimizerProfileId } : {}),
  };
}

/** Resolves the security profile, or undefined when the router has no guardrails and no PII config. */
export async function resolveSecurityProfile(
  router: RouterConfig,
): Promise<SecurityProfile | undefined> {
  if (router.securityProfileId === null) return undefined;
  const bound = await resolveOfKind<SecurityProfile>(router.securityProfileId, 'security');
  if (bound) return bound;
  if (!router.guardrails && !router.pii) return undefined;
  return {
    id: CUSTOM_PROFILE_ID,
    kind: 'security',
    version: 1,
    label: 'Custom',
    builtin: false,
    guardrails: structuredClone(router.guardrails ?? { rules: [] }),
    pii: structuredClone(router.pii ?? { policies: [] }),
  };
}

/**
 * Returns the router as the request pipeline should see it: inline optimizer
 * and security config replaced by whatever the bound profiles say.
 *
 * Done once, at the edge, so every downstream consumer keeps reading
 * `router.optimizers` / `router.guardrails` / `router.pii` unchanged.
 * Routing is not folded in here: the router resolves its own profile because it
 * needs the selector and fallback strategy too, not just the policies.
 */
export async function applyProfiles(router: RouterConfig): Promise<RouterConfig> {
  // Optimizers switch (ROUT-923): anything but `true` drops the pipeline, bound or custom, before the early exit below.
  const noOptimizer = router.optimizersEnabled !== true || router.optimizerProfileId === null;
  // Security switch (ROUT-924): anything but `true` drops guardrails and PII, bound or custom, before the early exit below.
  const noSecurity = router.securityEnabled !== true || router.securityProfileId === null;
  // Nothing to replace or drop: the same router comes back, as before the switches.
  const dropOptimizers = noOptimizer && router.optimizers !== undefined;
  const dropSecurity = noSecurity && (router.guardrails !== undefined || router.pii !== undefined);
  if (!router.optimizerProfileId && !router.securityProfileId && !dropOptimizers && !dropSecurity) return router;
  const [optimizer, security] = await Promise.all([
    noOptimizer ? undefined : resolveOptimizerProfile(router),
    resolveSecurityProfile(router),
  ]);
  // "No profile" must not fall back to the saved custom config: drop it from the effective router.
  const { optimizers: customOptimizers, guardrails: customGuardrails, pii: customPii, ...rest } = router;
  return {
    ...rest,
    ...(noOptimizer ? {} : optimizer ? { optimizers: optimizer.optimizers } : customOptimizers ? { optimizers: customOptimizers } : {}),
    ...(noSecurity
      ? {}
      : security
        ? { guardrails: security.guardrails, pii: security.pii }
        : { ...(customGuardrails ? { guardrails: customGuardrails } : {}), ...(customPii ? { pii: customPii } : {}) }),
  };
}

/** Deep clone of a preset or overlay into a new user profile, ready to persist. */
export async function cloneProfile(baseId: string, label: string): Promise<Profile> {
  const base = await findProfile(baseId);
  if (!base) throw new Error(`unknown_base_profile: ${baseId}`);
  return {
    ...structuredClone(base),
    id: randomUUID(),
    version: 1,
    label,
    builtin: false,
    baseId,
  };
}

/** Bumps a user profile's version on edit. Does not persist: callers do it inside `updateConfig`. */
export function bumpVersion<T extends Profile>(profile: T): T {
  return { ...profile, version: profile.version + 1 };
}

/**
 * Built-in presets followed by user overlays, optionally narrowed to one kind.
 * Built-ins are deep-cloned, never the live frozen refs.
 */
export async function listProfiles(kind?: ProfileKind): Promise<Profile[]> {
  const builtins = (kind ? listBuiltins(kind) : BUILTIN_PROFILES).map(p => structuredClone(p));
  const overlays = await readConfig('profiles');
  return [...builtins, ...overlays.filter(p => !kind || p.kind === kind)];
}

/**
 * Write guard for every profile write path. Rejects persisting a profile marked
 * builtin, reusing a built-in's id as a same-id override, or squatting on the
 * ephemeral custom id. Throws exactly `immutable_builtin_profile`; error
 * handling upstream matches on it.
 */
export function assertWritableProfile(profile: Profile): void {
  if (
    profile.builtin === true ||
    profile.id === CUSTOM_PROFILE_ID ||
    getBuiltin(profile.id) !== undefined
  ) {
    throw new Error('immutable_builtin_profile');
  }
}
