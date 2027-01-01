import React, { useContext, useState, useRef, useEffect } from 'react';
import { X, ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ReadOnlyContext } from './readOnlyContext';
import { BlockedModelNotice } from './BlockedModelNotice';
import type { BlockedReason } from '../utils/models';

export interface Option {
  value: string;
  label: string;
  /** Value that receives no traffic (ROUT-898): warned about; listed as a disabled row, never selectable (ROUT-1035). */
  blocked?: BlockedReason;
  /** The model's connection, for the link of a blocked option (ROUT-1035). */
  connectionId?: string;
}

interface MultiSelectProps {
  options: Option[];
  value: string[];
  onChange: (value: string[]) => void;
  placeholder?: string;
  disabled?: boolean;
  /** Accessible name of the control. */
  ariaLabel?: string;
  /** Wiring from FormField: forwarded to the control. */
  id?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
}

export function MultiSelect({ options, value, onChange, placeholder, disabled, ariaLabel, id, 'aria-labelledby': labelledBy, 'aria-describedby': describedBy, 'aria-invalid': invalid }: MultiSelectProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  // Read-only form (RLY-644): a labelled group, so the values stay readable and reachable; nothing changes them.
  const readOnly = useContext(ReadOnlyContext);
  const locked = disabled || readOnly;
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const selectedOptions: Option[] = value.map(v => options.find(o => o.value === v) || { value: v, label: v });
  // Blocked options stay listed (ROUT-1035): visible and disabled with the reason, never added.
  const unselectedOptions = options.filter(o => !value.includes(o.value));

  const toggleOption = (val: string) => {
    if (locked) return;
    if (value.includes(val)) onChange(value.filter(v => v !== val));
    else if (!options.find(o => o.value === val)?.blocked) onChange([...value, val]);
  };

  return (
    <div ref={containerRef} style={{ width: '100%' }}>
    <div style={{ position: 'relative' }}>
      <div
        className={`form-input ${locked ? 'disabled' : ''}`}
        style={{
          minHeight: 38,
          display: 'flex',
          flexWrap: 'wrap',
          gap: 6,
          alignItems: 'center',
          cursor: locked ? 'not-allowed' : 'pointer',
          padding: '4px 8px',
          paddingRight: 32,
          position: 'relative'
        }}
        role={readOnly ? 'group' : 'button'}
        id={id}
        aria-label={ariaLabel}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        aria-invalid={invalid}
        aria-expanded={readOnly ? undefined : open}
        aria-haspopup={readOnly ? undefined : 'listbox'}
        aria-disabled={locked || undefined}
        tabIndex={disabled && !readOnly ? -1 : 0}
        onClick={() => !locked && setOpen(!open)}
        onKeyDown={e => {
          if (locked || e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); }
          else if (e.key === 'Escape') setOpen(false);
        }}
      >
        {selectedOptions.length === 0 && <span style={{ color: 'var(--text-secondary)' }}>{placeholder ?? t('common.select')}</span>}
        {selectedOptions.map(opt => (
          <div
            key={opt.value}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border)',
              borderRadius: 4,
              padding: '2px 8px',
              fontSize: '0.85rem',
            }}
            {...(readOnly ? {} : { role: 'button', tabIndex: disabled ? -1 : 0, 'aria-label': `${t('common.remove')} ${opt.label}` })}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); toggleOption(opt.value); } }}
            onClick={(e) => { e.stopPropagation(); toggleOption(opt.value); }}
          >
            {opt.label}
            {!readOnly && <X size={14} aria-hidden style={{ cursor: 'pointer', opacity: 0.7 }} />}
          </div>
        ))}
        <ChevronDown size={18} style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
      </div>

      {open && (
        <div style={{
          position: 'absolute', top: '100%', left: 0, right: 0,
          background: 'var(--bg-elevated)',
          border: '1px solid var(--border)',
          borderRadius: 4,
          marginTop: 4,
          maxHeight: 250,
          overflowY: 'auto',
          zIndex: 1000,
          boxShadow: '0 4px 12px rgba(0,0,0,0.4)'
        }} role="listbox" aria-multiselectable="true">
          {unselectedOptions.length === 0 ? (
            <div style={{ padding: '8px 12px', color: 'var(--text-muted)', fontSize: '0.85rem' }}>{t('common.noRemainingOptions')}</div>
          ) : (
            unselectedOptions.map(opt => (
              <div
                key={opt.value}
                role="option"
                aria-selected={false}
                aria-disabled={opt.blocked ? true : undefined}
                tabIndex={0}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleOption(opt.value); } else if (e.key === 'Escape') setOpen(false); }}
                style={{ padding: '10px 12px', cursor: opt.blocked ? 'not-allowed' : 'pointer', fontSize: '0.85rem', color: opt.blocked ? 'var(--text-muted)' : undefined, borderBottom: '1px solid var(--border)' }}
                onMouseEnter={e => (e.currentTarget.style.background = 'var(--bg-surface)')}
                onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                onClick={() => toggleOption(opt.value)}
              >
                {opt.label}
                {opt.blocked && <BlockedModelNotice reason={opt.blocked} modelId={opt.value} connectionId={opt.connectionId} />}
              </div>
            ))
          )}
        </div>
      )}
    </div>
      {selectedOptions.map(o => o.blocked && <BlockedModelNotice key={o.value} reason={o.blocked} id={o.label} modelId={o.value} connectionId={o.connectionId} />)}
    </div>
  );
}
