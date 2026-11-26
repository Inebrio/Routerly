import type { Profile, RouterConfig, RoutingPolicy, RoutingProfile } from '@routerly/shared';
import { readConfig, writeConfig } from '../../config/loader.js';
import { backupConfigFile } from '../../config/backup.js';
import { bumpVersion, cloneProfile, CUSTOM_PROFILE_ID, resolveRoutingProfile } from './store.js';

/** Shape on disk before this migration: the per-router option is no longer part of `RouterConfig`. */
type StoredRouter = RouterConfig & { honorRequestedModel?: unknown };

const isRequired = (p: RoutingPolicy) => p.type === 'model-preference' && p.enabled && p.config?.required === true;

/**
 * `model-preference` enabled with `required: true`. An enabled one keeps its position (and bonus);
 * otherwise it goes on top: weights are positional from the bottom, so the others keep theirs.
 */
function requireClientModel(policies: RoutingPolicy[]): RoutingPolicy[] {
  const at = policies.findIndex(p => p.type === 'model-preference' && p.enabled);
  const old = policies[at] ?? policies.find(p => p.type === 'model-preference');
  const next: RoutingPolicy = { ...old, type: 'model-preference', enabled: true, config: { ...old?.config, required: true } };
  return at >= 0 ? policies.map((p, i) => (i === at ? next : p)) : [next, ...policies.filter(p => p.type !== 'model-preference')];
}

/**
 * ROUT-905: the router option `honorRequestedModel` is gone, the `model-preference` policy with
 * `required: true` does the same. A router that had it on keeps behaving the same:
 *  - inline (custom) policies get the policy;
 *  - a user profile used only by such routers is edited in place (version bumped);
 *  - a built-in, or a profile shared with routers without the option, is cloned once and only the
 *    routers that had the option are moved to the clone.
 * Idempotent by data (the removed key is the marker). Profiles are written before routers, and an
 * interrupted run converges: the profile already requires the model, or the clone is found again.
 * Must run after `migrateProfiles` (reads `routingProfileId`).
 * Returns how many routers lost the key.
 */
export async function migrateClientModelOption(): Promise<number> {
  const routers = (await readConfig('routers')) as StoredRouter[];
  const stale = routers.filter(r => 'honorRequestedModel' in r);
  if (stale.length === 0) return 0;

  // Only chat routers ever applied the option: passthrough and orchestrator just lose the key.
  const opted = new Set(stale.filter(r => r.honorRequestedModel === true && (r.kind ?? 'router') === 'router'));
  const profiles = await readConfig('profiles');
  let profilesChanged = false;
  const rebind = new Map<string, string>();
  const inline = new Map<StoredRouter, RoutingPolicy[]>();
  const done = new Set<string>();

  for (const router of opted) {
    const effective = await resolveRoutingProfile(router);
    if (effective.id === CUSTOM_PROFILE_ID) {
      if (!effective.policies.some(isRequired)) inline.set(router, requireClientModel(effective.policies));
      continue;
    }
    if (done.has(effective.id)) continue;
    done.add(effective.id);
    if (effective.policies.some(isRequired)) continue;

    const own = profiles.findIndex(p => p.id === effective.id);
    const shared = routers.some(r => r.routingProfileId === effective.id && !opted.has(r));
    if (own >= 0 && !shared) {
      const profile = profiles[own] as RoutingProfile;
      profiles[own] = bumpVersion({ ...profile, policies: requireClientModel(profile.policies) });
      profilesChanged = true;
      continue;
    }

    const label = `${effective.label} · client model`;
    let clone = profiles.find(p => p.kind === 'routing' && p.baseId === effective.id && p.label === label) as RoutingProfile | undefined;
    if (!clone) {
      const copy = (await cloneProfile(effective.id, label)) as RoutingProfile;
      clone = { ...copy, policies: requireClientModel(copy.policies) };
      profiles.push(clone as Profile);
      profilesChanged = true;
    }
    rebind.set(effective.id, clone.id);
  }

  if (profilesChanged) {
    await backupConfigFile('profiles', 'pre-honor-requested-model');
    await writeConfig('profiles', profiles);
  }

  const migrated = routers.map(router => {
    const { honorRequestedModel: _gone, ...rest } = router;
    const policies = inline.get(router);
    if (policies) return { ...rest, policies };
    const target = opted.has(router) ? rebind.get(rest.routingProfileId ?? '') : undefined;
    return target ? { ...rest, routingProfileId: target } : rest;
  });
  await backupConfigFile('routers', 'pre-honor-requested-model');
  await writeConfig('routers', migrated);
  return stale.length;
}
