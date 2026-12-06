import { COMPACTOR_CATALOG, type CompactorConfig, type RouterConfig } from '@routerly/shared';
import { readConfig, writeConfig } from './loader.js';
import { backupConfigFile } from './backup.js';

type LegacyCompactor = CompactorConfig & { allowedClasses?: string[] };

/**
 * ROUT-866: the compactor's `allowedClasses` gate is gone; only each policy's `enabled` counts.
 * To keep behaviour identical, a policy whose class the old gate blocked (field, or the old
 * default lossless+recoverable) is switched off, then the field is dropped. Backs up routers.json
 * first. NOT idempotent by data (an absent field now means something else), so the caller runs it
 * through `runOnce`. Returns the number of routers changed.
 */
export async function migrateCompactorClasses(): Promise<number> {
  const routers = await readConfig('routers');
  let count = 0;
  const migrated = routers.map((r): RouterConfig => {
    const c = r.compactor as LegacyCompactor | undefined;
    if (!c) return r;
    const { allowedClasses, ...rest } = c;
    const allowed = allowedClasses ?? ['lossless', 'recoverable'];
    const policies = rest.policies.map((p) =>
      p.enabled && !allowed.includes(COMPACTOR_CATALOG[p.id].klass) ? { ...p, enabled: false } : p,
    );
    count++;
    return { ...r, compactor: { ...rest, policies } };
  });
  if (count > 0) {
    await backupConfigFile('routers', 'pre-compactor-classes');
    await writeConfig('routers', migrated);
  }
  return count;
}
