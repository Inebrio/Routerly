import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { EmptyState } from './EmptyState';

export interface RowGridColumn { label: string; width: string }
export interface RowGridRow {
  key: string | number;
  /** One node per column; `null` = not applicable for this row (shown as "—"). */
  cells: (ReactNode | null)[];
  onRemove?: () => void;
}

/**
 * Aligned rows with column headers (ROUT-873): fixed columns, remove as an icon button with a
 * tooltip, empty state when there are no rows. On a phone each row becomes a card and every cell
 * carries its column label. The "Add" button lives below the grid, owned by the caller.
 */
export function RowGrid({ columns, rows, emptyTitle, removeLabel }: {
  columns: RowGridColumn[];
  rows: RowGridRow[];
  emptyTitle: string;
  /** Omit for a read-only grid (the audit change table): no remove column. */
  removeLabel?: string;
}) {
  const { t } = useTranslation();
  const template = [...columns.map(c => c.width), ...(removeLabel ? ['32px'] : [])].join(' ');
  const style = { '--row-grid-cols': template } as React.CSSProperties;
  if (rows.length === 0) return <EmptyState compact title={emptyTitle} />;
  return (
    <div role="table" aria-label={emptyTitle}>
      <div className="row-grid row-grid-head" role="row" style={style}>
        {columns.map(c => <div key={c.label} role="columnheader">{c.label}</div>)}
        {removeLabel && <div role="columnheader"><span className="sr-only">{removeLabel}</span></div>}
      </div>
      {rows.map(row => (
        <div className="row-grid" role="row" key={row.key} style={style}>
          {columns.map((c, i) => (
            <div role="cell" key={c.label}>
              <span className="row-grid-cell-label">{c.label}</span>
              {row.cells[i] ?? <span className="row-grid-na" aria-label={t('common.notApplicable')}>—</span>}
            </div>
          ))}
          {removeLabel && (
            <div role="cell">
              {row.onRemove && (
                <button type="button" className="btn-icon" title={removeLabel} aria-label={removeLabel} onClick={row.onRemove}>
                  <X size={16} />
                </button>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
