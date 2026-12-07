import type { ProviderConnection } from './types/config.js';
import { quotaWindowKind } from './types/config.js';

/** Providers whose models are served by a subscription (a plan with its own quota), not pay-per-use. */
export const SUBSCRIPTION_PROVIDERS = ['anthropic-oauth', 'openai-oauth', 'github-copilot'] as const;

/** Why the models of a connection draw on a quota (ROUT-1059). */
export type QuotaModelReason = 'subscription' | 'flag' | 'declared-window';

/**
 * The one definition of a quota-based ("a quota model") connection (ROUT-1059), or null when its models are
 * pay-per-use. Order: `quotaBased: false` excludes always; `quotaBased: true` includes; then a subscription
 * provider; then a declared window that is not rolling (rate-limit windows are not quota).
 * Read it through `isQuotaModel`; the reason is shown in the trace.
 */
export function quotaModelReason(
  connection: Pick<ProviderConnection, 'providerId' | 'quotaBased' | 'quota'> | undefined,
): QuotaModelReason | null {
  if (!connection) return null;
  if (connection.quotaBased === false) return null;
  if (connection.quotaBased === true) return 'flag';
  if ((SUBSCRIPTION_PROVIDERS as readonly string[]).includes(connection.providerId)) return 'subscription';
  if (connection.quota?.declared?.some(w => quotaWindowKind(w.window) !== 'rolling')) return 'declared-window';
  return null;
}

/** True when the models of this connection draw on a quota (see `quotaModelReason`). */
export const isQuotaModel = (connection: Parameters<typeof quotaModelReason>[0]): boolean => quotaModelReason(connection) !== null;
