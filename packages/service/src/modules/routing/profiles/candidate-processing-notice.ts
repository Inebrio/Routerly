import type { RouterConfig } from '@routerly/shared';
import { readConfig } from '../../config/loader.js';
import { inlineActive } from './migrate-security-enabled.js';
import { applyProfiles } from './store.js';

/**
 * ROUT-943/ROUT-944: the candidates of an orchestrator now run their request and response phases (guardrails, PII,
 * optimizers, rewrite). Names the candidate routers that have any of them active once their profiles are applied, so
 * the operator sees the change once at the upgrade. Read-only: nothing is switched on here (L12). Empty when no candidate has anything running.
 */
export async function candidatesNowProcessed(): Promise<string[]> {
  const routers = await readConfig('routers');
  const byId = new Map(routers.map((r) => [r.id, r]));
  const names = new Set<string>();
  for (const orchestrator of routers) {
    if (orchestrator.kind !== 'orchestrator') continue;
    for (const ref of orchestrator.candidates ?? []) {
      const target = byId.get(ref.routerId);
      if (!target || (target.kind ?? 'router') !== 'router') continue;
      if (await hasProcessing(target)) names.add(target.name);
    }
  }
  return [...names];
}

async function hasProcessing(router: RouterConfig): Promise<boolean> {
  const effective = await applyProfiles(router);
  const optimizerSteps = (effective.optimizers?.steps ?? []).some((step) => step.enabled);
  return inlineActive(effective.guardrails, effective.pii) || optimizerSteps || effective.rewrite?.enabled === true;
}
