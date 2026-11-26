import React, { useState, useRef, useEffect } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { BlockedModelNotice } from './BlockedModelNotice';
import type { BlockedReason } from '../utils/models';

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
  /** Current value that receives no traffic (ROUT-898): shown with a warning, never offered among the choices. */
  blocked?: BlockedReason;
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
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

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

  const selected = options.find(o => o.value === value);
  const offered = options.filter(o => !o.blocked);
  const filtered = query
    ? offered.filter(o => o.label.toLowerCase().includes(query.toLowerCase()))
    : offered;

  return (
    <div ref={containerRef} style={style}>
    <div style={{ position: 'relative' }}>
      <div
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        id={id}
        aria-label={ariaLabel}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        aria-invalid={invalid}
        aria-disabled={disabled || undefined}
        tabIndex={disabled ? -1 : 0}
        onClick={() => { if (!disabled) { setOpen(v => !v); setQuery(''); } }}
        onKeyDown={e => {
          if (disabled) return;
          if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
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
          cursor: disabled ? 'not-allowed' : 'pointer',
          fontSize: '0.85rem',
          minHeight: 32,
          userSelect: 'none',
          opacity: disabled ? 0.6 : 1,
        }}
      >
        <span style={{ color: selected ? 'var(--text-primary)' : 'var(--text-muted)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={selected?.label}>
          {selected ? selected.label : (placeholder ?? t('common.select'))}
        </span>
        {clearable && selected && !disabled && (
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
        }}>
          <div style={{ padding: '6px 8px', borderBottom: '1px solid var(--border)' }}>
            <input
              ref={inputRef}
              value={query}
              onChange={e => setQuery(e.target.value)}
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
            />
          </div>
          <div style={{ maxHeight: 220, overflowY: 'auto' }}>
            {filtered.length === 0 ? (
              <div style={{ padding: '10px 12px', color: 'var(--text-muted)', fontSize: '0.85rem' }}>{t('common.noResults')}</div>
            ) : (
              filtered.map(opt => (
                <div
                  key={opt.value}
                  role="option"
                  aria-selected={opt.value === value}
                  onClick={() => { onChange(opt.value); setOpen(false); setQuery(''); }}
                  style={{
                    padding: '8px 12px',
                    fontSize: '0.85rem',
                    cursor: 'pointer',
                    background: opt.value === value ? 'var(--bg-surface)' : 'var(--bg-elevated)',
                    color: opt.value === value ? 'var(--accent)' : 'var(--text-primary)',
                    borderBottom: '1px solid var(--border)',
                  }}
                  onMouseEnter={e => { if (opt.value !== value) (e.currentTarget as HTMLElement).style.background = 'var(--bg-surface)'; }}
                  onMouseLeave={e => { if (opt.value !== value) (e.currentTarget as HTMLElement).style.background = 'var(--bg-elevated)'; }}
                >
                  <div style={{ overflowWrap: 'anywhere' }}>{opt.label}</div>
                  {opt.description && (
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 2, lineHeight: 1.4 }}>{opt.description}</div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
      {selected?.blocked && <BlockedModelNotice reason={selected.blocked} />}
    </div>
  );
}
