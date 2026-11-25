import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export interface SecretRow { name: string; value: string; stored: boolean; help?: string }

interface Props {
  rows: SecretRow[];
  onChange: (rows: SecretRow[]) => void;
  readOnly: boolean;
  nameLabel: string;
  valueLabel: string;
  storedPlaceholder: string;
  emptyText: string;
  namePlaceholder?: string;
  /** Names come from elsewhere: no adding, and Remove clears the value instead of the row. */
  fixedNames?: boolean;
  addLabel?: string;
}

/** Name / write-only value rows: a stored value is never shown, an empty one keeps it. Used by headers and environment variables. */
export function SecretValueRows({ rows, onChange, readOnly, nameLabel, valueLabel, storedPlaceholder, emptyText, namePlaceholder, fixedNames, addLabel }: Props) {
  const { t } = useTranslation();
  const set = (i: number, p: Partial<SecretRow>) => onChange(rows.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const remove = (i: number) => (fixedNames ? set(i, { value: '', stored: false }) : onChange(rows.filter((_, j) => j !== i)));
  return (
    <>
      {rows.map((h, i) => (
        <div key={i} className="form-group">
          {/* Wraps on a phone: the name must stay readable. */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
            <input className="form-input" aria-label={nameLabel} value={h.name} placeholder={namePlaceholder} dir="ltr" style={{ flex: '1 1 180px', width: 'auto' }}
              disabled={readOnly || fixedNames || h.stored || h.help !== undefined} onChange={e => set(i, { name: e.target.value })} />
            <input className="form-input" type="password" autoComplete="off" aria-label={fixedNames ? `${valueLabel} ${h.name}` : valueLabel} value={h.value}
              style={{ flex: '1 1 180px', width: 'auto' }}
              placeholder={h.stored ? storedPlaceholder : ''} onChange={e => set(i, { value: e.target.value })} />
            <button type="button" className="btn btn-secondary btn-sm" disabled={fixedNames && !h.stored && h.value === ''}
              aria-label={`${t('common.remove')} ${h.name}`.trim()} onClick={() => remove(i)}>{t('common.remove')}</button>
          </div>
          {h.help && <p className="form-hint">{h.help}</p>}
        </div>
      ))}
      {rows.length === 0 && <p className="badge-note" style={{ marginBottom: 8 }}>{emptyText}</p>}
      {addLabel && <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange([...rows, { name: '', value: '', stored: false }])}><Plus size={13} /> {addLabel}</button>}
    </>
  );
}
