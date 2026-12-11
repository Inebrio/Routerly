import { AUTO_MODEL, isDecisionModel, isEmbeddingModel, PASSTHROUGH_MODEL_ID, type ModelConfig, type PromotionGuardTrace, type RouterConfig } from '@routerly/shared';
import { averagePricePerMillion } from '../../lib/cost.js';
import { modelsNamed } from '../provider/model-name.js';

/**
 * No promotion beyond the requested model (ROUT-1067). On a router of kind `router` that inhibits
 * costlier models (`inhibitCostlierModels`, off by default), the model named by the client is a price ceiling: candidates
 * with a known, strictly higher price leave the set before policies, ranking and fallback, so the chain of
 * reserves cannot promote either. An unknown price is not comparable: the candidate stays and the trace
 * says so. This narrows the candidates; it does not score them (the policies still choose).
 */

/** Suffix of a routing refusal in which this rule had removed candidates (read by `routing/index.ts`). */
export const COSTLIER_EXCLUDED = 'costlier_excluded';

const TOLERANCE = 1e-9;

/** True when the rule applies to this call: a router that inhibits costlier models and a client that named a model (`routerly/ada` leaves the choice to the router). */
export function promotionGuardApplies(router: RouterConfig, requested: unknown): requested is string {
  return (router.kind ?? 'router') === 'router'
    && router.inhibitCostlierModels === true
    && typeof requested === 'string' && requested !== '' && requested !== AUTO_MODEL;
}

/** The chat models a router refers to, among `pool`. Pass a pool with the disabled ones: a model that is off still sets the ceiling. */
export function routerChatModels(router: RouterConfig, pool: ModelConfig[]): ModelConfig[] {
  const byId = new Map(pool.map((m) => [m.id, m]));
  // `models` is absent on some records saved by early versions.
  return (router.models ?? []).flatMap((ref) => {
    const model = ref.modelId === PASSTHROUGH_MODEL_ID ? undefined : byId.get(ref.modelId);
    return model && !isDecisionModel(model) && !isEmbeddingModel(model) ? [model] : [];
  });
}

/**
 * Applies the ceiling to `candidates`. A requested name that is no model of the router sets no ceiling.
 * `trace` is absent when there is nothing to say (no ceiling, or every candidate comparable and within it).
 */
export function applyPromotionGuard<C extends { model: ModelConfig }>(
  requested: string,
  routerModels: ModelConfig[],
  candidates: C[],
  at: Date = new Date(),
): { candidates: C[]; trace?: PromotionGuardTrace } {
  const matched = modelsNamed(requested, routerModels);
  if (matched.length === 0) return { candidates };
  const prices = matched.map((m) => averagePricePerMillion(m.cost, at)).filter((p): p is number => p !== null);
  // Several connections of the requested model: the client accepted the most expensive of them.
  const ceiling = prices.length > 0 ? Math.max(...prices) : null;
  const excluded: PromotionGuardTrace['excluded'] = [];
  const priceUnknown: string[] = [];
  const kept = candidates.filter((c) => {
    const price = averagePricePerMillion(c.model.cost, at);
    if (price === null) {
      priceUnknown.push(c.model.id);
      return true;
    }
    if (ceiling === null || price <= ceiling + TOLERANCE) return true;
    excluded.push({ model: c.model.id, price });
    return false;
  });
  if (ceiling !== null && excluded.length === 0 && priceUnknown.length === 0) return { candidates: kept };
  return { candidates: kept, trace: { requested, matched: matched.map((m) => m.id), ceiling, excluded, priceUnknown } };
}
