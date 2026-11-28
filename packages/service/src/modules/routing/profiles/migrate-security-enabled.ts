import type { PiiConfig, GuardrailConfig, RouterConfig } from '@routerly/shared';
import { readConfig, writeConfig } from '../../config/loader.js';
import { backupConfigFile } from '../../config/backup.js';
import { CUSTOM_PROFILE_ID, resolveSecurityProfile } from './store.js';

export interface SecurityEnabledMigration {
  /** Routers that got `securityEnabled: true`. */
  changed: number;
  /** Routers with no security profile but inline guardrails/PII: those config only ran on passthrough and orchestrator candidates. */
  inlineOnly: string[];
}

/**
 * ROUT-924: the security switch is off by default (L12). Before, a router applied its guardrails and PII
 * whenever it had a bound profile or an inline config. To keep what runs today, only those routers get
 * `securityEnabled: true`; every other router keeps no field (= off). Routers with `securityProfileId: null`
 * never get the field: their inline config ran only on the passthrough lane and on orchestrator candidates,
 * which now go through applyProfiles, so they are reported instead.
 * A router that already carries the field is never overwritten. NOT idempotent by data (an absent field now
 * means off), so the caller runs it through `runOnce`.
 */
export async function migrateSecurityEnabled(): Promise<SecurityEnabledMigration> {
  const routers = await readConfig('routers');
  const next: RouterConfig[] = [];
  const inlineOnly: string[] = [];
  let changed = 0;
  for (const r of routers) {
    if (r.securityEnabled !== undefined) {
      next.push(r);
      continue;
    }
    if (r.securityProfileId === null) {
      if (inlineActive(r.guardrails, r.pii)) inlineOnly.push(r.name);
      next.push(r);
      continue;
    }
    const security = await resolveSecurityProfile(r);
    const bound = security !== undefined && security.id !== CUSTOM_PROFILE_ID;
    if (!bound && !inlineActive(r.guardrails, r.pii)) {
      next.push(r);
      continue;
    }
    changed++;
    next.push({ ...r, securityEnabled: true });
  }
  if (changed > 0) {
    await backupConfigFile('routers', 'pre-security-enabled');
    await writeConfig('routers', next);
  }
  return { changed, inlineOnly };
}

/** Whether an inline config would act on a request today: detection on, a rule or a PII policy not disabled. */
export function inlineActive(guardrails: GuardrailConfig | undefined, pii: PiiConfig | undefined): boolean {
  if (guardrails?.detectInjection === true) return true;
  if ((guardrails?.rules ?? []).some(rule => rule.enabled !== false)) return true;
  return (pii?.policies ?? []).some(policy => policy.enabled !== false);
}
