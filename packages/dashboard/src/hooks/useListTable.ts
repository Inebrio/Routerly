import { useState } from 'react';
import type { SortDir } from '../components/SortableTh';

const PAGE_SIZE = 20;

/** Filter, sort by name and paging of a short list, as the Provider lists do. `text` is what the filter looks into. */
export function useListTable<T>(rows: T[], name: (r: T) => string, text: (r: T) => string) {
  const [search, setSearch] = useState('');
  const [dir, setDir] = useState<SortDir>('asc');
  const [page, setPage] = useState(1);
  const q = search.trim().toLowerCase();
  const found = rows.filter(r => !q || text(r).toLowerCase().includes(q))
    .sort((a, b) => name(a).localeCompare(name(b)) * (dir === 'asc' ? 1 : -1));
  const totalPages = Math.max(1, Math.ceil(found.length / PAGE_SIZE));
  const current = Math.min(page, totalPages);
  return {
    search,
    setSearch: (v: string) => { setSearch(v); setPage(1); },
    dir,
    toggleSort: () => { setDir(d => (d === 'asc' ? 'desc' : 'asc')); setPage(1); },
    found: found.length,
    rows: found.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE),
    page: current,
    totalPages,
    setPage,
  };
}
