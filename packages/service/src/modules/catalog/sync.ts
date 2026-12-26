import { validatePricingSchedule, routerUsesModel, normalizeCapabilities, isDecisionModel, CAPABILITY_KEYS, modelKind, isUsableKind, classifyById, servingKind, isSubscriptionModel } from '@routerly/shared';
import type { CapabilityKey, CatalogField, CatalogDefaults, CatalogSyncSummary, EffectiveModel, ModelInstance, TokenCost } from '@routerly/shared';
import { catalogFetcher, isProposable } from './fetcher.js';
import type { ProviderCatalog } from './fetcher.js';
import { readConfig, updateConfig } from '../config/loader.js';
import { listEffectiveModelsIncludingDisabled } from '../provider/list-effective.js';
import { defaultUpstreamModelId } from '../provider/resolve.js';
import { refreshDetectedReasoning } from '../provider/ollama-detect.js';
import { emitEvent } from '../notifications/emitter.js';
import { logAudit } from '../audit/logger.js';
import { limitSchema } from '../budget/limit-schema.js';
import type { Limit } from '@routerly/shared';

type CatalogModel = ProviderCatalog[string]['models'][number];

/** Catalog-trackable values of one catalog entry (prices, context window, capabilities). */
export function toCatalogDefaults(entry: CatalogModel): CatalogDefaults {
  // An embedding id the catalog does not flag is stored as embedding, so routing reads the flag (ROUT-1106).
  const capabilities = classifyById(entry.capabilities !== undefined ? normalizeCapabilities(entry.capabilities) : undefined, entry.id);
  return {
    // A price the catalog does not publish stays absent: the model is "price not tracked", never 0 (ROUT-547).
    ...(entry.input !== undefined ? { inputPerMillion: entry.input } : {}),
    ...(entry.output !== undefined ? { outputPerMillion: entry.output } : {}),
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
    ...(entry.pricingSchedule?.length ? { pricingSchedule: entry.pricingSchedule } : {}),
    ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(entry.stripParams?.length ? { stripParams: entry.stripParams } : {}),
    ...(capabilitySources(entry) ? { capabilitySources: capabilitySources(entry)! } : {}),
    ...(catalogLimits(entry).length ? { limits: catalogLimits(entry) } : {}),
  };
}

/** Capability sources of a catalog entry: only known keys with an http(s) URL (anything else, e.g. `javascript:`, is dropped); never invented. */
function capabilitySources(entry: CatalogModel): Partial<Record<CapabilityKey, string>> | undefined {
  const out: Partial<Record<CapabilityKey, string>> = {};
  for (const k of CAPABILITY_KEYS) {
    const v = entry.capabilitySources?.[k];
    if (typeof v === 'string' && isHttpUrl(v.trim())) out[k] = v.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
  } catch {
    return false;
  }
}

/**
 * Limits a catalog entry declares. A limit without a `source` (or not valid) is
 * dropped: the catalog never invents a value, so a model without a sourced limit
 * stays without limits. Catalog limits are a provider quota: counted across routers.
 */
export function catalogLimits(entry: CatalogModel): Limit[] {
  const out: Limit[] = [];
  for (const raw of entry.limits ?? []) {
    const { source, ...rest } = raw;
    if (typeof source !== 'string' || !source.trim()) continue;
    const r = limitSchema.safeParse(rest);
    if (r.success) out.push({ scope: 'global', ...r.data, reference: source.trim() } as Limit);
  }
  return out;
}

/** A catalog entry as the catalog browsers (Discovery, `model discover`, connection catalog) list it. */
export function catalogListEntry(provider: string, m: CatalogModel) {
  return {
    id: m.id,
    provider,
    name: m.notes ?? m.id,
    contextWindow: m.contextWindow ?? 0,
    pricing: m.input !== undefined && m.output !== undefined ? { inputPer1kTokens: m.input / 1000, outputPer1kTokens: m.output / 1000 } : null,
    // Price tiers by input size (ROUT-975: MiniMax-M3 above 512k input tokens), listed so the tier is visible before import.
    ...(m.pricingTiers?.length ? { pricingTiers: m.pricingTiers.map(t => ({ metric: t.metric, above: t.above, inputPer1kTokens: t.input / 1000, outputPer1kTokens: t.output / 1000 })) } : {}),
    ...(m.pricingSchedule?.length ? { pricingSchedule: m.pricingSchedule } : {}),
    // Only subscription models say so (ROUT-1337): a subscription provider and no price above 0 in the catalog.
    ...(isSubscriptionModel({ provider, cost: toCatalogDefaults(m) }) ? { billing: 'subscription' as const } : {}),
    local: provider === 'ollama',
    // `kind` is the one answer (ROUT-1106); `embedding` and `decision` stay for older clients.
    kind: servingKind(m),
    embedding: servingKind(m) === 'embedding',
    decision: isDecisionModel(m),
  };
}

/** Upstream ids a connection already has (by connection + upstream id, the identity of an instance). */
export function upstreamIdsOf(instances: ModelInstance[], connectionId: string): Set<string> {
  return new Set(instances.filter(i => i.connectionId === connectionId)
    .map(i => i.upstreamModelId === i.id ? defaultUpstreamModelId(i.id) : i.upstreamModelId));
}

/** Model instance created from a catalog entry; `source: 'catalog'` so sync keeps tracking it. */
export function instanceFromCatalogEntry(
  connectionId: string, id: string, entry: CatalogModel, state: { enabled: boolean; isNew?: true },
): ModelInstance {
  const d = toCatalogDefaults(entry);
  return {
    id,
    connectionId,
    upstreamModelId: entry.id,
    ...(d.inputPerMillion !== undefined && d.outputPerMillion !== undefined ? { cost: {
      inputPerMillion: d.inputPerMillion,
      outputPerMillion: d.outputPerMillion,
      ...(d.cachePerMillion !== undefined ? { cachePerMillion: d.cachePerMillion } : {}),
      ...(d.cacheWritePerMillion !== undefined ? { cacheWritePerMillion: d.cacheWritePerMillion } : {}),
      ...(d.pricingTiers !== undefined ? { pricingTiers: d.pricingTiers } : {}),
      ...(d.pricingSchedule !== undefined ? { pricingSchedule: d.pricingSchedule } : {}),
    } } : {}),
    contextWindow: d.contextWindow ?? 0,
    ...(d.capabilities !== undefined ? { capabilities: d.capabilities } : {}),
    catalogDefaults: d,
    enabled: state.enabled,
    ...(state.isNew ? { isNew: true as const } : {}),
    source: 'catalog',
  };
}

export async function syncModelsFromCatalog(pkgVersion: string): Promise<boolean> {
  const catalog = await catalogFetcher.get(pkgVersion);
  let changed = false;
  // The download is outside the lock; the comparison is inside it, on the current models, so a model saved
  // or a price pinned meanwhile is kept.
  await updateConfig('instances', async (instances) => {
    // catalog cross-ref: sync disabled-connection models too, in case they get re-enabled later
    const next = refreshFromCatalog(catalog, await listEffectiveModelsIncludingDisabled(), instances);
    changed = next !== instances;
    return next;
  });
  return changed;
}

/** The instances with the catalog values applied; the same reference when the catalog changes nothing. */
function refreshFromCatalog(catalog: ProviderCatalog, models: EffectiveModel[], instances: ModelInstance[]): ModelInstance[] {
  const storedCaps = new Map(instances.map(i => [i.id, i.capabilities]));

  let changed = false;
  const changedIds = new Set<string>();
  // Capabilities are written only where the catalog changed them: elsewhere the effective (clamped) ones must not reach the file.
  const capsChanged = new Set<string>();

  for (const model of models) {
    const providerEntry = catalog[model.provider];
    if (!providerEntry) continue;

    const lookupId = model.upstreamModelId ?? (model.id.includes('/') ? model.id.split('/').slice(1).join('/') : model.id);
    const entry = providerEntry.models.find(m => m.id === lookupId);
    // A deprecated entry never overwrites price, context or capabilities.
    if (!entry || entry.deprecated) continue;

    const catalogDefaults = toCatalogDefaults(entry);

    const overrides: Partial<Record<CatalogField, boolean>> = model.fieldOverrides ?? {};
    const isOverridden = (field: CatalogField): boolean => (overrides as Record<string, boolean | undefined>)[field] === true;

    let modelChanged = false;

    // A field the catalog does not carry is removed (unless overridden); without input and output the model
    // is "price not tracked" (no cost), never a price of 0.
    const cost: Record<string, unknown> = { ...model.cost };
    for (const field of ['inputPerMillion', 'outputPerMillion', 'cachePerMillion', 'cacheWritePerMillion', 'pricingTiers'] as const) {
      if (isOverridden(field)) continue;
      if (catalogDefaults[field] === undefined) delete cost[field]; else cost[field] = catalogDefaults[field];
    }
    // Windows carry their own prices: with a pinned base they would not match it, so they are not imported.
    if (!isOverridden('pricingSchedule') && !isOverridden('inputPerMillion') && !isOverridden('outputPerMillion')) {
      const schedule = catalogDefaults.pricingSchedule;
      const issues = schedule === undefined ? [] : validatePricingSchedule({ ...cost, pricingSchedule: schedule } as Partial<TokenCost>);
      if (schedule === undefined) delete cost.pricingSchedule;
      else if (issues.length) console.warn(`[catalog] ${model.id}: pricingSchedule not applied (${issues[0]!.message})`);
      else cost.pricingSchedule = schedule;
    }
    const nextCost = cost.inputPerMillion !== undefined && cost.outputPerMillion !== undefined ? cost as unknown as TokenCost : undefined;
    if (JSON.stringify(nextCost) !== JSON.stringify(model.cost)) {
      if (nextCost) model.cost = nextCost; else delete model.cost;
      modelChanged = true;
    }
    // contextWindow is required on the model: 0 means unknown.
    if (!isOverridden('contextWindow') && model.contextWindow !== (catalogDefaults.contextWindow ?? 0)) {
      model.contextWindow = catalogDefaults.contextWindow ?? 0;
      modelChanged = true;
    }
    // The reasoning defaults are compared as stored (resolve.ts clamps them at runtime), and the default level,
    // which the catalog never carries, is kept when the catalog capabilities replace the stored ones (ROUT-1322).
    const raw = storedCaps.get(model.id);
    const current = model.capabilities && { ...model.capabilities, thinking: raw?.thinking, thinkingLevel: raw?.thinkingLevel };
    const nextCaps = raw?.thinkingLevel ? { ...catalogDefaults.capabilities, thinkingLevel: raw.thinkingLevel } : catalogDefaults.capabilities;
    if (!isOverridden('capabilities') && JSON.stringify(current) !== JSON.stringify(nextCaps)) {
      if (nextCaps === undefined) delete model.capabilities;
      else model.capabilities = nextCaps;
      capsChanged.add(model.id);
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

  if (!changed) return instances;
  const byId = new Map(models.map(m => [m.id, m]));
  return instances.map(inst => {
    if (!changedIds.has(inst.id)) return inst;
    const m = byId.get(inst.id)!;
    const { capabilities: _c, cost: _k, ...rest } = inst;
    return {
      ...rest,
      ...(m.cost !== undefined ? { cost: m.cost } : {}),
      contextWindow: m.contextWindow ?? inst.contextWindow,
      ...(capsChanged.has(inst.id)
        ? (m.capabilities !== undefined ? { capabilities: m.capabilities } : {})
        : (inst.capabilities !== undefined ? { capabilities: inst.capabilities } : {})),
      ...(m.catalogDefaults !== undefined ? { catalogDefaults: m.catalogDefaults } : {}),
    };
  });
}

export interface CatalogSyncOptions {
  /** Sync only this connection (default: every connection with catalogSync on). */
  connectionId?: string;
  /** Who triggered the run; absent = the background timer / first status read (audited as `system`). */
  actor?: { id: string; email: string; endpoint: string };
}

type Unavailability = { modelId: string; connectionId: string; reason: NonNullable<ModelInstance['unavailable']> };

/** Event for models that stopped or resumed routing, with the routers that use them (shared by the sync and the model test). */
export async function notifyAvailability(
  nowUnavailable: Unavailability[],
  nowRestored: { modelId: string; connectionId: string }[],
): Promise<void> {
  if (!nowUnavailable.length && !nowRestored.length) return;
  const routers = await readConfig('routers').catch(() => []);
  const usedBy = (modelId: string) =>
    routers.filter(r => routerUsesModel(r, modelId)).map(r => ({ id: r.id, name: r.name ?? r.id }));
  for (const u of nowUnavailable) {
    void emitEvent('config.model_unavailable', 'warning', { ...u, routers: usedBy(u.modelId) }).catch(() => {});
  }
  for (const r of nowRestored) {
    void emitEvent('config.model_restored', 'info', { ...r, routers: usedBy(r.modelId) }).catch(() => {});
  }
}

/**
 * Loads and tracks the catalog models of every connection with `catalogSync` on: new catalog
 * models are created disabled + new, catalog-sourced models the catalog dropped or deprecated
 * are flagged `unavailable` and disabled (re-enabled when they return, only if sync disabled them).
 * A failed catalog fetch, a provider key missing from the catalog, or an empty one, changes nothing for that connection.
 */
export async function syncConnectionsFromCatalog(
  pkgVersion: string,
  opts: CatalogSyncOptions = {},
): Promise<CatalogSyncSummary> {
  const summary: CatalogSyncSummary = { added: [], unavailable: [], restored: [], skipped: [], catalogAvailable: false };
  const catalog = await catalogFetcher.get(pkgVersion).catch((): ProviderCatalog => ({}));
  // A failing repo leaves only the built-in catalog: applying it would wrongly drop repo-only models.
  if (catalogFetcher.getStatus().some(s => s.enabled && s.error)) return summary;

  const seenAdds = new Map<string, string[]>();
  const nowUnavailable: Unavailability[] = [];
  const nowRestored: { modelId: string; connectionId: string }[] = [];

  await updateConfig('instances', async (instances) => {
    const connections = (await readConfig('connections'))
      .filter(c => c.catalogSync === true && (opts.connectionId === undefined || c.id === opts.connectionId));
    const next = [...instances];
    let changed = false;

    for (const conn of connections) {
      const providerEntry = catalog[conn.providerId];
      if (!providerEntry?.models?.length) continue;
      summary.catalogAvailable = true;

      const upstreamOf = (i: ModelInstance) =>
        i.upstreamModelId === i.id ? defaultUpstreamModelId(i.id) : i.upstreamModelId;
      const present = upstreamIdsOf(next, conn.id);
      const seen = new Set(conn.catalogSeen ?? []);
      const newlySeen: string[] = [];
      const usable = (id: string, caps: { embedding?: boolean; decision?: boolean } | null | undefined) => isUsableKind(modelKind({ id, capabilities: caps }));

      for (const entry of providerEntry.models) {
        if (!isProposable(conn.providerId, entry) || seen.has(entry.id)) continue;
        newlySeen.push(entry.id);
        if (present.has(entry.id)) continue;
        const id = `${conn.label}/${entry.id}`;
        if (next.some(i => i.id === id)) {
          summary.skipped.push({ upstreamModelId: entry.id, reason: 'id_taken' });
          continue;
        }
        next.push(instanceFromCatalogEntry(conn.id, id, entry, { enabled: false, isNew: true }));
        summary.added.push(id);
        changed = true;
      }
      if (newlySeen.length) seenAdds.set(conn.id, newlySeen);

      const byUpstream = new Map(providerEntry.models.map(m => [m.id, m]));
      next.forEach((inst, idx) => {
        if (inst.connectionId !== conn.id || inst.source !== 'catalog') return;
        const entry = byUpstream.get(upstreamOf(inst));
        // removed/deprecated always win. A mark set by a test (or a legacy not_offered, which only a test could
        // have proven) stays until a test succeeds: the sync does not lift it and does not produce not_offered.
        const keep = inst.unavailableBy === 'test' || inst.unavailable === 'not_offered';
        const want: ModelInstance['unavailable'] = !entry ? 'removed' : entry.deprecated ? 'deprecated'
          : keep ? inst.unavailable
          : !usable(upstreamOf(inst), inst.capabilities) ? 'unsupported_kind' : undefined;
        if (want === inst.unavailable) return;
        const { unavailable: was, autoDisabled: wasAuto, unavailableBy: _by, ...rest } = inst;
        if (want) {
          next[idx] = {
            ...rest, unavailable: want,
            ...(inst.enabled !== false ? { enabled: false, autoDisabled: true } : wasAuto ? { autoDisabled: true } : {}),
          };
        } else {
          const { enabled: _e, ...restored } = rest;
          next[idx] = wasAuto ? restored : rest; // absent enabled = enabled
        }
        changed = true;
        if (want && !was) {
          summary.unavailable.push(inst.id);
          nowUnavailable.push({ modelId: inst.id, connectionId: conn.id, reason: want });
        } else if (!want) {
          summary.restored.push(inst.id);
          nowRestored.push({ modelId: inst.id, connectionId: conn.id });
        }
      });
    }
    return changed ? next : instances;
  });

  if (seenAdds.size) {
    await updateConfig('connections', (conns) => conns.map(c => {
      const add = seenAdds.get(c.id);
      return add ? { ...c, catalogSeen: [...new Set([...(c.catalogSeen ?? []), ...add])] } : c;
    }));
  }

  await notifyAvailability(nowUnavailable, nowRestored);

  if (summary.added.length || summary.unavailable.length || summary.restored.length || summary.skipped.length) {
    await logAudit({
      userId: opts.actor?.id ?? 'system',
      email: opts.actor?.email ?? 'system',
      endpoint: opts.actor?.endpoint ?? 'catalog-sync',
      action: 'catalog:sync',
      result: 'success',
      details: { ...summary, ...(opts.connectionId !== undefined ? { connectionId: opts.connectionId } : {}) },
    });
  }
  return summary;
}

// Just above the fetcher's 6h cache TTL, so every tick finds the cache expired and refetches.
const SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000 + 60_000;

/** One automatic run: fetch the catalog and apply it. A failed fetch changes nothing (status keeps the error). */
export async function runCatalogSync(pkgVersion: string): Promise<void> {
  try {
    await catalogFetcher.get(pkgVersion);
    if (!catalogFetcher.getStatus().some(s => s.enabled && s.error)) {
      await syncModelsFromCatalog(pkgVersion);
      await syncConnectionsFromCatalog(pkgVersion);
    }
  } catch { /* best-effort: the next tick retries */ }
  // Apart from the catalog: a catalog failure does not skip the probe, a probe failure does not touch the catalog.
  try {
    await refreshDetectedReasoning({ catalogSyncOnly: true });
  } catch { /* best-effort: the next tick retries */ }
}

/** Sync at startup, then every ~6h. The timer is unref'd: the listening socket keeps the process alive. */
export function startCatalogSync(pkgVersion: string): NodeJS.Timeout {
  void runCatalogSync(pkgVersion);
  return setInterval(() => void runCatalogSync(pkgVersion), SYNC_INTERVAL_MS).unref();
}
