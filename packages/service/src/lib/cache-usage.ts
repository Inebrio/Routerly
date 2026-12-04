/**
 * The one reader of the cache fields of a provider `usage` object (ROUT-1135).
 * Only numbers the provider sent are returned (0 included): an absent or null
 * field stays absent, it is never turned into 0.
 */
export interface CacheUsage {
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
}

function first(...values: unknown[]): number | undefined {
  return values.find((v): v is number => typeof v === 'number' && Number.isFinite(v));
}

/**
 * Shapes read: chat completions (`prompt_tokens_details`, also how the Anthropic and
 * Bedrock adapters report theirs), DeepSeek (`prompt_cache_hit_tokens`), the Responses
 * API (`input_tokens_details`), Anthropic (`cache_*_input_tokens`) and Bedrock Converse
 * (`cacheReadInputTokens` / `cacheWriteInputTokens`).
 */
export function readCacheUsage(usage: unknown): CacheUsage {
  if (!usage || typeof usage !== 'object') return {};
  const u = usage as Record<string, unknown> & {
    prompt_tokens_details?: Record<string, unknown> | null;
    input_tokens_details?: Record<string, unknown> | null;
  };
  const read = first(
    u.prompt_tokens_details?.['cached_tokens'],
    u.input_tokens_details?.['cached_tokens'],
    u['prompt_cache_hit_tokens'],
    u['cache_read_input_tokens'],
    u['cacheReadInputTokens'],
  );
  const write = first(
    u.prompt_tokens_details?.['cache_creation_tokens'],
    u['cache_creation_input_tokens'],
    u['cacheWriteInputTokens'],
  );
  return {
    ...(read !== undefined ? { cachedInputTokens: read } : {}),
    ...(write !== undefined ? { cacheCreationInputTokens: write } : {}),
  };
}

/** Chat-completions `prompt_tokens_details` for an adapter that translates another cache shape. */
export function promptTokensDetails(c: CacheUsage): { prompt_tokens_details?: { cached_tokens?: number; cache_creation_tokens?: number } } {
  if (c.cachedInputTokens === undefined && c.cacheCreationInputTokens === undefined) return {};
  return {
    prompt_tokens_details: {
      ...(c.cachedInputTokens !== undefined ? { cached_tokens: c.cachedInputTokens } : {}),
      ...(c.cacheCreationInputTokens !== undefined ? { cache_creation_tokens: c.cacheCreationInputTokens } : {}),
    },
  };
}
