import React, { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, GripVertical } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ReadOnlyContext } from './readOnlyContext';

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
  /** Extra class of a row that needs its own layout (e.g. a lone badge with no label): content centred on the row. */
  rowClassName?: (item: T, index: number) => string | undefined;
}

/** Private drag type: a drop into a text field must not insert text. */
const DRAG_TYPE = 'application/x-routerly-sortable';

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
export function SortableList<T>({ items, getKey, onChange, renderItem, renderActions, ariaLabel, disabled: disabledProp, compact, rowClassName }: SortableListProps<T>) {
  const { t } = useTranslation();
  const readOnly = useContext(ReadOnlyContext);
  const disabled = disabledProp || readOnly;
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // After a move button: where the moved row now sits and the direction, so the focus follows the row.
  const focusAfterMove = useRef<{ idx: number; dir: 1 | -1 } | null>(null);

  // A press on the handle that is released elsewhere (no drag started) ends the drag: the row stops being draggable,
  // so text selected in a field keeps working.
  useEffect(() => {
    if (dragIdx === null) return;
    const stop = () => setDragIdx(null);
    window.addEventListener('mouseup', stop);
    return () => window.removeEventListener('mouseup', stop);
  }, [dragIdx]);

  useLayoutEffect(() => {
    const target = focusAfterMove.current;
    if (!target) return;
    focusAfterMove.current = null;
    const buttons = listRef.current?.children[target.idx]?.querySelectorAll<HTMLButtonElement>('.sortable-order button');
    if (!buttons || buttons.length < 2) return;
    // The button that moved the row; when it is now disabled (first or last row) the opposite one.
    const preferred = buttons[target.dir === -1 ? 0 : 1]!;
    const opposite = buttons[target.dir === -1 ? 1 : 0]!;
    (preferred.disabled ? opposite : preferred).focus();
  });

  function moveBy(idx: number, dir: 1 | -1) {
    focusAfterMove.current = { idx: idx + dir, dir };
    onChange(moveItem(items, idx, idx + dir));
  }

  return (
    <ul ref={listRef} className={`sortable-list${compact ? ' compact' : ''}`} aria-label={ariaLabel}>
      {items.map((item, idx) => {
        const extra = rowClassName?.(item, idx);
        return (
          <li
            key={getKey(item)}
            className={`sortable-row${dragIdx === idx ? ' dragging' : ''}${overIdx === idx && dragIdx !== null && dragIdx !== idx ? ' drop-target' : ''}${extra ? ` ${extra}` : ''}`}
            draggable={!disabled && dragIdx === idx}
            onDragStart={e => {
              // Only the dragged row itself (not a nested list or a text selection inside a field).
              if (e.target !== e.currentTarget) return;
              e.dataTransfer.effectAllowed = 'move';
              // Firefox does not start a drag without data.
              e.dataTransfer.setData(DRAG_TYPE, String(idx));
            }}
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
            >
              <GripVertical size={16} />
            </span>
            <div className="sortable-order">
              <button type="button" className="btn-icon" disabled={disabled || idx === 0}
                aria-label={t('common.sortable.moveUp', { n: idx + 1 })} title={t('common.sortable.moveUp', { n: idx + 1 })}
                onClick={() => moveBy(idx, -1)}><ArrowUp size={14} /></button>
              <button type="button" className="btn-icon" disabled={disabled || idx === items.length - 1}
                aria-label={t('common.sortable.moveDown', { n: idx + 1 })} title={t('common.sortable.moveDown', { n: idx + 1 })}
                onClick={() => moveBy(idx, 1)}><ArrowDown size={14} /></button>
            </div>
            <div className="sortable-body">{renderItem(item, idx)}</div>
            {renderActions && <div className="sortable-actions">{renderActions(item, idx)}</div>}
          </li>
        );
      })}
    </ul>
  );
}
