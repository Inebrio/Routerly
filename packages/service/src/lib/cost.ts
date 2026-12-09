import { activeWindow, isUsableTier, usableSchedule, validatePricingSchedule, windowLabel } from '@routerly/shared';
import type { ModelConfig, PricingTier, TokenCost } from '@routerly/shared';

export { isUsableTier };

const warnedNoCacheRate = new Set<string>();
const warnedBadSchedule = new Set<string>();

/** Per-1M rates that apply to one call. Absent cache rate = billed at the input rate. */
export interface TokenRates {
  inputPerMillion: number;
  outputPerMillion: number;
  cachePerMillion?: number | undefined;
  cacheWritePerMillion?: number | undefined;
  /** Label of the time-of-day price window that applies (ROUT-1041). Absent = base price. */
  window?: string;
}

/**
 * The one comparable price of a model at `at`: the average of the input and output price (of the
 * time-of-day window active then, else the base price), USD per 1M tokens. 0 is a free model.
 * Null = unknown (one of the two is absent or not a finite non-negative number): an unknown price is
 * never read as 0 and cannot be compared. Pricing tiers are not applied.
 */
export function averagePricePerMillion(cost: { inputPerMillion?: unknown; outputPerMillion?: unknown; pricingSchedule?: unknown } | undefined, at: Date): number | null {
  const known = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const window = activeWindow(cost as Partial<TokenCost> | undefined, at)?.window;
  const { inputPerMillion: input, outputPerMillion: output } = window ?? cost ?? {};
  return known(input) && known(output) ? (input + output) / 2 : null;
}

/**
 * The prices that apply to a call with `inputTokens` input tokens (cache included) started at `at`.
 *
 * A time-of-day window active at `at` replaces the base price and the model tiers with its own
 * prices and tiers; outside every window the base price and the model tiers apply.
 * The usable tier with the highest `above` that the input exceeds (strictly) wins, whatever
 * the order in the list; up to `above` the (window or base) price applies. A tier has no cache write
 * rate, so its cache writes bill at the tier input rate, not at the base `cacheWritePerMillion`.
 *
 * Every cost path (calculateCost, usage tracker, trace, savings) takes its rates from here.
 */
export function ratesFor(price: TokenCost, inputTokens: number, at: Date): TokenRates {
  const active = activeWindow(price, at);
  const source = active?.window ?? price;
  let tier: PricingTier | undefined;
  for (const t of source.pricingTiers ?? []) {
    if (!isUsableTier(t) || !(inputTokens > t.above)) continue;
    if (tier === undefined || t.above > tier.above) tier = t;
  }
  if (tier === undefined && !active) return price;
  const rates: TokenRates = tier
    ? { inputPerMillion: tier.inputPerMillion, outputPerMillion: tier.outputPerMillion, cachePerMillion: tier.cachePerMillion }
    : { inputPerMillion: source.inputPerMillion, outputPerMillion: source.outputPerMillion, cachePerMillion: source.cachePerMillion, cacheWritePerMillion: source.cacheWritePerMillion };
  if (active) rates.window = windowLabel(active.window);
  return rates;
}

/**
 * Calculates the cost of a single API call in USD.
 *
 * Returns null when the model has no tracked price (`cost` absent).
 *
 * Rates come from `ratesFor` (time-of-day window at `at`, the call start; then pricing tiers by input
 * size; then base price). Token split:
 *  - inputTokens (minus cached and creation) → inputPerMillion
 *  - cachedInputTokens (cache read)          → cachePerMillion  (fallback: inputPerMillion)
 *  - cacheCreationInputTokens (cache write)  → cacheWritePerMillion (fallback: inputPerMillion)
 *  - outputTokens                            → outputPerMillion
 */
export function calculateCost(
  inputTokens: number,
  outputTokens: number,
  model: ModelConfig,
  at: Date,
  cachedInputTokens = 0,
  cacheCreationInputTokens = 0,
): number | null {
  const price = model.cost;
  // Price not tracked (ROUT-547): the call has no cost, never a fake 0 (it joins the "calls without a price" count).
  if (price == null) return null;
  warnIfBadSchedule(model.id, price);
  const rates = ratesFor(price, inputTokens, at);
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

/** A hand-written config with an invalid schedule costs at the base price; say so once per model. */
export function warnIfBadSchedule(modelId: string, price: TokenCost): void {
  if (!price.pricingSchedule?.length || warnedBadSchedule.has(modelId) || usableSchedule(price)) return;
  const issue = validatePricingSchedule(price)[0];
  if (!issue) return;
  warnedBadSchedule.add(modelId);
  console.warn(`[cost] model "${modelId}" has an invalid pricingSchedule (${issue.path}: ${issue.message}): price windows ignored, base price applies`);
}
