import { routerUsesModel } from '@routerly/shared';
import type { ModelInstance, RouterConfig } from '@routerly/shared';
import { api } from '../api.js';

/** Availability state of a model as shown by the CLI (same rule as the MCP `status` field). */
export function modelStatus(m: { enabled?: boolean; isNew?: boolean; unavailable?: 'removed' | 'deprecated'; orphan?: boolean }): string {
  if (m.orphan) return 'orphan (connection missing)';
  if (m.unavailable) return `unavailable (${m.unavailable})`;
  if (m.enabled === false) return m.isNew ? 'new' : 'disabled';
  return 'enabled';
}

/** Resolve a connection by id or label. Without `connections:read` the value is returned unchanged
 * (assumed to be an id); an unknown value throws. */
/** The one message for an unknown connection, shared by every command that takes an id or label. */
export const connectionNotFound = (idOrLabel: string): string =>
  `Connection "${idOrLabel}" not found. Run \`routerly connections list\` to see available connections.`;

export async function resolveConnection(idOrLabel: string): Promise<{ id: string; label?: string }> {
  let conns: { id: string; label?: string }[] | undefined;
  try { conns = await api<{ id: string; label?: string }[]>('GET', '/api/connections'); }
  catch { /* no connections:read — use the value as an id */ }
  if (!Array.isArray(conns)) return { id: idOrLabel };
  const match = conns.find(c => c.id === idOrLabel) ?? conns.find(c => c.label === idOrLabel);
  if (!match) throw new Error(connectionNotFound(idOrLabel));
  return match;
}

/** Instances by id. Best-effort: without `connections:read` the map is empty and no status is shown. */
export async function instancesById(): Promise<Map<string, ModelInstance>> {
  try { return new Map((await api<ModelInstance[]>('GET', '/api/instances')).map(i => [i.id, i])); }
  catch { return new Map(); }
}

/** Names of the routers that use the model (directly or through a token). Best-effort: empty without router read access. */
export async function routersUsingModel(modelId: string): Promise<string[]> {
  try {
    return (await api<RouterConfig[]>('GET', '/api/routers')).filter(r => routerUsesModel(r, modelId)).map(r => r.name ?? r.id);
  } catch { return []; }
}
