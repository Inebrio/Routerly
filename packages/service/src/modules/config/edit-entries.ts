import { updateConfig } from './loader.js';

export type Row = { id: string };
type ListKey = 'routers' | 'profiles' | 'experiments' | 'instances' | 'connections';

/**
 * Changes some entries of one file under its lock, for a change that spans files. Returns the undo: it
 * puts back, by id, only the entries this change touched (a removed one is re-added at its place, an added
 * one is removed), so an edit made meanwhile to any other entry survives.
 */
export async function editEntries(key: ListKey, edit: (list: Row[]) => Row[] | Promise<Row[]>): Promise<() => Promise<void>> {
  /** id → the entry as it was and its position; `undefined` = it did not exist. */
  const originals = new Map<string, { row: Row; index: number } | undefined>();
  await updateConfig(key, async (current) => {
    const list = current as unknown as Row[];
    const next = await edit(list);
    if ((next as unknown) === current) return current;
    const byId = new Map(next.map(x => [x.id, x] as const));
    list.forEach((row, index) => { if (byId.get(row.id) !== row) originals.set(row.id, { row, index }); });
    const had = new Set(list.map(x => x.id));
    for (const x of next) if (!had.has(x.id)) originals.set(x.id, undefined);
    if (originals.size === 0) return current;
    return next as unknown as typeof current;
  });
  return async () => {
    if (originals.size === 0) return;
    await updateConfig(key, (current) => {
      const list = current as unknown as Row[];
      const restored = list.flatMap(x => {
        if (!originals.has(x.id)) return [x];
        const original = originals.get(x.id);
        return original ? [original.row] : [];
      });
      const present = new Set(list.map(x => x.id));
      for (const [id, original] of originals) if (original && !present.has(id)) restored.splice(original.index, 0, original.row);
      return restored as unknown as typeof current;
    });
  };
}
