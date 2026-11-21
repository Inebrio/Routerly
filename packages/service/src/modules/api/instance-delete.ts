import { routerUsesModel } from '@routerly/shared';
import { readConfig, writeConfig } from '../config/loader.js';

export type InstanceDeleteResult =
  | { ok: true }
  | { ok: false; status: 404 | 409; body: Record<string, unknown> };

/** Shared by DELETE /api/models/:id and DELETE /api/instances/:id: refuses when a router uses the model, drops its dedicated connection. */
export async function deleteInstance(id: string): Promise<InstanceDeleteResult> {
  const instances = await readConfig('instances');
  const target = instances.find(i => i.id === id);
  if (!target) return { ok: false, status: 404, body: { error: 'Not found' } };
  const usedBy = (await readConfig('routers')).filter(r => routerUsesModel(r, id));
  if (usedBy.length) {
    return { ok: false, status: 409, body: { error: `Model "${id}" is used by router(s): ${usedBy.map(r => r.name ?? r.id).join(', ')}. Remove it from them first.`, usedBy: usedBy.map(r => r.id) } };
  }
  const filtered = instances.filter(i => i.id !== id);
  await writeConfig('instances', filtered);

  // If the deleted instance owned its dedicated conn-for-<id> connection and no other
  // instance references it, remove the connection too.
  const dedicatedId = `conn-for-${id}`;
  if (target.connectionId === dedicatedId && !filtered.some(i => i.connectionId === dedicatedId)) {
    const connections = await readConfig('connections');
    const filteredConnections = connections.filter(c => c.id !== dedicatedId);
    if (filteredConnections.length !== connections.length) await writeConfig('connections', filteredConnections);
  }
  return { ok: true };
}
