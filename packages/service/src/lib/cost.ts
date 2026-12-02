import type { ModelConfig, PricingTier, TokenCost } from '@routerly/shared';

const warnedNoCacheRate = new Set<string>();

/** Per-1M rates that apply to one call. Absent cache rate = billed at the input rate. */
export interface TokenRates {
  inputPerMillion: number;
  outputPerMillion: number;
  cachePerMillion?: number | undefined;
  cacheWritePerMillion?: number | undefined;
}

/** A tier counts only when it measures context tokens and its prices are finite numbers. */
export function isUsableTier(t: PricingTier): boolean {
  return t?.metric === 'context_tokens'
    && Number.isFinite(t.above)
    && Number.isFinite(t.inputPerMillion)
    && Number.isFinite(t.outputPerMillion)
    && (t.cachePerMillion === undefined || Number.isFinite(t.cachePerMillion));
}

/**
 * The prices that apply to a call with `inputTokens` input tokens (cache included).
 *
 * The usable tier with the highest `above` that the input exceeds (strictly) wins, whatever
 * the order in the list; up to `above` the base price applies. A tier has no cache write rate,
 * so its cache writes bill at the tier input rate, not at the base `cacheWritePerMillion`.
 *
 * Every cost path (calculateCost, usage tracker, trace, savings) takes its rates from here.
 */
export function ratesFor(price: TokenCost, inputTokens: number): TokenRates {
  let tier: PricingTier | undefined;
  for (const t of price.pricingTiers ?? []) {
    if (!isUsableTier(t) || !(inputTokens > t.above)) continue;
    if (tier === undefined || t.above > tier.above) tier = t;
  }
  if (tier === undefined) return price;
  return { inputPerMillion: tier.inputPerMillion, outputPerMillion: tier.outputPerMillion, cachePerMillion: tier.cachePerMillion };
}

/**
 * Calculates the cost of a single API call in USD.
 *
 * Returns null when the model has no tracked price (`cost` absent).
 *
 * Rates come from `ratesFor` (pricing tiers by input size, then base price). Token split:
 *  - inputTokens (minus cached and creation) → inputPerMillion
 *  - cachedInputTokens (cache read)          → cachePerMillion  (fallback: inputPerMillion)
 *  - cacheCreationInputTokens (cache write)  → cacheWritePerMillion (fallback: inputPerMillion)
 *  - outputTokens                            → outputPerMillion
 */
export function calculateCost(
  inputTokens: number,
  outputTokens: number,
  model: ModelConfig,
  cachedInputTokens = 0,
  cacheCreationInputTokens = 0,
): number | null {
  const price = model.cost;
  // Price not tracked (ROUT-547): the call has no cost, never a fake 0 (it joins the "calls without a price" count).
  if (price == null) return null;
  const rates = ratesFor(price, inputTokens);
  if (cachedInputTokens > 0 && rates.cachePerMillion === undefined && !warnedNoCacheRate.has(model.id)) {
    warnedNoCacheRate.add(model.id);
    console.warn(`[cost] model "${model.id}" has no cachePerMillion: cache reads are billed at inputPerMillion (may overstate spend). Set cachePerMillion to price them correctly.`);
  }
  const plainInput = inputTokens - cachedInputTokens - cacheCreationInputTokens;
  const inputCost        = (plainInput               / 1_000_000) * rates.inputPerMillion;
  const cachedCost       = (cachedInputTokens         / 1_000_000) * (rates.cachePerMillion       ?? rates.inputPerMillion);
  const cacheCreateCost  = (cacheCreationInputTokens  / 1_000_000) * (rates.cacheWritePerMillion  ?? rates.inputPerMillion);
  const outputCost       = (outputTokens              / 1_000_000) * rates.outputPerMillion;
  return Math.round((inputCost + cachedCost + cacheCreateCost + outputCost) * 1_000_000_000) / 1_000_000_000;
}
