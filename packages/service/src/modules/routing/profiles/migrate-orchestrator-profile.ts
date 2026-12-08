import { supportsRoutingProfile, type PrivacyRequirements, type RouterConfig, type RoutingProfile } from '@routerly/shared';
import { readConfig, writeConfig } from '../../config/loader.js';
import { backupConfigFile } from '../../config/backup.js';
import { logAudit } from '../../audit/logger.js';
import { isActive, mergeRequirements } from '../privacy.js';
import { CUSTOM_PROFILE_ID, resolveRoutingProfile } from './store.js';

/**
 * - `merged`: the profile's privacy requirements were acting on the orchestrator's own calls and are now its own.
 * - `not_applied`: the orchestrator makes no call of its own, so they acted on nothing and are not copied.
 * - `none`: the profile asks for nothing, or no longer exists.
 */
type PrivacyOutcome = 'merged' | 'not_applied' | 'none';

interface Removal {
  routerId: string;
  profileId: string;
  privacy: PrivacyOutcome;
  /** The profile captured prompt and answer text; the orchestrator does not inherit that. */
  traceContentDropped: boolean;
}

const isBoundOrchestrator = (r: RouterConfig) =>
  !supportsRoutingProfile(r.kind) && (r.routingProfileId !== undefined || r.profileId !== undefined);

/**
 * The orchestrator's own model calls, the only place an assigned profile ever acted: the ranking decision model
 * and the judges of its guardrails.
 */
const makesOwnCalls = (r: RouterConfig) => r.rankingAlgorithm === 'decision-model' || r.securityEnabled === true;

const PRIVACY_LOG: Record<PrivacyOutcome, string> = {
  merged: "the profile's privacy requirements are now the orchestrator's own (they also apply to its candidate routers)",
  not_applied: "the profile's privacy requirements are not copied: the orchestrator makes no call of its own, so they applied to nothing",
  none: '',
};

/**
 * ROUT-937: an orchestrator never ordered its candidates with an assigned routing profile, so the binding is
 * removed and the order of the candidates does not change. Two side effects the binding did have are handled
 * without loosening or switching on anything: privacy requirements that restricted the orchestrator's own calls
 * are merged into its own ones, and the profile's content capture is not carried over.
 * Idempotent by data (the binding is the marker); `routers.json` is backed up before it is rewritten.
 * Must run after `migrateProfiles` (renames retired preset ids). Returns how many orchestrators changed.
 */
export async function migrateOrchestratorProfile(): Promise<number> {
  const routers = await readConfig('routers');
  if (!routers.some(isBoundOrchestrator)) return 0;

  const removals: Removal[] = [];
  const migrated: RouterConfig[] = [];
  for (const router of routers) {
    if (!isBoundOrchestrator(router)) {
      migrated.push(router);
      continue;
    }
    const resolved = await resolveRoutingProfile(router);
    const profile: RoutingProfile | undefined = resolved.id === CUSTOM_PROFILE_ID ? undefined : resolved;
    const requirements: PrivacyRequirements | undefined = profile?.privacyRequirements;
    const privacy: PrivacyOutcome = !isActive(requirements) ? 'none' : makesOwnCalls(router) ? 'merged' : 'not_applied';
    const { routingProfileId, profileId, ...rest } = router;
    migrated.push(privacy === 'merged' ? { ...rest, privacyRequirements: mergeRequirements(router.privacyRequirements, requirements) } : rest);
    removals.push({
      routerId: router.id,
      profileId: (routingProfileId ?? profileId)!,
      privacy,
      traceContentDropped: profile?.traceContent === true,
    });
  }

  await backupConfigFile('routers', 'pre-orchestrator-profile');
  await writeConfig('routers', migrated);

  for (const r of removals) {
    const noRegionLeft = migrated.find((m) => m.id === r.routerId)?.privacyRequirements?.regions?.length === 0;
    const notes = [PRIVACY_LOG[r.privacy], noRegionLeft ? 'the two region lists have nothing in common, so no destination is eligible until the regions are set again' : '', r.traceContentDropped ? "the profile's trace content capture is not carried over" : '']
      .filter(Boolean);
    console.log(`[startup] removed routing profile "${r.profileId}" from orchestrator "${r.routerId}": its candidate order never used it${notes.length ? `; ${notes.join('; ')}` : ''}`);
  }
  void logAudit({
    userId: 'system', email: 'system', endpoint: 'startup migration', action: 'config:migrate', result: 'success',
    details: { migration: 'orchestrator-routing-profile-rout-937', orchestrators: removals },
  });
  return removals.length;
}
