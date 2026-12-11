import {
  providersConf, quotaModelReason,
  type EffectiveQuotaWeight, type EffectiveQuotaWeights, type ProviderConnection, type QuotaModelReason, type QuotaWeights,
} from '@routerly/shared';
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

type CatalogModel = { id: string; input?: number; output?: number; cache?: number; cacheWrite?: number };
type CatalogEntries = Partial<Record<string, { models?: CatalogModel[] }>>;

/** Catalog entries of `upstreamId` at `providerId`: the catalog held in memory first, then the bundled provider list. */
function listEntries(providerId: string, upstreamId: string): CatalogModel[] {
  const found: CatalogModel[] = [];
  for (const catalog of [catalogFetcher.peek() as CatalogEntries | null, providersConf as unknown as CatalogEntries]) {
    const entry = catalog?.[providerId]?.models?.find(m => m.id === upstreamId);
    if (entry) found.push(entry);
  }
  return found;
}

/** Public price of `upstreamId` at `providerId`: the catalog held in memory, then the bundled provider list. Never 0. */
function listPrice(providerId: string, upstreamId: string): number | null {
  for (const entry of listEntries(providerId, upstreamId)) {
    const price = averagePricePerMillion({ inputPerMillion: entry.input, outputPerMillion: entry.output }, new Date());
    if (price !== null && price > 0) return price;
  }
  return null;
}

type QuotaModel = {
  id: string;
  upstreamModelId?: string | undefined;
  cost?: { inputPerMillion?: number; outputPerMillion?: number; cachePerMillion?: number; cacheWritePerMillion?: number } | undefined;
};

function upstreamIdOf(model: QuotaModel): string {
  return model.upstreamModelId && model.upstreamModelId !== model.id ? model.upstreamModelId : defaultUpstreamModelId(model.id);
}

/**
 * Price of a quota model (ROUT-1061), or null when the connection is pay-per-use (then the model's own price
 * applies, 0 included). In order: the connection's `quotaCost` (0 is the operator's own choice), the model's
 * price when above 0, the public pay-per-use price of the same upstream id. Otherwise unknown: a 0 price on a
 * subscription model means "included in the plan", never "free". Reads memory only, no network.
 */
export function resolveQuotaPrice(
  model: QuotaModel,
  connection: ProviderConnection | undefined,
  at: Date = new Date(),
): QuotaPrice | null {
  const reason = quotaModelReason(connection);
  if (reason === null || !connection) return null;

  const configured = averagePricePerMillion(connection.quotaCost, at);
  if (configured !== null) return { reason, pricePerMillion: configured, costFrom: 'quotaCost' };

  const own = averagePricePerMillion(model.cost, at);
  if (own !== null && own > 0) return { reason, pricePerMillion: own, costFrom: 'model' };

  const twin = PAY_PER_USE_TWIN[connection.providerId];
  const listed = twin ? listPrice(twin, upstreamIdOf(model)) : null;
  if (twin && listed !== null) return { reason, pricePerMillion: listed, costFrom: 'model', priceProvider: twin };

  return { reason, priceUnknown: true };
}

const isWeight = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/**
 * Effective quota weights of one model of a connection (ROUT-1258), per component: the weight set on the
 * connection (0 included), else the ratio of the model base price to its input price, else unknown. The price
 * is the model's own when its input price is above 0, else the list price of the pay-per-use twin (the same
 * chain as `resolveQuotaPrice`, without `quotaCost`). A component without a price is unknown, never 1:1.
 * Weights never make a connection quota-based (`isQuotaModel`). Reads memory only, no network.
 */
export function effectiveQuotaWeights(model: QuotaModel, connection: ProviderConnection | undefined): EffectiveQuotaWeights {
  let price: { input: number; output?: number | undefined; cacheRead?: number | undefined; cacheWrite?: number | undefined } | null = null;
  let priceProvider: string | undefined;
  const own = model.cost;
  if (own && isWeight(own.inputPerMillion) && own.inputPerMillion > 0) {
    price = { input: own.inputPerMillion, output: own.outputPerMillion, cacheRead: own.cachePerMillion, cacheWrite: own.cacheWritePerMillion };
  } else {
    const twin = connection ? PAY_PER_USE_TWIN[connection.providerId] : undefined;
    const entry = twin ? listEntries(twin, upstreamIdOf(model)).find(e => isWeight(e.input) && e.input > 0) : undefined;
    if (twin && entry?.input) {
      price = { input: entry.input, output: entry.output, cacheRead: entry.cache, cacheWrite: entry.cacheWrite };
      priceProvider = twin;
    }
  }

  const set: QuotaWeights = connection?.quota?.weights ?? {};
  const weight = (key: keyof QuotaWeights): EffectiveQuotaWeight => {
    const own = set[key];
    if (isWeight(own)) return { value: own, origin: 'set' };
    const component = price?.[key];
    if (!price || !isWeight(component)) return { value: null, origin: 'unknown' };
    // Rounded so that 0.3 / 3 reads 0.1, not 0.09999999999999999.
    const value = Math.round((component / price.input) * 1e6) / 1e6;
    return priceProvider ? { value, origin: 'price', priceProvider } : { value, origin: 'price' };
  };
  return { modelId: model.id, input: weight('input'), output: weight('output'), cacheRead: weight('cacheRead'), cacheWrite: weight('cacheWrite') };
}
