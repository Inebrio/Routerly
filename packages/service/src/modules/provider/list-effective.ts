import { isModelRoutable } from '@routerly/shared';
import type { EffectiveModel } from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { resolveEffectiveModel } from './resolve.js';

async function build(includeDisabled: boolean): Promise<EffectiveModel[]> {
  const [connections, instances] = await Promise.all([readConfig('connections'), readConfig('instances')]);
  const byId = new Map(connections.map((c) => [c.id, c]));
  const out: EffectiveModel[] = [];
  for (const instance of instances) {
    const connection = byId.get(instance.connectionId);
    if (!connection) continue; // dangling instance
    if (!includeDisabled && (!connection.enabled || !isModelRoutable(instance))) continue;
    out.push(resolveEffectiveModel(instance, connection));
  }
  return out;
}

/** Effective models for routing/execution: routable instances (not disabled, not unavailable) of enabled connections only. Static resolve, no live token fetch. */
export const listEffectiveModels = (): Promise<EffectiveModel[]> => build(false);

/** Effective models including those on disabled connections. For management/list endpoints. */
export const listEffectiveModelsIncludingDisabled = (): Promise<EffectiveModel[]> => build(true);

/** Instances whose connection no longer exists, as listable models (never routable). Lets operators see and remove them. */
export async function listOrphanModels(): Promise<EffectiveModel[]> {
  const [connections, instances] = await Promise.all([readConfig('connections'), readConfig('instances')]);
  const ids = new Set(connections.map((c) => c.id));
  return instances.filter((i) => !ids.has(i.connectionId)).map((i) => ({
    id: i.id,
    name: i.upstreamModelId,
    provider: (i.id.includes('/') ? i.id.split('/')[0] : 'custom') as EffectiveModel['provider'],
    connectionId: i.connectionId,
    ...(i.cost !== undefined ? { cost: i.cost } : {}),
    contextWindow: i.contextWindow,
    enabled: false,
    orphan: true,
  }));
}
