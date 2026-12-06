import type { LegacyRouterSwitches, RouterConfig } from '@routerly/shared';
import { readConfig, updateConfig } from './loader.js';
import { backupConfigFile } from './backup.js';
import { logAudit } from '../audit/logger.js';

type Legacy = RouterConfig & LegacyRouterSwitches;

const isLegacy = (r: RouterConfig): boolean => 'allowCacheRewrites' in r || 'allowCostlierModels' in r;

/**
 * ROUT-1149: the router switches `allowCacheRewrites` / `allowCostlierModels` (ROUT-1065) became
 * `inhibitCacheRewrites` / `inhibitCostlierModels`, with nothing inhibited by default. The stored
 * `allow*` fields are removed and no inhibition is switched on (L12): `true` meant not inhibited, and
 * `false` cannot be told from a default, since the dashboard wrote it on every save. An `inhibit*`
 * value already stored is kept. Backs up routers.json first. Idempotent by data: it only looks for the
 * old fields, so a restored old file is migrated again. Returns the names of the routers changed.
 */
export async function migrateCacheInhibit(): Promise<string[]> {
  if (!(await readConfig('routers')).some(isLegacy)) return [];
  await backupConfigFile('routers', 'pre-cache-inhibit');
  const changed: string[] = [];
  await updateConfig('routers', (routers) => routers.map((r) => {
    if (!isLegacy(r)) return r;
    changed.push(r.name);
    const { allowCacheRewrites: _cache, allowCostlierModels: _costlier, ...rest } = r as Legacy;
    return rest;
  }));
  void logAudit({ userId: 'system', email: 'system', endpoint: 'startup migration', action: 'config:migrate', result: 'success', details: { migration: 'cache-inhibit-rout-1149', routers: changed.length } });
  return changed;
}
