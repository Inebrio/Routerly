import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** One name/value row; `stored` = the service holds a secret value it never sends back. */
export interface HeaderRow { name: string; value: string; stored: boolean; help?: string }

/** Name / write-only value rows (HTTP headers by default; MCP environment variables). Each caller maps the rows to its API. */
export function HeaderRowsEditor({ rows, onChange, readOnly = false, nameLabel, valueLabel, emptyText, fixedNames = false }: {
  rows: HeaderRow[];
  onChange: (rows: HeaderRow[]) => void;
  readOnly?: boolean;
  nameLabel?: string;
  valueLabel?: string;
  emptyText?: string;
  /** Names come from elsewhere: no adding, and Remove clears the value instead of the row. */
  fixedNames?: boolean;
}) {
  const { t } = useTranslation();
  const set = (i: number, patch: Partial<HeaderRow>) => onChange(rows.map((x, j) => j === i ? { ...x, ...patch } : x));
  const remove = (i: number) => (fixedNames ? set(i, { value: '', stored: false }) : onChange(rows.filter((_, j) => j !== i)));
  const value = valueLabel ?? t('common.headerRows.value');
  return (
    <>
      {rows.map((h, i) => (
        <div key={i} style={{ marginBottom: 6 }}>
          {/* Wraps on a phone: the name must stay readable. */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
            <input className="form-input" aria-label={nameLabel ?? t('common.headerRows.name')} value={h.name} dir="ltr" style={{ flex: '1 1 180px', width: 'auto' }}
              disabled={readOnly || fixedNames || h.stored || h.help !== undefined} placeholder={fixedNames ? '' : 'Authorization'}
              onChange={e => set(i, { name: e.target.value })} />
            <input className="form-input" type="password" autoComplete="off" aria-label={fixedNames ? `${value} ${h.name}` : value} value={h.value} disabled={readOnly}
              style={{ flex: '1 1 180px', width: 'auto' }} placeholder={h.stored ? t('common.headerRows.stored') : ''} onChange={e => set(i, { value: e.target.value })} />
            {!readOnly && <button type="button" className="btn btn-secondary btn-sm" disabled={fixedNames && !h.stored && h.value === ''}
              {...(fixedNames ? { 'aria-label': `${t('common.remove')} ${h.name}` } : {})} onClick={() => remove(i)}>{t('common.remove')}</button>}
          </div>
          {h.help && <p className="form-hint">{h.help}</p>}
        </div>
      ))}
      {rows.length === 0 && emptyText && <p className="badge-note" style={{ marginBottom: 8 }}>{emptyText}</p>}
      {!readOnly && !fixedNames && <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange([...rows, { name: '', value: '', stored: false }])}><Plus size={13} /> {t('common.headerRows.add')}</button>}
    </>
  );
}
