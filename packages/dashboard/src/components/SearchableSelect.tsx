import React, { useContext, useState, useRef, useEffect, useId } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ReadOnlyContext } from './readOnlyContext';
import { BlockedModelNotice } from './BlockedModelNotice';
import type { BlockedReason } from '../utils/models';

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
  /** Model that receives no traffic (ROUT-898): listed as a disabled row with the reason, never selectable (ROUT-1035). */
  blocked?: BlockedReason;
  /** The model's connection, for the link of a blocked option (ROUT-1035). */
  connectionId?: string;
}

interface SearchableSelectProps {
  options: SelectOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  style?: React.CSSProperties;
  /** Accessible name for the combobox (item-6 replaced native <select>, which lost the <label> association). */
  ariaLabel?: string;
  /** Wiring from FormField: forwarded to the combobox. */
  id?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
  /** Optional value: shows a clear button while a value is set; clearing calls onChange(''). */
  clearable?: boolean;
}

export function SearchableSelect({
  options,
  value,
  onChange,
  placeholder,
  disabled,
  style,
  ariaLabel,
  clearable,
  id,
  'aria-labelledby': labelledBy,
  'aria-describedby': describedBy,
  'aria-invalid': invalid,
}: SearchableSelectProps) {
  const { t } = useTranslation();
  // Read-only form: the value stays readable and in the tab order, only changing it is blocked (RLY-644).
  const readOnly = useContext(ReadOnlyContext);
  const locked = disabled || readOnly;
  const tabStop = readOnly || !disabled;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const comboRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [active, setActive] = useState(0);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    if (open) setTimeout(() => inputRef.current?.focus(), 0);
  }, [open]);

  // A saved value with no option (list not readable, entry deleted) shows as itself, like MultiSelect: the placeholder would claim nothing is set.
  const selected: SelectOption | undefined = options.find(o => o.value === value) ?? (value ? { value, label: value } : undefined);
  // Blocked options stay in the list (ROUT-1035): visible and searchable, disabled, with the reason.
  const filtered = query
    ? options.filter(o => o.label.toLowerCase().includes(query.toLowerCase()))
    : options;

  // Keyboard (ROUT-879): the search field owns focus while open, so it drives the active option.
  useEffect(() => {
    if (!open) return;
    const i = filtered.findIndex(o => o.value === value);
    setActive(i >= 0 && !query ? i : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query]);

  useEffect(() => {
    if (open) document.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active, listId]);

  function close() { setOpen(false); setQuery(''); comboRef.current?.focus(); }
  function choose(v: string) { onChange(v); close(); }

  function onSearchKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive(a => (a + step + filtered.length) % filtered.length);
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      setActive(e.key === 'Home' ? 0 : Math.max(filtered.length - 1, 0));
    } else if (e.key === 'Enter') {
      // Never let Enter reach the surrounding <form>: it would save the draft.
      e.preventDefault();
      e.stopPropagation();
      const opt = filtered[active];
      if (opt && !opt.blocked) choose(opt.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
    // Tab: the browser moves focus on, and the list closes in onBlur below.
  }

  return (
    <div ref={containerRef} style={style}>
    <div style={{ position: 'relative' }}>
      <div
        ref={comboRef}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        id={id}
        aria-label={ariaLabel}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        aria-invalid={invalid}
        aria-disabled={locked || undefined}
        tabIndex={tabStop ? 0 : -1}
        onClick={() => { if (!locked) { setOpen(v => !v); setQuery(''); } }}
        onKeyDown={e => {
          if (locked) return;
          if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setOpen(true);
            setQuery('');
          } else if (e.key === 'Escape') {
            setOpen(false);
          }
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '4px 8px',
          border: '1px solid var(--border)',
          borderRadius: 6,
          background: 'var(--bg-elevated)',
          cursor: locked ? 'not-allowed' : 'pointer',
          fontSize: '0.85rem',
          minHeight: 32,
          userSelect: 'none',
          opacity: locked ? 0.6 : 1,
        }}
      >
        <span style={{ color: selected ? 'var(--text-primary)' : 'var(--text-muted)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={selected?.label}>
          {selected ? selected.label : (placeholder ?? t('common.select'))}
        </span>
        {clearable && selected && !locked && (
          <button
            type="button"
            className="select-clear"
            aria-label={t('common.clear')}
            title={t('common.clear')}
            onClick={e => { e.stopPropagation(); onChange(''); setOpen(false); }}
            onKeyDown={e => e.stopPropagation()}
          >
            <X size={12} />
          </button>
        )}
        <ChevronDown size={14} style={{ flexShrink: 0, marginInlineStart: 6, color: 'var(--text-muted)', transform: open ? 'rotate(180deg)' : undefined, transition: 'transform 0.15s' }} />
      </div>

      {open && (
        <div style={{
          position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 100,
          background: 'var(--bg-elevated)',
          border: '1px solid var(--border)',
          borderRadius: 6,
          marginTop: 4,
          boxShadow: '0 4px 16px rgba(0,0,0,0.5)',
          overflow: 'hidden',
        }}
          // Keep focus in the search field while clicking an option, so onBlur does not close the list first.
          onMouseDown={e => { if (e.target !== inputRef.current) e.preventDefault(); }}
        >
          <div style={{ padding: '6px 8px', borderBottom: '1px solid var(--border)' }}>
            <input
              ref={inputRef}
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={onSearchKeyDown}
              role="searchbox"
              aria-label={t('common.search')}
              aria-controls={listId}
              aria-activedescendant={filtered[active] ? `${listId}-${active}` : undefined}
              placeholder={t('common.search')}
              style={{
                width: '100%',
                background: 'var(--bg-surface)',
                border: '1px solid var(--border)',
                borderRadius: 4,
                padding: '4px 8px',
                fontSize: '0.8rem',
                color: 'var(--text-primary)',
                outline: 'none',
              }}
              onClick={e => e.stopPropagation()}
              onBlur={e => {
                if (!containerRef.current?.contains(e.relatedTarget as Node)) { setOpen(false); setQuery(''); }
              }}
            />
          </div>
          <div id={listId} role="listbox" aria-label={ariaLabel} style={{ maxHeight: 220, overflowY: 'auto' }}>
            {filtered.length === 0 ? (
              <div style={{ padding: '10px 12px', color: 'var(--text-muted)', fontSize: '0.85rem' }}>{t('common.noResults')}</div>
            ) : (
              filtered.map((opt, i) => (
                <div
                  key={opt.value}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={opt.value === value}
                  aria-disabled={opt.blocked ? true : undefined}
                  onClick={() => { if (!opt.blocked) choose(opt.value); }}
                  onMouseMove={() => { if (i !== active) setActive(i); }}
                  style={{
                    padding: '8px 12px',
                    fontSize: '0.85rem',
                    cursor: opt.blocked ? 'not-allowed' : 'pointer',
                    background: opt.value === value || i === active ? 'var(--bg-surface)' : 'var(--bg-elevated)',
                    color: opt.blocked ? 'var(--text-muted)' : opt.value === value ? 'var(--accent)' : 'var(--text-primary)',
                    borderBottom: '1px solid var(--border)',
                  }}
                >
                  <div style={{ overflowWrap: 'anywhere' }}>{opt.label}</div>
                  {opt.description && (
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 2, lineHeight: 1.4 }}>{opt.description}</div>
                  )}
                  {opt.blocked && <BlockedModelNotice reason={opt.blocked} modelId={opt.value} connectionId={opt.connectionId} />}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
      {selected?.blocked && <BlockedModelNotice reason={selected.blocked} modelId={selected.value} connectionId={selected.connectionId} />}
    </div>
  );
}
