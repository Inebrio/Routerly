import { PASSTHROUGH_MODEL_ID, modelStatus, type ApiErrorBody, type EffectiveModel, type ModelStatus } from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { listEffectiveModelsIncludingDisabled, listOrphanModels } from '../provider/list-effective.js';
import { inConfigImport } from '../mcp/management-client.js';

/**
 * Keys that name an entity, never a model reference. Only when the value is text: an object under such a key is a
 * record of user-named entries (an intent called "name", ROUT-895) and is walked like any other.
 */
export const LABEL_KEYS = new Set(['id', 'name', 'label', 'description', 'slug']);
export const isLabelEntry = (key: string, value: unknown): boolean => LABEL_KEYS.has(key) && typeof value === 'string';

/** Scalar slots that point at one model, and the sibling fallback lists that can take over (model deletion, ROUT-1146). */
export const MODEL_SLOTS = ['model', 'modelId', 'embeddingModelId', 'routingModelId'];
export const FALLBACK_LISTS = ['fallbackModelIds', 'fallbackRoutingModelIds'];
/** Slots and lists that name models beyond the ones a deletion can take over (compactor summary, auxiliary models). */
const MORE_SLOTS = ['summaryModelId', 'targetModelId'];
const MORE_LISTS = ['summaryFallbackModelIds', 'modelIds'];

/**
 * Every model id `value` refers to, with its path: the inverse of `modelRefs`, for a configuration whose models are not
 * known yet (the import preview). Only named slots count, never free text; the passthrough sentinel is not a model and
 * an optimizer step's `model` is a downloaded checkpoint, not a model instance.
 */
export function modelSlotValues(value: unknown, path = '', parent = ''): { path: string; id: string }[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => modelSlotValues(v, `${path}[${i}]`, parent));
  if (!value || typeof value !== 'object') return [];
  const out: { path: string; id: string }[] = [];
  for (const [k, v] of Object.entries(value)) {
    const at = path ? `${path}.${k}` : k;
    const slot = (MODEL_SLOTS.includes(k) && !(k === 'model' && parent === 'optimizers')) || MORE_SLOTS.includes(k);
    if (slot && typeof v === 'string') {
      if (v && v !== PASSTHROUGH_MODEL_ID) out.push({ path: at, id: v });
    } else if ((FALLBACK_LISTS.includes(k) || MORE_LISTS.includes(k)) && Array.isArray(v)) {
      v.forEach((id, i) => { if (typeof id === 'string' && id && id !== PASSTHROUGH_MODEL_ID) out.push({ path: `${at}[${i}]`, id }); });
    } else if (!isLabelEntry(k, v)) {
      out.push(...modelSlotValues(v, at, k));
    }
  }
  return out;
}

/** Every place inside `value` that holds one of `ids`, with its path (`policies[0].config.fallbackModelIds[1]`). */
export function modelRefs(value: unknown, ids: Set<string>, path = ''): { path: string; id: string }[] {
  if (typeof value === 'string') return ids.has(value) ? [{ path, id: value }] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => modelRefs(v, ids, `${path}[${i}]`));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => isLabelEntry(k, v) ? [] : modelRefs(v, ids, path ? `${path}.${k}` : k));
}

export const mentions = (value: unknown, ids: Set<string>): boolean => modelRefs(value, ids).length > 0;

/** Why a model cannot be selected (`short` also names the field error) and what to do about it. */
function reason(model: EffectiveModel, status: Exclude<ModelStatus, 'enabled'>, connection: string): { short: string; why: string; todo: string } {
  const enable = `Enable it in Models (routerly model enable ${model.id}) or choose another model`;
  switch (status) {
    case 'disabled':
    case 'new':
      return { short: 'model disabled', why: 'it is disabled', todo: enable };
    case 'unavailable':
      return { short: 'model unavailable', why: `the provider no longer offers it (${model.unavailable})`, todo: 'Choose another model' };
    case 'connection_disabled':
      return { short: 'connection disabled', why: `its connection "${connection}" is disabled`, todo: 'Enable the connection or choose another model' };
    case 'orphan':
      return { short: 'connection missing', why: 'its connection no longer exists', todo: 'Choose another model' };
  }
}

/**
 * 400 body when `submitted` adds a reference to a model that cannot receive traffic.
 * The rule is per resource: an id the saved resource (`stored`) already holds anywhere is accepted, so saving it
 * unchanged, reordering and removing always work. Without `stored` the resource is new and every such id is refused.
 * Unknown ids are not this check's business, and the passthrough sentinel is not a model.
 */
export async function modelNotSelectableBody(submitted: unknown, stored?: unknown): Promise<ApiErrorBody | undefined> {
  // The configuration import recreates resources as the exporting instance held them, disabled models included.
  if (inConfigImport()) return undefined;
  const [models, orphans] = await Promise.all([listEffectiveModelsIncludingDisabled(), listOrphanModels()]);
  const blocked = new Map([...models, ...orphans].filter(m => modelStatus(m) !== 'enabled' && m.id !== PASSTHROUGH_MODEL_ID).map(m => [m.id, m]));
  if (blocked.size === 0) return undefined;
  const refs = modelRefs(submitted, new Set(blocked.keys())).filter(r => !mentions(stored, new Set([r.id])));
  if (refs.length === 0) return undefined;

  const connections = await readConfig('connections');
  const described = new Map([...new Set(refs.map(r => r.id))].map(id => {
    const model = blocked.get(id)!;
    const status = modelStatus(model) as Exclude<ModelStatus, 'enabled'>;
    const connection = connections.find(c => c.id === model.connectionId)?.label || model.connectionId;
    return [id, { status, ...reason(model, status, connection) }] as const;
  }));
  return {
    error: 'model_not_selectable',
    message: [...described].map(([id, d]) => `Model "${id}" cannot be selected: ${d.why}. ${d.todo}.`).join(' '),
    fields: refs.map(r => ({ path: r.path, message: described.get(r.id)!.short, modelId: r.id, status: described.get(r.id)!.status })),
  };
}
