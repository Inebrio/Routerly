import { getProviderDescriptor } from './descriptor.js';
import { normalizeCapabilities, providersConf, thinkingAllowed, thinkingLevelAllowed, type ModelInstance, type ProviderConnection, type EffectiveModel, type Provider, type PrivacyMetadata } from '@routerly/shared';

/** Registry id "openai/gpt-4o" → upstream name "gpt-4o". Ids without a slash are returned as-is. */
export function defaultUpstreamModelId(id: string): string {
  const i = id.indexOf('/');
  return i < 0 ? id : id.slice(i + 1);
}

/** Endpoint used when a connection has none (CLI/API-created), so lanes never see an empty URL. */
const DEFAULT_ENDPOINTS: Partial<Record<string, string>> = {
  anthropic: 'https://api.anthropic.com',
  'anthropic-oauth': 'https://api.anthropic.com',
  'anthropic-web': 'https://claude.ai',
  deepseek: 'https://api.deepseek.com/v1',
  groq: 'https://api.groq.com/openai/v1',
  together: 'https://api.together.xyz/v1',
  perplexity: 'https://api.perplexity.ai',
  xai: 'https://api.x.ai/v1',
  mistral: 'https://api.mistral.ai/v1',
  cohere: 'https://api.cohere.ai/compatibility/v1',
  fireworks: 'https://api.fireworks.ai/inference/v1',
  cerebras: 'https://api.cerebras.ai/v1',
  deepinfra: 'https://api.deepinfra.com/v1/openai',
  zerogpu: 'https://api.zerogpu.ai/v1',
  typesafe: providersConf.typesafe.endpoint,
  omniroute: providersConf.omniroute.endpoint,
  'ollama-cloud': providersConf['ollama-cloud'].endpoint,
  minimax: providersConf.minimax.endpoint,
};

/** Endpoint a connection talks to: its own, or the default of its provider (CLI/API-created ones may have none). */
export function connectionEndpoint(connection: Pick<ProviderConnection, 'providerId' | 'endpoint'>): string | undefined {
  return connection.endpoint || DEFAULT_ENDPOINTS[connection.providerId];
}

/**
 * Resolve a ModelInstance + ProviderConnection into an EffectiveModel (ModelConfig-shaped).
 * Maps connection credentials and instance fields to produce a runtime representation
 * ready for adapter consumption.
 */
export function resolveEffectiveModel(
  instance: ModelInstance,
  connection: ProviderConnection,
): EffectiveModel {
  // upstreamModelId equal to the full registry id is the pre-ROUT-283 default (ROUT-275 regression):
  // never a real provider model name, so normalise it on read for already-stored configs.
  const upstreamModelId =
    instance.upstreamModelId === instance.id ? defaultUpstreamModelId(instance.id) : instance.upstreamModelId;
  const result: EffectiveModel = {
    id: instance.id,
    name: upstreamModelId,
    provider: connection.providerId as Provider,
    connectionId: connection.id,
    connectionEnabled: connection.enabled !== false,
    // OAuth only: a 401 names the connection whose token was refused (ROUT-935). Derived, never stored.
    ...(getProviderDescriptor(connection.providerId)?.supportLevel === 'oauth' ? { connectionLabel: connection.label } : {}),
    // Derived like connectionLabel, never stored: only the explicit opt-out is carried (ROUT-1199).
    ...(connection.quota?.header === false ? { quotaHeader: false as const } : {}),
    endpoint: connectionEndpoint(connection),
    ...((connection.credentials as Partial<EffectiveModel>) || {}),
    upstreamModelId,
    ...(instance.cost !== undefined ? { cost: instance.cost } : {}),
    contextWindow: instance.contextWindow,
  };

  if (instance.timeout !== undefined) {
    result.timeout = instance.timeout;
  }

  if (instance.limits !== undefined) {
    result.limits = instance.limits;
  }

  if (instance.capabilities !== undefined) {
    result.capabilities = normalizeCapabilities(instance.capabilities);
  }

  // What the server declares wins at runtime over a stored reasoning default it excludes, with the same two
  // predicates the write rule uses (reasoningSettingError). The stored instance is not changed (ROUT-1322).
  if (instance.detectedDefaults !== undefined) {
    result.detectedDefaults = instance.detectedDefaults;
    const caps = result.capabilities;
    if (caps?.thinking === true && !thinkingAllowed(instance.detectedDefaults)) result.capabilities = { ...caps, thinking: false };
    const level = result.capabilities?.thinkingLevel;
    if (level !== undefined && !thinkingLevelAllowed(level, instance.detectedDefaults)) {
      const { thinkingLevel: _dropped, ...rest } = result.capabilities!;
      result.capabilities = rest;
    }
  }

  if (instance.conformance !== undefined) {
    result.conformance = instance.conformance;
  }

  // Decision models are flagged by their provider, so a client cannot forget (or fake) the flag.
  if (getProviderDescriptor(connection.providerId)?.nativeCapabilities.decision === true) {
    result.capabilities = { ...result.capabilities, decision: true };
  }

  if (instance.fieldOverrides !== undefined) {
    result.fieldOverrides = instance.fieldOverrides;
  }

  if (instance.catalogDefaults !== undefined) {
    result.catalogDefaults = instance.catalogDefaults;
  }

  if (instance.privacy !== undefined) {
    result.privacy = instance.privacy;
  }

  // Per property: the instance's claim, else the connection's. Absent everywhere = unknown.
  const effectivePrivacy: PrivacyMetadata = { ...connection.privacy, ...instance.privacy };
  if (Object.keys(effectivePrivacy).length > 0) {
    result.effectivePrivacy = effectivePrivacy;
  }
  if (instance.enabled !== undefined) result.enabled = instance.enabled;
  if (instance.source !== undefined) result.source = instance.source;
  if (instance.isNew !== undefined) result.isNew = instance.isNew;
  if (instance.unavailable !== undefined) result.unavailable = instance.unavailable;
  if (instance.unavailableBy !== undefined) result.unavailableBy = instance.unavailableBy;

  return result;
}
