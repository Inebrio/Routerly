import type { EmbeddingProvider, EmbeddingProviderType } from './types.js';
import { OpenAIEmbeddingProvider } from './openai.js';
import { OllamaEmbeddingProvider } from './ollama.js';

export type { EmbeddingProvider, EmbeddingProviderType };
export type { EmbeddingProviderConfig } from './types.js';

/** Embedding dialect of a provider: Ollama's /api/embed for the local and the cloud Ollama, OpenAI-compatible otherwise. */
export function embeddingTypeFor(provider: string): EmbeddingProviderType {
  return provider === 'ollama' || provider === 'ollama-cloud' ? 'ollama' : 'openai';
}

export function getEmbeddingProvider(
  type: EmbeddingProviderType,
  endpoint?: string,
  apiKey?: string,
): EmbeddingProvider {
  switch (type) {
    case 'openai':
      return new OpenAIEmbeddingProvider(endpoint, apiKey);
    case 'ollama':
      return new OllamaEmbeddingProvider(endpoint, apiKey);
    default: {
      const _exhaustive: never = type;
      throw new Error(`Unknown embedding provider type: "${String(_exhaustive)}"`);
    }
  }
}
