import { isDecisionModel, modelKind, isUsableKind, modelStatus, MODEL_STATUSES, type ModelKind as UpstreamKind, type ModelStatus } from '@routerly/shared';
import type { Model } from '../api';
import type { SelectOption } from '../components/SearchableSelect';

/** What a selector offers: chat models serve requests, decision models answer predefined questions (never chat). */
export type ModelKind = 'chat' | 'decision';

/** The models a selector of the given kind may offer. The one place that tells the two kinds apart on the dashboard. */
export const modelsOfKind = (models: Model[], kind: ModelKind): Model[] =>
  models.filter(m => (kind === 'decision') === isDecisionModel(m));

/** `provider/id` as the operator reads it in a selector; the value stays the bare id. */
export const modelLabel = (m: Pick<Model, 'id' | 'provider'>): string => (m.id.startsWith(`${m.provider}/`) ? m.id : `${m.provider}/${m.id}`);

/** Options for a model selector: provider/id as label. Decision features pass kind 'decision'. */
export const modelOptions = (models: Model[], kind: ModelKind): SelectOption[] =>
  modelsOfKind(models, kind).map(m => ({ value: m.id, label: modelLabel(m), description: m.provider }));

/** Same, from an already filtered list (embedding models, all models). */
export const toModelOptions = (models: Model[]): SelectOption[] => models.map(m => ({ value: m.id, label: modelLabel(m), description: m.provider }));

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
