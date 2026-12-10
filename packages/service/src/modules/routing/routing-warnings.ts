import { PASSTHROUGH_MODEL_ID, isDecisionModel, isEmbeddingModel, isQuotaModel, llmRoutingModels } from '@routerly/shared';
import type { EffectiveModel, ProviderConnection, RouterConfig, RouterRoutingWarning, RoutingProfile } from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { averagePricePerMillion } from '../../lib/cost.js';
import { getProviderDescriptor } from '../provider/descriptor.js';
import { listEffectiveModels } from '../provider/list-effective.js';
import { resolveRoutingProfile } from './profiles/store.js';
import { pickCallConfig } from './call-config.js';

/**
 * Advice about the routing set-up of a router (ROUT-1112): the one place that derives `routingWarnings`, read-only
 * and never stored. It reads what the routing really applies (`resolveRoutingProfile`, `llmRoutingModels`,
 * `pickCallConfig`), so the answer cannot drift from what runs. Nothing is added or switched on by a suggestion.
 */

/** What the derivation reads from the configuration; built once per request and shared by every router of it. */
export interface RoutingWarningsContext {
  connections: ProviderConnection[];
  /** Routable models (`listEffectiveModels`). */
  models: EffectiveModel[];
  /** The caller may read the model registry (`model:read`): suggestions may come from it, otherwise only from the router's targets. */
  registry: boolean;
}

export async function routingWarningsContext(registry: boolean): Promise<RoutingWarningsContext> {
  const [connections, models] = await Promise.all([readConfig('connections'), listEffectiveModels()]);
  return { connections, models, registry };
}

/** The warnings of one router, from the profile it really uses. Orchestrators have none: callers do not ask. */
export async function routerRoutingWarnings(router: RouterConfig, ctx: RoutingWarningsContext): Promise<RouterRoutingWarning[]> {
  return computeRoutingWarnings(router, await resolveRoutingProfile(router), ctx);
}

const MAX_SUGGESTIONS = 3;

/**
 * A subscription connection: an OAuth or web provider (a plan with its own quota), or a connection the quota rule
 * of ROUT-1059 treats as quota-based. An explicit `quotaBased: false` is the operator's word and always wins.
 */
function isSubscriptionConnection(connection: ProviderConnection | undefined): connection is ProviderConnection {
  if (!connection || connection.quotaBased === false) return false;
  const level = getProviderDescriptor(connection.providerId)?.supportLevel;
  return isQuotaModel(connection) || level === 'oauth' || level === 'web';
}

const isChat = (m: EffectiveModel) => !isEmbeddingModel(m) && !isDecisionModel(m);

export function computeRoutingWarnings(router: RouterConfig, profile: RoutingProfile, ctx: RoutingWarningsContext): RouterRoutingWarning[] {
  const modelById = new Map(ctx.models.map(m => [m.id, m]));
  const connectionById = new Map(ctx.connections.map(c => [c.id, c]));
  // A model with no known connection never counts as a subscription nor as "the same connection" as another.
  const subscriptionOf = (m: EffectiveModel) => (m.connectionId ? connectionById.get(m.connectionId) : undefined);
  const sameConnection = (a: EffectiveModel, b: EffectiveModel) => !!a.connectionId && a.connectionId === b.connectionId;

  // Targets: the router's own rows without the passthrough sentinel, switched on, routable, chat models.
  const rows = router.models ?? []; // a hand-edited file may lack it
  const targets = rows
    .filter(row => row.modelId !== PASSTHROUGH_MODEL_ID && row.enabled !== false)
    .map(row => modelById.get(row.modelId))
    .filter((m): m is EffectiveModel => m !== undefined && isChat(m));

  /**
   * Up to three chat models of another provider than `from`, outside `exclude`: this router's targets first, then
   * (with `model:read`) the registry by price. `custom` is any endpoint, not one provider: there a model on another
   * connection counts as another provider.
   */
  const suggest = (from: EffectiveModel, exclude: Set<string>): string[] => {
    const sameProvider = (m: EffectiveModel) => m.provider === from.provider && (m.provider !== 'custom' || m.connectionId === from.connectionId);
    const eligible = (m: EffectiveModel) => isChat(m) && !sameProvider(m) && !exclude.has(m.id);
    const registry = ctx.registry
      ? ctx.models.filter(eligible).map(m => ({ id: m.id, price: averagePricePerMillion(m.cost, new Date()) }))
        .sort((a, b) => (a.price === b.price ? 0 : a.price === null ? 1 : b.price === null ? -1 : a.price - b.price) || a.id.localeCompare(b.id))
        .map(m => m.id)
      : [];
    return [...new Set([...targets.filter(eligible).map(m => m.id), ...registry])].slice(0, MAX_SUGGESTIONS);
  };

  /** The routable models of a routing chain, in order: the first is the one that routes, the rest are its reserves. */
  const chainOf = (ids: (string | undefined)[]): EffectiveModel[] => {
    const seen = new Set<string>();
    const chain: EffectiveModel[] = [];
    for (const id of ids) {
      const m = id ? modelById.get(id) : undefined;
      if (m && !seen.has(m.id)) { seen.add(m.id); chain.push(m); }
    }
    return chain;
  };

  const warnings: RouterRoutingWarning[] = [];

  const sharesSubscription = (source: 'llm-policy' | 'call-config', chain: EffectiveModel[]) => {
    const main = chain[0];
    if (!main || !isSubscriptionConnection(subscriptionOf(main))) return;
    const shared = targets.filter(t => sameConnection(t, main));
    if (shared.length === 0) return;
    warnings.push({
      code: 'routing_model_shares_subscription', source, modelId: main.id, providerId: main.provider, connectionId: main.connectionId,
      targetModelIds: shared.map(t => t.id), suggestedModelIds: suggest(main, new Set(chain.map(m => m.id))),
    });
  };

  // The `llm` routing policy: the model and reserves the routing really asks (policy first, router default otherwise).
  const llmPolicy = profile.policies.find(p => p.type === 'llm' && p.enabled);
  if (llmPolicy) {
    const llm = llmRoutingModels(llmPolicy.config, router);
    const chain = chainOf([llm.model, ...llm.fallbackModelIds]);
    sharesSubscription('llm-policy', chain);
    const main = chain[0];
    if (main && isSubscriptionConnection(subscriptionOf(main)) && !chain.slice(1).some(r => !sameConnection(r, main))) {
      warnings.push({
        code: 'routing_model_no_reserve', modelId: main.id, providerId: main.provider, connectionId: main.connectionId,
        reserves: chain.length === 1 ? 'none' : 'same_connection', suggestedModelIds: suggest(main, new Set(chain.map(m => m.id))),
      });
    }
  }

  // The call configuration, when it is on and its `llm` policy is turned on: the same chain rule as the router (ROUT-1086).
  const callLlm = pickCallConfig(profile)?.config.policies?.find(p => p.type === 'llm' && p.enabled);
  if (callLlm) sharesSubscription('call-config', chainOf([callLlm.config?.model, ...(callLlm.config?.fallbackModelIds ?? [])]));

  // Every target on one subscription. Never with the passthrough sentinel: the client's own credential is not known.
  const first = targets[0];
  if (first && !rows.some(row => row.modelId === PASSTHROUGH_MODEL_ID) && isSubscriptionConnection(subscriptionOf(first)) && targets.every(t => sameConnection(t, first))) {
    warnings.push({
      code: 'targets_single_subscription', providerId: first.provider, connectionId: first.connectionId,
      targetModelIds: targets.map(t => t.id), suggestedModelIds: suggest(first, new Set(targets.map(t => t.id))),
    });
  }

  // `quota-throttle` slows the quota models down by moving them in the order, but `quotaLastResort` already puts every
  // quota model last: the policy is on and changes nothing. One warning per quota connection among the targets.
  if (router.quotaLastResort === true && profile.policies.some(p => p.type === 'quota-throttle' && p.enabled)) {
    const byConnection = new Map<string, EffectiveModel[]>();
    for (const t of targets) {
      if (!t.connectionId || !isQuotaModel(connectionById.get(t.connectionId))) continue;
      byConnection.set(t.connectionId, [...(byConnection.get(t.connectionId) ?? []), t]);
    }
    for (const [connectionId, models] of byConnection) {
      warnings.push({ code: 'quota_throttle_no_effect', providerId: models[0]!.provider, connectionId, targetModelIds: models.map(m => m.id), suggestedModelIds: [] });
    }
  }

  return warnings;
}
