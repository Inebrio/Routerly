import type { CompactorConfig, RouterConfig } from '@routerly/shared';
import { readConfig, writeConfig } from './loader.js';
import { backupConfigFile } from './backup.js';

/**
 * ROUT-926: the compactor block gets an `enabled` flag. Before, a saved block always ran, so each
 * block without the flag gets `enabled: true`: what runs today keeps running, nothing new switches on
 * (L12). Routers without a block are untouched. Backs up routers.json first. NOT idempotent by data
 * (an absent flag now means something else), so the caller runs it through `runOnce`.
 * Returns the number of routers changed.
 */
export async function migrateCompactorEnabled(): Promise<number> {
  const routers = await readConfig('routers');
  let count = 0;
  const migrated = routers.map((r): RouterConfig => {
    // Stored data predates the flag, so the type is read as possibly without it.
    const c = r.compactor as Omit<CompactorConfig, 'enabled'> & { enabled?: boolean } | undefined;
    if (!c || c.enabled !== undefined) return r;
    count++;
    return { ...r, compactor: { ...c, enabled: true } };
  });
  if (count > 0) {
    await backupConfigFile('routers', 'pre-compactor-enabled');
    await writeConfig('routers', migrated);
  }
  return count;
}
