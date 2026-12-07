import { providersConf, quotaModelReason, type ProviderConnection, type QuotaModelReason } from '@routerly/shared';
import { averagePricePerMillion } from '../../lib/cost.js';
import { catalogFetcher } from '../catalog/fetcher.js';
import { defaultUpstreamModelId } from '../provider/resolve.js';

/** Pay-per-use provider that publishes the list price of the same upstream ids a subscription serves. */
const PAY_PER_USE_TWIN: Partial<Record<string, string>> = {
  'anthropic-oauth': 'anthropic',
  'openai-oauth': 'openai',
};

/** The price `cheapest` compares for a quota model, and where it comes from. */
export type QuotaPrice = { reason: QuotaModelReason } & (
  | { priceUnknown?: undefined; pricePerMillion: number; costFrom: 'quotaCost' | 'model'; priceProvider?: string }
  | { priceUnknown: true }
);

type CatalogEntries = Partial<Record<string, { models?: { id: string; input?: number; output?: number }[] }>>;

/** Public price of `upstreamId` at `providerId`: the catalog held in memory, then the bundled provider list. Never 0. */
function listPrice(providerId: string, upstreamId: string): number | null {
  for (const catalog of [catalogFetcher.peek() as CatalogEntries | null, providersConf as unknown as CatalogEntries]) {
    const entry = catalog?.[providerId]?.models?.find(m => m.id === upstreamId);
    const price = averagePricePerMillion({ inputPerMillion: entry?.input, outputPerMillion: entry?.output });
    if (price !== null && price > 0) return price;
  }
  return null;
}

/**
 * Price of a quota model (ROUT-1061), or null when the connection is pay-per-use (then the model's own price
 * applies, 0 included). In order: the connection's `quotaCost` (0 is the operator's own choice), the model's
 * price when above 0, the public pay-per-use price of the same upstream id. Otherwise unknown: a 0 price on a
 * subscription model means "included in the plan", never "free". Reads memory only, no network.
 */
export function resolveQuotaPrice(
  model: { id: string; upstreamModelId?: string | undefined; cost?: { inputPerMillion?: number; outputPerMillion?: number } | undefined },
  connection: ProviderConnection | undefined,
): QuotaPrice | null {
  const reason = quotaModelReason(connection);
  if (reason === null || !connection) return null;

  const configured = averagePricePerMillion(connection.quotaCost);
  if (configured !== null) return { reason, pricePerMillion: configured, costFrom: 'quotaCost' };

  const own = averagePricePerMillion(model.cost);
  if (own !== null && own > 0) return { reason, pricePerMillion: own, costFrom: 'model' };

  const twin = PAY_PER_USE_TWIN[connection.providerId];
  const upstreamId = model.upstreamModelId && model.upstreamModelId !== model.id ? model.upstreamModelId : defaultUpstreamModelId(model.id);
  const listed = twin ? listPrice(twin, upstreamId) : null;
  if (twin && listed !== null) return { reason, pricePerMillion: listed, costFrom: 'model', priceProvider: twin };

  return { reason, priceUnknown: true };
}
