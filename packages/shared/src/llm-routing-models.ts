import type { RouterConfig } from './types/config.js';

/** Bounds of the `llm` policy's own time budget (`config.timeoutMs`), in milliseconds. */
export const LLM_ROUTING_TIMEOUT_MIN_MS = 500;
export const LLM_ROUTING_TIMEOUT_MAX_MS = 120_000;

/** What the `llm` routing policy asks, after the one precedence rule (ROUT-1118). */
export interface LlmRoutingModels {
  /** Main routing model. Undefined = nothing configured: the policy cannot run. */
  model: string | undefined;
  /** Reserve models, tried in order when the main one gives no usable answer. */
  fallbackModelIds: string[];
  /** Whole time budget of the policy; absent = each model keeps its own timeout (the behaviour before ROUT-1118). */
  timeoutMs: number | undefined;
  /** Where the main model comes from: the policy itself or the router (deprecated field). */
  source: 'policy' | 'router';
}

/**
 * The one precedence of the `llm` routing policy: the policy's own model and reserves win, the router's
 * `routingModelId` / `fallbackRoutingModelIds` are the defaults. No migration and no policy is switched on by it.
 * Used by the policy, the privacy destinations, the effective routing and the route preview.
 */
export function llmRoutingModels(
  config: { routingModelId?: unknown; fallbackModelIds?: unknown; timeoutMs?: unknown } | undefined | null,
  router: Pick<RouterConfig, 'routingModelId' | 'fallbackRoutingModelIds'> | undefined,
): LlmRoutingModels {
  const ownModel = typeof config?.routingModelId === 'string' && config.routingModelId !== '' ? config.routingModelId : undefined;
  const model = ownModel ?? (router?.routingModelId || undefined);
  const declared = Array.isArray(config?.fallbackModelIds)
    ? (config.fallbackModelIds as unknown[]).filter((id): id is string => typeof id === 'string' && id !== '')
    : (router?.fallbackRoutingModelIds ?? []);
  // The main model is never its own reserve and a reserve is tried once: the list the policy runs is the list exposed.
  const fallbackModelIds = declared.filter((id, i) => id !== model && declared.indexOf(id) === i);
  const timeoutMs = typeof config?.timeoutMs === 'number' ? config.timeoutMs : undefined;
  return { model, fallbackModelIds, timeoutMs, source: ownModel !== undefined ? 'policy' : 'router' };
}
