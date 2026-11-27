import { getProviderDescriptor } from '../provider/descriptor.js';
import { readConfig, writeConfig } from './loader.js';
import { backupConfigFile } from './backup.js';
import { logAudit } from '../audit/logger.js';

/**
 * ROUT-547: OmniRoute is a provider of its own, and a price that is not tracked is an absent `cost`, not a 0.
 *  1. A `custom` connection named "omniroute" (what the old guide asked for) becomes provider `omniroute`: same
 *     adapter, endpoint and key, same ids (models keep their slug), `providerName` removed.
 *  2. A 0/0 price with no tiers or cache rates on an OmniRoute or decision-provider model was forced by the old
 *     mandatory field and the old guide called it "not tracked": the cost is removed. Every other 0 (Ollama...)
 *     stays 0 = free.
 * Backs up connections.json / instances.json before writing and audits what it changed. Idempotent by data: a
 * second run finds nothing to do. Returns the number of records changed.
 */
export async function migrateOmniroute(): Promise<number> {
  const [connections, instances] = await Promise.all([readConfig('connections'), readConfig('instances')]);

  let connChanged = 0;
  const nextConnections = connections.map((c) => {
    if (c.providerId !== 'custom' || c.providerName?.trim().toLowerCase() !== 'omniroute') return c;
    connChanged++;
    const { providerName: _n, ...rest } = c;
    return { ...rest, providerId: 'omniroute' as const };
  });
  if (connChanged > 0) {
    await backupConfigFile('connections', 'pre-omniroute');
    await writeConfig('connections', nextConnections);
  }

  const providerOf = new Map(nextConnections.map((c) => [c.id, c.providerId]));
  let costChanged = 0;
  const nextInstances = instances.map((i) => {
    const c = i.cost;
    if (!c || c.inputPerMillion !== 0 || c.outputPerMillion !== 0) return i;
    if (c.cachePerMillion !== undefined || c.cacheWritePerMillion !== undefined || c.pricingTiers?.length) return i;
    const providerId = providerOf.get(i.connectionId);
    const forced = providerId === 'omniroute' || (providerId !== undefined && getProviderDescriptor(providerId)?.nativeCapabilities.decision === true);
    if (!forced) return i;
    costChanged++;
    const { cost: _c, ...rest } = i;
    return rest;
  });
  if (costChanged > 0) {
    await backupConfigFile('instances', 'pre-price-untracked');
    await writeConfig('instances', nextInstances);
  }

  if (connChanged + costChanged > 0) {
    void logAudit({
      userId: 'system', email: 'system', endpoint: 'startup migration', action: 'config:migrate', result: 'success',
      details: { migration: 'omniroute-rout-547', connectionsMigrated: connChanged, pricesMadeUntracked: costChanged },
    });
  }
  return connChanged + costChanged;
}
