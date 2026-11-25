import React, { useState } from 'react';
import { ArrowDown, ArrowUp, GripVertical } from 'lucide-react';
import { useTranslation } from 'react-i18next';

interface SortableListProps<T> {
  items: T[];
  getKey: (item: T) => string;
  onChange: (items: T[]) => void;
  /** Row content; `index` is 0-based. The list adds the handle and the move buttons. */
  renderItem: (item: T, index: number) => React.ReactNode;
  /** Trailing per-row actions (e.g. remove). */
  renderActions?: (item: T, index: number) => React.ReactNode;
  /** Accessible name of the list. */
  ariaLabel: string;
  /** Read-only: no handle drag, move buttons disabled. */
  disabled?: boolean;
  /** Rows with one single-line field (no label above it): tight, content centred. */
  compact?: boolean;
}

export function moveItem<T>(items: T[], from: number, to: number): T[] {
  if (from === to || to < 0 || to >= items.length) return items;
  const copy = items.slice();
  const [moved] = copy.splice(from, 1);
  copy.splice(to, 0, moved!);
  return copy;
}

/**
 * Shared ordered list. Order can be changed by dragging the handle or, for keyboard
 * and assistive technology, with the up/down buttons of each row.
 */
export function SortableList<T>({ items, getKey, onChange, renderItem, renderActions, ariaLabel, disabled, compact }: SortableListProps<T>) {
  const { t } = useTranslation();
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);

  return (
    <ul className={`sortable-list${compact ? ' compact' : ''}`} aria-label={ariaLabel}>
      {items.map((item, idx) => (
        <li
          key={getKey(item)}
          className={`sortable-row${dragIdx === idx ? ' dragging' : ''}${overIdx === idx && dragIdx !== null && dragIdx !== idx ? ' drop-target' : ''}`}
          draggable={!disabled && dragIdx === idx}
          onDragOver={e => { if (dragIdx !== null) { e.preventDefault(); setOverIdx(idx); } }}
          onDrop={e => { e.preventDefault(); if (dragIdx !== null) onChange(moveItem(items, dragIdx, idx)); setDragIdx(null); setOverIdx(null); }}
          onDragEnd={() => { setDragIdx(null); setOverIdx(null); }}
        >
          {/* Dragging starts only from the handle, so text selection inside fields keeps working. */}
          <span
            className="sortable-handle"
            aria-hidden="true"
            aria-disabled={disabled}
            title={t('common.sortable.drag')}
            onMouseDown={() => { if (!disabled) setDragIdx(idx); }}
            onMouseUp={() => setDragIdx(null)}
          >
            <GripVertical size={16} />
          </span>
          <div className="sortable-order">
            <button type="button" className="btn-icon" disabled={disabled || idx === 0}
              aria-label={t('common.sortable.moveUp', { n: idx + 1 })} title={t('common.sortable.moveUp', { n: idx + 1 })}
              onClick={() => onChange(moveItem(items, idx, idx - 1))}><ArrowUp size={14} /></button>
            <button type="button" className="btn-icon" disabled={disabled || idx === items.length - 1}
              aria-label={t('common.sortable.moveDown', { n: idx + 1 })} title={t('common.sortable.moveDown', { n: idx + 1 })}
              onClick={() => onChange(moveItem(items, idx, idx + 1))}><ArrowDown size={14} /></button>
          </div>
          <div className="sortable-body">{renderItem(item, idx)}</div>
          {renderActions && <div className="sortable-actions">{renderActions(item, idx)}</div>}
        </li>
      ))}
    </ul>
  );
}
