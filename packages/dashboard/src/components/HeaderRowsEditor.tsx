import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** One request header; `stored` = the service holds a secret value it never sends back. */
export interface HeaderRow { name: string; value: string; stored: boolean }

/** Name/value rows for write-only headers (MCP servers, integrations). Each caller maps the rows to its API. */
export function HeaderRowsEditor({ rows, onChange, readOnly = false }: {
  rows: HeaderRow[];
  onChange: (rows: HeaderRow[]) => void;
  readOnly?: boolean;
}) {
  const { t } = useTranslation();
  const set = (i: number, patch: Partial<HeaderRow>) => onChange(rows.map((x, j) => j === i ? { ...x, ...patch } : x));
  return (
    <>
      {rows.map((h, i) => (
        <div key={i} className="form-row" style={{ gridTemplateColumns: '1fr 1fr auto', marginBottom: 6 }}>
          <input className="form-input" aria-label={t('common.headerRows.name')} value={h.name} disabled={readOnly || h.stored} placeholder="Authorization"
            onChange={e => set(i, { name: e.target.value })} />
          <input className="form-input" type="password" autoComplete="off" aria-label={t('common.headerRows.value')} value={h.value} disabled={readOnly}
            placeholder={h.stored ? t('common.headerRows.stored') : ''} onChange={e => set(i, { value: e.target.value })} />
          {!readOnly && <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange(rows.filter((_, j) => j !== i))}>{t('common.remove')}</button>}
        </div>
      ))}
      {!readOnly && <button type="button" className="btn btn-secondary btn-sm" onClick={() => onChange([...rows, { name: '', value: '', stored: false }])}><Plus size={13} /> {t('common.headerRows.add')}</button>}
    </>
  );
}
