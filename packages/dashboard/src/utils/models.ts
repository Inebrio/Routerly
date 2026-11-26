import { isDecisionModel, isModelRoutable, modelKind, isUsableKind, modelStatus, MODEL_STATUSES, type ModelKind as UpstreamKind, type ModelStatus } from '@routerly/shared';
import type { Model } from '../api';
import type { SelectOption } from '../components/SearchableSelect';

/** What a selector offers: chat models serve requests, decision models answer predefined questions (never chat). */
export type ModelKind = 'chat' | 'decision';

/** The models a selector of the given kind may offer. The one place that tells the two kinds apart on the dashboard. */
export const modelsOfKind = (models: Model[], kind: ModelKind): Model[] =>
  models.filter(m => (kind === 'decision') === isDecisionModel(m));

/** The model id (`<connection>/<model>`) is the one label every selector shows; the provider goes in the description. */
export const modelLabel = (m: Pick<Model, 'id'>): string => m.id;

/** Why a current value receives no traffic or does not fit the selector. */
export type BlockedReason = Exclude<ModelStatus, 'enabled'> | 'missing' | 'wrong_kind';

/**
 * Options of a model selector (id as label, provider as description): routable models of `pool` only.
 * `keep` are the current values: one that is not offered comes back `blocked` with the reason, judged on
 * the whole list `all`. With `all` undefined (loading or error) it is kept as it is, without judgment.
 */
export function toModelOptions(pool: Model[] | undefined, keep: string[] = [], all: Model[] | undefined = pool): SelectOption[] {
  const options: SelectOption[] = (pool ?? []).filter(isModelRoutable).map(m => ({ value: m.id, label: modelLabel(m), description: m.provider }));
  for (const id of new Set(keep)) {
    if (!id || options.some(o => o.value === id)) continue;
    if (!all) { options.push({ value: id, label: id }); continue; }
    const m = all.find(x => x.id === id);
    const status = m && modelStatus(m);
    options.push({ value: id, label: id, ...(m ? { description: m.provider } : {}), blocked: !status ? 'missing' : status === 'enabled' ? 'wrong_kind' : status });
  }
  return options;
}

/** Same, from the whole list and the kind. Decision features pass kind 'decision'. */
export const modelOptions = (models: Model[] | undefined, kind: ModelKind, keep: string[] = []): SelectOption[] =>
  toModelOptions(models && modelsOfKind(models, kind), keep, models);

/** The state and its rule live in shared: the same answer here, in the CLI and in the service. */
export { modelStatus, MODEL_STATUSES };
export type { ModelStatus };
export const MODEL_STATUS_BADGE: Record<ModelStatus, string> = {
  enabled: 'badge-success', disabled: 'badge-neutral', new: 'badge-completion', unavailable: 'badge-error', connection_disabled: 'badge-neutral', orphan: 'badge-error',
};

/** What a model is for (chat, embedding, realtime...): the shared `modelKind` on the model's upstream id and capabilities. */
export const kindOf = (m: Model): UpstreamKind => modelKind({ id: m.upstreamModelId ?? (m.id.includes('/') ? m.id.slice(m.id.indexOf('/') + 1) : m.id), capabilities: m.capabilities });
export { isUsableKind };

export const HEALTH_COLOR: Record<ProviderHealthStatus, string> = {
  healthy: 'var(--success)', degraded: 'var(--warning)', unavailable: 'var(--danger)', cooldown: 'var(--text-muted)', nodata: 'var(--text-muted)',
};
type ProviderHealthStatus = 'healthy' | 'degraded' | 'unavailable' | 'cooldown' | 'nodata';
