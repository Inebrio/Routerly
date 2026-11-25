import { ChevronDown, ChevronUp, ChevronsUpDown } from 'lucide-react';
import type { ReactNode } from 'react';

export type SortDir = 'asc' | 'desc';

export function SortIcon({ active, dir }: { active: boolean; dir: SortDir }) {
  if (!active) return <ChevronsUpDown size={13} style={{ opacity: 0.35, marginLeft: 4, flexShrink: 0 }} />;
  const Icon = dir === 'asc' ? ChevronUp : ChevronDown;
  return <Icon size={13} style={{ marginLeft: 4, flexShrink: 0, color: 'var(--accent)' }} />;
}

/** Sortable column header shared by the data tables: aria-sort, keyboard (Enter/Space) and the sort icon. */
export function SortableTh({ label, active, dir, onSort }: { label: ReactNode; active: boolean; dir: SortDir; onSort: () => void }) {
  return (
    <th style={{ cursor: 'pointer', userSelect: 'none' }} aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <span style={{ display: 'inline-flex', alignItems: 'center' }} role="button" tabIndex={0} onClick={onSort}
        onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onSort(); } }}>
        {label}<SortIcon active={active} dir={dir} />
      </span>
    </th>
  );
}
