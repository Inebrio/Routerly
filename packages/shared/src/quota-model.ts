import type { ProviderConnection, QuotaReading, TokenCost } from './types/config.js';
import { isPeriodQuotaKind, quotaWindowKind } from './types/config.js';

/** Providers whose models are served by a subscription (a plan with its own quota), not pay-per-use. */
export const SUBSCRIPTION_PROVIDERS = ['anthropic-oauth', 'openai-oauth', 'github-copilot'] as const;

/** Why the models of a connection draw on a quota (ROUT-1059). */
export type QuotaModelReason = 'subscription' | 'flag' | 'declared-window';

/**
 * The one definition of a quota-based ("a quota model") connection (ROUT-1059), or null when its models are
 * pay-per-use. Order: `quotaBased: false` excludes always; `quotaBased: true` includes; then a subscription
 * provider; then a declared window of a period (rate-limit windows and prepaid balances are not quota).
 * Read it through `isQuotaModel`; the reason is shown in the trace.
 */
export function quotaModelReason(
  connection: Pick<ProviderConnection, 'providerId' | 'quotaBased' | 'quota'> | undefined,
): QuotaModelReason | null {
  if (!connection) return null;
  if (connection.quotaBased === false) return null;
  if (connection.quotaBased === true) return 'flag';
  if ((SUBSCRIPTION_PROVIDERS as readonly string[]).includes(connection.providerId)) return 'subscription';
  if (connection.quota?.declared?.some(w => isPeriodQuotaKind(quotaWindowKind(w.window)))) return 'declared-window';
  return null;
}

/** True when the models of this connection draw on a quota (see `quotaModelReason`). */
export const isQuotaModel = (connection: Parameters<typeof quotaModelReason>[0]): boolean => quotaModelReason(connection) !== null;

type Rates = { inputPerMillion?: number; outputPerMillion?: number; cachePerMillion?: number; cacheWritePerMillion?: number };
const zeroRates = (r: Rates & { pricingTiers?: Rates[] }): boolean =>
  !r.inputPerMillion && !r.outputPerMillion && !r.cachePerMillion && !r.cacheWritePerMillion && (r.pricingTiers ?? []).every(zeroRates);

/**
 * The one definition of a subscription model (ROUT-1337): served by a subscription provider AND with no price
 * above 0 anywhere (base, cache, tiers, time-of-day windows). No price at all counts as none (Copilot).
 * A subscription provider model with a price is billed per use: it is not a subscription model.
 */
export function isSubscriptionModel(model: { provider: string; cost?: (Rates & Partial<Pick<TokenCost, 'pricingTiers' | 'pricingSchedule'>>) | null }): boolean {
  if (!(SUBSCRIPTION_PROVIDERS as readonly string[]).includes(model.provider)) return false;
  const c = model.cost;
  return !c || (zeroRates(c) && (c.pricingSchedule ?? []).every(zeroRates));
}

/**
 * Free part of a quota window, 0-1: the one measure of how tight it is (`quota-reserve` and the dashboard).
 * Null without a ceiling; a prepaid balance with no ceiling is used up, not unknown.
 */
export function quotaRemainingShare(w: Pick<QuotaReading, 'kind' | 'limit' | 'remaining'>): number | null {
  if (w.limit > 0) return w.remaining / w.limit;
  return w.kind === 'balance' ? 0 : null;
}
