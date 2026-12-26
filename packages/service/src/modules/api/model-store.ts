import type { ModelInstance, ProviderConnection } from '@routerly/shared';
import { updateConfig } from '../config/loader.js';
import { editEntries, type Row } from '../config/edit-entries.js';

export interface ModelLists {
  instances: ModelInstance[];
  connections: ProviderConnection[];
}

/**
 * The one way to change instances.json and connections.json together: a model and the connection it uses.
 *
 * Lock order is always instances, then connections, never the other way: never call this or
 * `updateConfig('instances')` from a mutator of `connections`. `mutate` gets the current lists, must not
 * change them in place and returns the same reference for a list it leaves alone; it refuses with
 * `ConfigUpdateAbort`. Connections are published first, then instances: a failed write of the second puts
 * the first back, entry by entry. Returns the saved lists.
 */
export async function updateModels(
  mutate: (instances: ModelInstance[], connections: ProviderConnection[]) => ModelLists | Promise<ModelLists>,
): Promise<ModelLists> {
  let undo: (() => Promise<void>) | undefined;
  let connections: ProviderConnection[] = [];
  const instances = await updateConfig('instances', async (current) => {
    let next = current;
    undo = await editEntries('connections', async (stored) => {
      const result = await mutate(current, stored as ProviderConnection[]);
      next = result.instances;
      connections = result.connections;
      return result.connections as Row[];
    });
    return next;
  }, { onFailure: async () => { await undo?.(); } });
  return { instances, connections };
}
