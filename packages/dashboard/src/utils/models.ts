import { PASSTHROUGH_MODEL_ID, isModelRoutable, modelKind, servingKind, isUsableKind, modelStatus, MODEL_STATUSES, type ModelKind as UpstreamKind, type ModelStatus } from '@routerly/shared';
import type { Model } from '../api';
import type { SelectOption } from '../components/SearchableSelect';

/** What a selector offers: chat models serve requests, embedding models serve embeddings, decision models answer predefined questions. */
export type ModelKind = 'chat' | 'embedding' | 'decision';

/** The one classification: the server's `kind` (ROUT-1106) when present, else shared `servingKind` on the upstream id and capabilities (older servers). */
export const selectorKind = (m: Model): ModelKind => m.kind ?? servingKind({ id: m.upstreamModelId || m.id, capabilities: m.capabilities });

/** The models a selector of the given kind may offer. The one place that tells the kinds apart on the dashboard. */
export const modelsOfKind = (models: Model[], kind: ModelKind): Model[] => models.filter(m => selectorKind(m) === kind);

/** The model id (`<connection>/<model>`) is the one label every selector shows; the provider goes in the description. */
export const modelLabel = (m: Pick<Model, 'id'>): string => m.id;

/** Why a current value receives no traffic or does not fit the selector. */
export type BlockedReason = Exclude<ModelStatus, 'enabled'> | 'missing' | 'wrong_kind';

/**
 * Options of a model selector (id as label, provider as description): every model of `pool` — the routable
 * ones plain, the others `blocked` with the reason (ROUT-1035), so a disabled connection explains itself
 * instead of making the model disappear. `keep` are the current values: one that is not offered comes back
 * `blocked` with the reason, judged on the whole list `all`. With `all` undefined (loading or error) it is
 * kept as it is, without judgment.
 */
export function toModelOptions(pool: Model[] | undefined, keep: string[] = [], all: Model[] | undefined = pool): SelectOption[] {
  const options: SelectOption[] = (pool ?? []).map(m => {
    const status = modelStatus(m);
    return { value: m.id, label: modelLabel(m), description: m.provider, ...(m.connectionId ? { connectionId: m.connectionId } : {}), ...(status !== 'enabled' ? { blocked: status } : {}) };
  });
  for (const id of new Set(keep)) {
    if (!id || options.some(o => o.value === id)) continue;
    if (!all) { options.push({ value: id, label: id }); continue; }
    const m = all.find(x => x.id === id);
    const status = m && modelStatus(m);
    options.push({ value: id, label: id, ...(m ? { description: m.provider } : {}), ...(m?.connectionId ? { connectionId: m.connectionId } : {}), blocked: !status ? 'missing' : status === 'enabled' ? 'wrong_kind' : status });
  }
  return options;
}

/** Same, from the whole list and the kind. Decision features pass kind 'decision'. */
export const modelOptions = (models: Model[] | undefined, kind: ModelKind, keep: string[] = []): SelectOption[] =>
  toModelOptions(models && modelsOfKind(models, kind), keep, models);

/**
 * Options among the models of one router (`ids`, in the router's order): every id of `kind` is offered in
 * order — the routable ones plain, the others `blocked` with the reason (ROUT-1035), a missing one
 * `missing` — plus the passthrough sentinel, which is not a model and stays. `keep` are current values that
 * are not offered, `blocked` with the reason. With the list not read, the ids come back without judgment.
 */
export function routerModelOptions(models: Model[] | undefined, ids: string[], kind: ModelKind | 'any', keep: string[] = []): SelectOption[] {
  const plain = (id: string): SelectOption => ({ value: id, label: id });
  if (!models) return [...new Set([...ids, ...keep])].filter(Boolean).map(plain);
  const fits = (m: Model) => kind === 'any' || selectorKind(m) === kind;
  const offered = ids.flatMap(id => {
    if (id === PASSTHROUGH_MODEL_ID) return [plain(id)];
    const m = models.find(x => x.id === id);
    if (!m) return [{ value: id, label: id, blocked: 'missing' as const }];
    // Another kind is not a choice here at all (ROUT-1213): only a kept value of that kind is shown, below.
    return fits(m) ? toModelOptions([m]) : [];
  });
  // A good model that is just not one of `ids` has no reason to show: it is left out.
  const judged = keep.filter(id => id !== PASSTHROUGH_MODEL_ID && !models.some(m => m.id === id && fits(m) && isModelRoutable(m)));
  return [...offered, ...toModelOptions([], judged.filter(id => !offered.some(o => o.value === id)), models)];
}

/** The state and its rule live in shared: the same answer here, in the CLI and in the service. */
export { modelStatus, MODEL_STATUSES };
export type { ModelStatus };
export const MODEL_STATUS_BADGE: Record<ModelStatus, string> = {
  enabled: 'badge-success', disabled: 'badge-neutral', new: 'badge-completion', unavailable: 'badge-error', connection_disabled: 'badge-neutral', orphan: 'badge-error',
};

/** What a model is for (chat, embedding, realtime...). The selector kind decides embedding/decision; `modelKind` only details what is chat. */
export const kindOf = (m: Model): UpstreamKind => {
  const sk = selectorKind(m);
  if (sk !== 'chat') return sk;
  const k = modelKind({ id: m.upstreamModelId ?? (m.id.includes('/') ? m.id.slice(m.id.indexOf('/') + 1) : m.id), capabilities: m.capabilities });
  return k === 'embedding' || k === 'decision' ? 'chat' : k;
};
export { isUsableKind };

export const HEALTH_COLOR: Record<ProviderHealthStatus, string> = {
  healthy: 'var(--success)', degraded: 'var(--warning)', unavailable: 'var(--danger)', cooldown: 'var(--text-muted)', nodata: 'var(--text-muted)',
};
type ProviderHealthStatus = 'healthy' | 'degraded' | 'unavailable' | 'cooldown' | 'nodata';
