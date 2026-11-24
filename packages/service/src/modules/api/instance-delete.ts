import type { ModelUsage } from '@routerly/shared';
import { readConfig, writeConfig } from '../config/loader.js';

export type InstanceDeleteResult =
  | { ok: true; detached: ModelUsage[] }
  | { ok: false; status: 404 | 409; body: Record<string, unknown> };

/** Keys that name an entity, never a model reference. */
const LABEL_KEYS = new Set(['id', 'name', 'label', 'description', 'slug']);
/** Scalar slots that point at one model, and the sibling fallback lists that can take over. */
const MODEL_SLOTS = ['model', 'modelId', 'embeddingModelId', 'routingModelId'];
const FALLBACK_LISTS = ['fallbackModelIds', 'fallbackRoutingModelIds'];

function mentions(value: unknown, ids: Set<string>): boolean {
  if (typeof value === 'string') return ids.has(value);
  if (Array.isArray(value)) return value.some(v => mentions(v, ids));
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([k, v]) => !LABEL_KEYS.has(k) && mentions(v, ids));
  }
  return false;
}

function isRef(value: unknown, ids: Set<string>): boolean {
  if (typeof value === 'string') return ids.has(value);
  const o = value as { modelId?: unknown; targetModelId?: unknown } | null;
  return !!o && typeof o === 'object' && (ids.has(o.modelId as string) || ids.has(o.targetModelId as string));
}

/**
 * Returns a copy of `value` without any reference to `ids`: list entries are dropped,
 * a single-model slot is taken over by the first remaining fallback, or else removed.
 */
export function stripModelRefs<T>(value: T, ids: Set<string>): T {
  if (Array.isArray(value)) return value.filter(v => !isRef(v, ids)).map(v => stripModelRefs(v, ids)) as T;
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (LABEL_KEYS.has(k)) out[k] = v;
    else if (!(typeof v === 'string' && ids.has(v))) out[k] = stripModelRefs(v, ids);
  }
  for (const slot of MODEL_SLOTS) {
    const was = (value as Record<string, unknown>)[slot];
    if (typeof was !== 'string' || !ids.has(was)) continue;
    const list = FALLBACK_LISTS.find(l => Array.isArray(out[l]) && typeof (out[l] as unknown[])[0] === 'string');
    if (!list) continue;
    const rest = out[list] as string[];
    out[slot] = rest[0];
    if (rest.length > 1) out[list] = rest.slice(1); else delete out[list];
  }
  return out as T;
}

/** Where each of `ids` is used: routers (any kind), the user's profiles, experiments. */
export async function findModelUsages(ids: string[]): Promise<ModelUsage[]> {
  const [routers, profiles, experiments] = await Promise.all([readConfig('routers'), readConfig('profiles'), readConfig('experiments')]);
  const usages: ModelUsage[] = [];
  for (const modelId of ids) {
    const one = new Set([modelId]);
    for (const r of routers) if (mentions(r, one)) usages.push({ modelId, type: r.kind ?? 'router', id: r.id, name: r.name ?? r.id });
    for (const p of profiles) if (mentions(p, one)) usages.push({ modelId, type: 'profile', id: p.id, name: p.label ?? p.id });
    for (const e of experiments) if (mentions(e, one)) usages.push({ modelId, type: 'experiment', id: e.id, name: e.name ?? e.id });
  }
  return usages;
}

function inUseMessage(usages: ModelUsage[]): string {
  const ids = [...new Set(usages.map(u => u.modelId))];
  return `Model${ids.length > 1 ? 's' : ''} ${ids.map(id => `"${id}"`).join(', ')} ${ids.length > 1 ? 'are' : 'is'} used by: ${[...new Set(usages.map(u => u.name))].join(', ')}. Delete with cascade to remove ${ids.length > 1 ? 'them' : 'it'} from there too.`;
}

/**
 * Shared by DELETE /api/models/:id, POST /api/models/delete and DELETE /api/instances/:id.
 * Without `cascade` refuses (409, with `usages`) when any model is in use. With `cascade`
 * removes every reference first, then the models: all files or none (rollback on a failed write).
 */
export async function deleteInstances(ids: string[], cascade = false): Promise<InstanceDeleteResult> {
  const want = new Set(ids);
  const instances = await readConfig('instances');
  const targets = instances.filter(i => want.has(i.id));
  if (targets.length !== want.size) {
    const missing = ids.filter(id => !targets.some(t => t.id === id));
    return { ok: false, status: 404, body: { error: 'Not found', missing } };
  }
  const usages = await findModelUsages(ids);
  if (usages.length && !cascade) {
    return { ok: false, status: 409, body: { error: inUseMessage(usages), code: 'model_in_use', usedBy: [...new Set(usages.map(u => u.id))], usages } };
  }

  const remaining = instances.filter(i => !want.has(i.id));
  const writes: (() => Promise<() => Promise<void>>)[] = [];
  const stage = <K extends 'routers' | 'profiles' | 'experiments'>(key: K) => writes.push(async () => {
    const before = await readConfig(key);
    // An experiment judge cannot work without its model: it goes, the verdicts already given stay.
    const after = before.map(x => {
      if (!mentions(x, want)) return x;
      const judge = (x as { judge?: { modelId?: string } }).judge;
      const y = judge?.modelId && want.has(judge.modelId) ? (({ judge: _j, ...rest }) => rest)(x as { judge?: unknown }) : x;
      return stripModelRefs(y, want);
    });
    if (after.some((x, i) => x !== before[i])) await writeConfig(key, after as typeof before);
    return () => writeConfig(key, before);
  });
  if (usages.some(u => u.type !== 'profile' && u.type !== 'experiment')) stage('routers');
  if (usages.some(u => u.type === 'profile')) stage('profiles');
  if (usages.some(u => u.type === 'experiment')) stage('experiments');
  writes.push(async () => {
    await writeConfig('instances', remaining);
    return () => writeConfig('instances', instances);
  });
  // A deleted instance's dedicated conn-for-<id> connection goes with it when nothing else uses it.
  const dedicated = new Set(targets.map(t => `conn-for-${t.id}`).filter(c => targets.some(t => t.connectionId === c) && !remaining.some(i => i.connectionId === c)));
  if (dedicated.size) writes.push(async () => {
    const connections = await readConfig('connections');
    await writeConfig('connections', connections.filter(c => !dedicated.has(c.id)));
    return () => writeConfig('connections', connections);
  });

  // ponytail: rollback across files, not a lock across files; a concurrent edit between read and write can be overwritten.
  const undo: (() => Promise<void>)[] = [];
  try {
    for (const w of writes) undo.unshift(await w());
  } catch (err) {
    for (const u of undo) await u().catch(() => {});
    throw err;
  }
  return { ok: true, detached: usages };
}

export async function deleteInstance(id: string, cascade = false): Promise<InstanceDeleteResult> {
  return deleteInstances([id], cascade);
}
