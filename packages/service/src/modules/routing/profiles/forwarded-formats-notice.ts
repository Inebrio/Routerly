import { readConfig } from '../../config/loader.js';
import { textChecks } from '../../api-reverse-proxy/inspect.js';
import { applyProfiles } from './store.js';

/**
 * RLY-636: with security checks on, forwarded paths are now read and checked, and what cannot be read
 * is refused. Names the routers this changes so the operator sees it once at the upgrade.
 * Read-only: nothing is switched on here. An orchestrator has no models of its own to forward to.
 */
export async function routersNowRefusingUnreadable(): Promise<string[]> {
  const names: string[] = [];
  for (const router of await readConfig('routers')) {
    if (router.kind === 'orchestrator') continue;
    const checks = textChecks(await applyProfiles(router));
    if (checks.request || checks.response) names.push(router.name);
  }
  return names;
}
