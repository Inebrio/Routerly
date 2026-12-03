import type { ModelConfig, ResilienceKey } from '@routerly/shared';

/**
 * Derives the two resilience keys (connection, model) from a ModelConfig.
 * Used by the router pre-filter and executor to look up circuit-breaker, cooldown, and lockout state.
 * The connection is the unit that fails as a whole (one endpoint, one key); a model is one instance on it.
 *
 * @param model The model configuration to derive keys from
 * @returns An object containing connection and model resilience keys
 */
export function resilienceKeys(
  model: ModelConfig,
): {
  connection: ResilienceKey;
  model: ResilienceKey;
} {
  return {
    connection: {
      level: 'connection',
      id: (model as { connectionId?: string }).connectionId ?? model.provider,
    },
    model: {
      level: 'model',
      id: model.id,
    },
  };
}
