import { useCallback, useState } from 'react';

/** Row selection of a paged table: a set of ids, per-row toggle and "select this page" over the selectable ids. */
export function useRowSelection() {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const toggle = useCallback((id: string) =>
    setSelected(s => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; }), []);
  const clear = useCallback(() => setSelected(new Set()), []);
  const isPageSelected = (pageIds: string[]) => pageIds.length > 0 && pageIds.every(id => selected.has(id));
  const togglePage = (pageIds: string[]) => {
    const all = isPageSelected(pageIds);
    setSelected(s => { const n = new Set(s); pageIds.forEach(id => (all ? n.delete(id) : n.add(id))); return n; });
  };
  return { selected, toggle, clear, isPageSelected, togglePage };
}
