import { SUBSCRIPTION_PROVIDERS, type ModelInstance, type ProviderConnection, type UsageRecord } from '@routerly/shared';

/**
 * The one read of `billing` on usage records (ROUT-1337). Records are never rewritten: this returns a new array where
 * a record that changes is a copy and every other record is the same object, so the in-memory mirror stays untouched.
 *
 * - A record carrying `billing` but a price above 0 (a 0.6.2 record of an oauth model that had a price) loses it.
 * - A record without it is marked `subscription` when its instance still exists, that instance's connection is a
 *   subscription provider now, and the call was priced at 0 (or, with no price stored, the model was resolved).
 *   The record keeps only `modelId`, so a connection changed after the call is judged by what it is today:
 *   not a subscription provider (or no connection) leaves the record as it is.
 * - A deleted model, a passthrough call or an unknown instance stays as it is.
 */
export function withBilling(
  records: UsageRecord[],
  cfg: { instances: ModelInstance[]; connections: ProviderConnection[] },
): UsageRecord[] {
  const providerOf = new Map<string, string>();
  for (const i of cfg.instances) {
    const providerId = cfg.connections.find(c => c.id === i.connectionId)?.providerId;
    if (providerId) providerOf.set(i.id, providerId);
  }
  return records.map(r => {
    const priced = (r.cost ?? 0) > 0 || (r.priceInput ?? 0) > 0 || (r.priceOutput ?? 0) > 0;
    if (r.billing) {
      if (!priced) return r;
      const { billing: _billing, ...rest } = r;
      return rest;
    }
    const provider = providerOf.get(r.modelId);
    if (!provider || !(SUBSCRIPTION_PROVIDERS as readonly string[]).includes(provider) || priced) return r;
    const zeroPrice = r.priceInput === 0 && r.priceOutput === 0;
    const noPrice = r.priceInput === undefined && r.priceOutput === undefined && r.modelResolved === true;
    return zeroPrice || noPrice ? { ...r, billing: 'subscription' as const } : r;
  });
}
