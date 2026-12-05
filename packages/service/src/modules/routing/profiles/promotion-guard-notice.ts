import { readConfig } from '../../config/loader.js';
import { averagePricePerMillion } from '../../../lib/cost.js';
import { listEffectiveModelsIncludingDisabled } from '../../provider/list-effective.js';
import { routerChatModels } from '../promotion-guard.js';
import { resolveRoutingProfile } from './store.js';

/**
 * ROUT-1067: a router that does not allow costlier models no longer promotes a request beyond the model the
 * client named. Names the routers where the rule can now leave a candidate out (two or more different known
 * prices), so the operator sees the change once at the upgrade. A router whose model-preference policy
 * already serves exactly the requested model is not affected. Read-only: nothing is written (L12).
 */
export async function routersNowPriceCapped(): Promise<string[]> {
  const routers = await readConfig('routers');
  const models = await listEffectiveModelsIncludingDisabled();
  const names: string[] = [];
  for (const router of routers) {
    if ((router.kind ?? 'router') !== 'router' || router.allowCostlierModels === true) continue;
    const prices = new Set(routerChatModels(router, models).map((m) => averagePricePerMillion(m.cost)).filter((p) => p !== null));
    if (prices.size < 2) continue;
    const profile = await resolveRoutingProfile(router);
    if (profile.policies.some((p) => p.enabled && p.type === 'model-preference' && p.config?.required === true)) continue;
    names.push(router.name);
  }
  return names;
}
