import type { OptimizerConfig, RouterConfig } from '@routerly/shared';
import { readConfig, writeConfig } from '../../config/loader.js';
import { backupConfigFile } from '../../config/backup.js';
import { CUSTOM_PROFILE_ID, resolveOptimizerProfile } from './store.js';

/**
 * ROUT-923: the optimizers switch is off by default (L12). Before, a router ran its optimizers
 * whenever it had a bound profile or enabled inline steps. To keep what runs today, only those
 * routers get `optimizersEnabled: true`; every other router keeps no field (= off).
 * A router that already carries the field is never overwritten. NOT idempotent by data (an absent
 * field now means off), so the caller runs it through `runOnce`. Returns the number of routers changed.
 */
export async function migrateOptimizersEnabled(): Promise<number> {
  const routers = await readConfig('routers');
  const next: RouterConfig[] = [];
  let count = 0;
  for (const r of routers) {
    if (r.optimizersEnabled !== undefined || !(await optimizersRunToday(r))) {
      next.push(r);
      continue;
    }
    count++;
    next.push({ ...r, optimizersEnabled: true });
  }
  if (count > 0) {
    await backupConfigFile('routers', 'pre-optimizers-enabled');
    await writeConfig('routers', next);
  }
  return count;
}

/** Whether the optimizers of this router do something today: a bound profile, or an enabled inline step. */
async function optimizersRunToday(router: RouterConfig): Promise<boolean> {
  if (router.optimizerProfileId === null) return false;
  if (router.optimizerProfileId) {
    const bound = await resolveOptimizerProfile(router);
    if (bound && bound.id !== CUSTOM_PROFILE_ID) return true;
  }
  return hasEnabledStep(router.optimizers);
}

function hasEnabledStep(optimizers: OptimizerConfig | undefined): boolean {
  return (optimizers?.steps ?? []).some(s => s.enabled);
}
