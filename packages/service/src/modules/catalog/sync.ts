import { normalizeCapabilities, type CatalogField, type CatalogDefaults } from '@routerly/shared';
import { catalogFetcher } from './fetcher.js';
import { readConfig, writeConfig } from '../config/loader.js';
import { listEffectiveModelsIncludingDisabled } from '../provider/list-effective.js';

export async function syncModelsFromCatalog(pkgVersion: string): Promise<boolean> {
  // catalog cross-ref: sync disabled-connection models too, in case they get re-enabled later
  const [catalog, models] = await Promise.all([
    catalogFetcher.get(pkgVersion),
    listEffectiveModelsIncludingDisabled(),
  ]);

  let changed = false;
  const changedIds = new Set<string>();

  for (const model of models) {
    const providerEntry = catalog[model.provider];
    if (!providerEntry) continue;

    const lookupId = model.upstreamModelId ?? (model.id.includes('/') ? model.id.split('/').slice(1).join('/') : model.id);
    const entry = providerEntry.models.find(m => m.id === lookupId);
    if (!entry) continue;

    const catalogDefaults: CatalogDefaults = {
      inputPerMillion: entry.input,
      outputPerMillion: entry.output,
      ...(entry.cache !== undefined ? { cachePerMillion: entry.cache } : {}),
      ...(entry.cacheWrite !== undefined ? { cacheWritePerMillion: entry.cacheWrite } : {}),
      ...(entry.pricingTiers?.length ? {
        pricingTiers: entry.pricingTiers.map(t => ({
          metric: t.metric,
          above: t.above,
          inputPerMillion: t.input,
          outputPerMillion: t.output,
          ...(t.cache !== undefined ? { cachePerMillion: t.cache } : {}),
        })),
      } : {}),
      ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
      ...(entry.capabilities !== undefined ? { capabilities: normalizeCapabilities(entry.capabilities) } : {}),
    };

    const overrides: Partial<Record<CatalogField, boolean>> = model.fieldOverrides ?? {};
    const isOverridden = (field: CatalogField): boolean => (overrides as Record<string, boolean | undefined>)[field] === true;

    let modelChanged = false;

    if (!isOverridden('inputPerMillion')) {
      if (model.cost.inputPerMillion !== catalogDefaults.inputPerMillion) {
        model.cost.inputPerMillion = catalogDefaults.inputPerMillion!;
        modelChanged = true;
      }
    }
    if (!isOverridden('outputPerMillion')) {
      if (model.cost.outputPerMillion !== catalogDefaults.outputPerMillion) {
        model.cost.outputPerMillion = catalogDefaults.outputPerMillion!;
        modelChanged = true;
      }
    }
    // A field the catalog no longer carries is removed from the model (unless overridden).
    for (const field of ['cachePerMillion', 'cacheWritePerMillion'] as const) {
      if (isOverridden(field)) continue;
      if (model.cost[field] !== catalogDefaults[field]) {
        if (catalogDefaults[field] === undefined) delete model.cost[field];
        else model.cost[field] = catalogDefaults[field];
        modelChanged = true;
      }
    }
    if (!isOverridden('pricingTiers') && JSON.stringify(model.cost.pricingTiers) !== JSON.stringify(catalogDefaults.pricingTiers)) {
      if (catalogDefaults.pricingTiers === undefined) delete model.cost.pricingTiers;
      else model.cost.pricingTiers = catalogDefaults.pricingTiers;
      modelChanged = true;
    }
    // contextWindow is required on the model: 0 means unknown.
    if (!isOverridden('contextWindow') && model.contextWindow !== (catalogDefaults.contextWindow ?? 0)) {
      model.contextWindow = catalogDefaults.contextWindow ?? 0;
      modelChanged = true;
    }
    if (!isOverridden('capabilities') && JSON.stringify(model.capabilities) !== JSON.stringify(catalogDefaults.capabilities)) {
      if (catalogDefaults.capabilities === undefined) delete model.capabilities;
      else model.capabilities = catalogDefaults.capabilities;
      modelChanged = true;
    }

    if (JSON.stringify(model.catalogDefaults) !== JSON.stringify(catalogDefaults)) {
      model.catalogDefaults = catalogDefaults;
      modelChanged = true;
    }

    if (modelChanged) {
      changed = true;
      changedIds.add(model.id);
    }
  }

  if (changed) {
    const instances = await readConfig('instances');
    const byId = new Map(models.map(m => [m.id, m]));
    const updatedInstances = instances.map(inst => {
      if (!changedIds.has(inst.id)) return inst;
      const m = byId.get(inst.id)!;
      const { capabilities: _c, ...rest } = inst;
      return {
        ...rest,
        cost: m.cost,
        contextWindow: m.contextWindow ?? inst.contextWindow,
        ...(m.capabilities !== undefined ? { capabilities: m.capabilities } : {}),
        ...(m.catalogDefaults !== undefined ? { catalogDefaults: m.catalogDefaults } : {}),
      };
    });
    await writeConfig('instances', updatedInstances);
  }
  return changed;
}

// Just above the fetcher's 6h cache TTL, so every tick finds the cache expired and refetches.
const SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000 + 60_000;

/** One automatic run: fetch the catalog and apply it. A failed fetch changes nothing (status keeps the error). */
export async function runCatalogSync(pkgVersion: string): Promise<void> {
  try {
    await catalogFetcher.get(pkgVersion);
    if (catalogFetcher.getStatus().some(s => s.enabled && s.error)) return;
    await syncModelsFromCatalog(pkgVersion);
  } catch { /* best-effort: the next tick retries */ }
}

/** Sync at startup, then every ~6h. The timer is unref'd: the listening socket keeps the process alive. */
export function startCatalogSync(pkgVersion: string): NodeJS.Timeout {
  void runCatalogSync(pkgVersion);
  return setInterval(() => void runCatalogSync(pkgVersion), SYNC_INTERVAL_MS).unref();
}
