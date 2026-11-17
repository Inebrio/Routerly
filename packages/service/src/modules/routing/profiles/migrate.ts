import type { Profile, RouterConfig, RoutingPolicyType } from '@routerly/shared';
import { copyFile, constants } from 'node:fs/promises';
import { readConfig, writeConfig } from '../../config/loader.js';
import { CONFIG_PATHS } from '../../../lib/paths.js';

/**
 * Copies the file to `<file>.pre-migrate.bak` before it is rewritten. The first
 * copy is kept (COPYFILE_EXCL): it is the data as the user had it, and a later
 * run must not overwrite it with an already migrated file. A missing source or an
 * existing backup is not an error.
 */
async function backupConfig(key: 'routers' | 'profiles'): Promise<void> {
  const file = CONFIG_PATHS[key];
  await copyFile(file, `${file}.pre-migrate.bak`, constants.COPYFILE_EXCL).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT' && err.code !== 'EEXIST') throw err;
  });
}

/**
 * Brings profile data up to the multi-kind shape.
 *
 * Three rewrites, all shape-detecting so they converge from any older version
 * and are a no-op once done:
 *  - routers: `profileId` -> `routingProfileId`, since a router now binds one
 *    profile per kind and an unqualified name would be ambiguous.
 *  - profiles: overlays written before profiles had kinds were all routing
 *    overlays, so they get `kind: 'routing'`.
 *  - routing overlays: the removed selectors `cheapest`, `lowest-latency` and
 *    `round-robin` became `argmax` plus the policy that expresses the same
 *    criterion (`cheapest`, `performance`, `fairness`). The policy is appended
 *    when missing and enabled when present but disabled, otherwise the profile
 *    would lose the criterion its selector used to apply.
 *
 * `balanced` is rewritten to `auto`, the preset that replaced it: identical
 * policies, selector and fallback strategy, so routing is unchanged. Any other
 * retired preset id is left alone and stays resolvable as a legacy built-in.
 *
 * The "None" presets (`optimizer-none`, `security-none`) of the 0.6.1 pre-release
 * are replaced by absence: a router bound to one becomes `null` (profile mode,
 * no profile). The routers file is backed up first.
 *
 * The two security presets are the exception: they were deleted outright, not
 * retired, so a router still pointing at one has the dangling id stripped. The
 * router then runs with no guardrails and no PII policy, which is what "no
 * security profile" has always meant everywhere else.
 */

const RENAMED_PRESETS: Record<string, string> = { balanced: 'auto' };

/** Removed selector -> policy that expresses the same criterion once the selector is argmax. */
const REMOVED_SELECTORS: Record<string, RoutingPolicyType> = {
  cheapest: 'cheapest',
  'lowest-latency': 'performance',
  'round-robin': 'fairness',
};

/** Security presets that no longer exist. A router pointing at one is cleared. */
const DELETED_SECURITY_PRESETS = new Set(['security-standard', 'security-strict']);

/** Pre-release "None" presets, now expressed as `null` on the router. */
const NONE_PRESETS = { optimizerProfileId: 'optimizer-none', securityProfileId: 'security-none' } as const;

/** Returns how many records were rewritten, routers and overlays together. */
export async function migrateProfiles(): Promise<number> {
  let changed = 0;

  const routers = await readConfig('routers');
  const migratedRouters = routers.map((router: RouterConfig) => {
    let next = router;

    for (const field of ['optimizerProfileId', 'securityProfileId'] as const) {
      if (next[field] === NONE_PRESETS[field]) {
        changed++;
        next = { ...next, [field]: null };
      }
    }

    if (next.securityProfileId != null && DELETED_SECURITY_PRESETS.has(next.securityProfileId)) {
      changed++;
      const { securityProfileId: _gone, ...rest } = next;
      next = rest;
    }

    const legacyId = next.profileId;
    if (legacyId === undefined) return next;
    changed++;
    const { profileId: _dropped, ...rest } = next;
    const target = RENAMED_PRESETS[legacyId] ?? legacyId;
    // An explicit routingProfileId already wins: it can only come from a newer
    // write, which is by definition the intended one.
    return { ...rest, routingProfileId: rest.routingProfileId ?? target };
  });
  if (changed > 0) {
    await backupConfig('routers');
    await writeConfig('routers', migratedRouters);
  }

  // Read as the pre-kind shape: on disk an overlay written by an older version
  // has no `kind` at all, which the current Profile type cannot express.
  const profiles = (await readConfig('profiles')) as (Omit<Profile, 'kind'> & { kind?: string })[];
  let profilesChanged = 0;
  const migratedProfiles = profiles.map(profile => {
    let next = profile as Profile;
    let touched = false;
    if (profile.kind === undefined) {
      touched = true;
      const baseId = profile.baseId;
      next = {
        ...profile,
        kind: 'routing',
        ...(baseId !== undefined && RENAMED_PRESETS[baseId] ? { baseId: RENAMED_PRESETS[baseId] } : {}),
      } as Profile;
    }
    if (next.kind === 'routing' && Object.hasOwn(REMOVED_SELECTORS, next.selector)) {
      touched = true;
      const type = REMOVED_SELECTORS[next.selector]!;
      const policies = (next.policies ?? []).map(p => (p.type === type ? { ...p, enabled: true } : p));
      if (!policies.some(p => p.type === type)) policies.push({ type, enabled: true });
      next = { ...next, selector: 'argmax', policies };
    }
    if (touched) profilesChanged++;
    return next;
  });
  if (profilesChanged > 0) {
    changed += profilesChanged;
    await backupConfig('profiles');
    await writeConfig('profiles', migratedProfiles);
  }

  return changed;
}
