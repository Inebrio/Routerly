import React from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { ConnectionQuota, DeclaredQuotaWindow, EffectiveQuotaWeights, QuotaWeights, QuotaWindowStatus } from '@routerly/shared';
import { getConnectionQuota } from '../api';
import { AdvancedSettings } from './AdvancedSettings';
import { FormField } from './FormField';
import { SearchableSelect } from './SearchableSelect';

const WINDOWS = ['unified-5h', 'unified-7d', 'daily', 'monthly', 'requests', 'tokens', 'input-tokens'];
/** Readable name of a provider quota window key (`monthly`, `unified-5h`, `requests`...); an unknown key shows as is. */
export function quotaWindowLabel(t: TFunction, key: string): string {
  const full = `common.quotaWindows.${key}`;
  const direct = t(full);
  if (direct && direct !== full) return direct;
  // ROUT-1200: a family window (`unified-7d_opus`) is the base window plus a model family: label the base, keep the family name.
  const sep = key.lastIndexOf('_');
  if (sep > 0) {
    const baseKey = `common.quotaWindows.${key.slice(0, sep)}`;
    const base = t(baseKey);
    if (base && base !== baseKey) return `${base} · ${key.slice(sep + 1)}`;
  }
  return key;
}

const SUB: React.CSSProperties = { display: 'block', fontSize: '0.72rem', color: 'var(--text-muted)', marginBottom: 4 };
const ERR: React.CSSProperties = { fontSize: '0.72rem', color: 'var(--danger)', marginTop: 4 };

/** True when the server would reject this quota. Parents use it to block save. */
export function quotaSourcesInvalid(v: ConnectionQuota | undefined): boolean {
  return (v?.declared ?? []).some(d => !d.window || d.used < 0 || (d.unit === 'units' && !(d.limit && d.limit > 0)));
}

/** What to send: nothing set becomes null (clears on update, omitted on create). */
export function quotaForSave(v: ConnectionQuota | undefined): ConnectionQuota | null {
  if (!v) return null;
  const out: ConnectionQuota = {
    ...(v.header === false ? { header: false } : {}),
    ...(v.headerMaxAgeSec ? { headerMaxAgeSec: v.headerMaxAgeSec } : {}),
    ...(v.declared?.length ? { declared: v.declared } : {}),
    ...(v.freeWindow ? { freeWindow: v.freeWindow } : {}),
    // Not edited here: set from the CLI, API or MCP (ROUT-1258); kept so saving the form never drops them.
    // A weight left empty is not sent: it follows the model price again (ROUT-1258).
    ...(v.weights && Object.values(v.weights).some(n => n !== undefined) ? { weights: Object.fromEntries(Object.entries(v.weights).filter(([, n]) => n !== undefined)) } : {}),
  };
  return Object.keys(out).length ? out : null;
}

const toLocal = (iso?: string) => (iso ? new Date(iso).toISOString().slice(0, 16) : '');

/** Real-quota sources of a connection: provider headers, operator-declared readings (ROUT-570) and token weights (ROUT-1258). */
export function QuotaSourcesEditor({ value, onChange, readOnly = false, connectionId, serverErrors = {} }: {
  value: ConnectionQuota | undefined;
  onChange: (v: ConnectionQuota) => void;
  readOnly?: boolean;
  /** A saved connection: its effective weights per model are shown. */
  connectionId?: string;
  /** Server messages by field path (`quota.weights.input`), shown under their field. */
  serverErrors?: Record<string, string>;
}) {
  const { t } = useTranslation();
  const q = value ?? {};
  const declared = q.declared ?? [];
  const setDeclared = (d: DeclaredQuotaWindow[]) => onChange({ ...q, declared: d });
  const patch = (i: number, p: Partial<DeclaredQuotaWindow>) =>
    setDeclared(declared.map((d, j) => (j === i ? { ...d, ...p, declaredAt: new Date().toISOString() } : d)));
  const weights: QuotaWeights = q.weights ?? {};
  const setWeight = (key: keyof QuotaWeights, raw: string) => {
    const { weights: _w, ...rest } = q;
    const text = raw.trim();
    const next: QuotaWeights = { ...weights };
    if (text === '') delete next[key];
    else next[key] = Number(text);
    onChange(Object.keys(next).length ? { ...rest, weights: next } : rest);
  };

  return (
    <div>
      <h3 className="section-title">{t('connections.form.quota.title')}</h3>
      <p className="section-desc">{t('connections.form.quota.desc')}</p>
      <div className="form-group">
        <label htmlFor="quota-header" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: '0.85rem', marginBottom: 0 }}>
          <input type="checkbox" id="quota-header" checked={q.header !== false} disabled={readOnly}
            onChange={e => onChange({ ...q, header: e.target.checked })} style={{ width: 16, height: 16 }} />
          {t('connections.form.quota.header')}
        </label>
        <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('connections.form.quota.headerHint')}</div>
      </div>
      <div className="form-group">
        <label className="form-label" htmlFor="quota-max-age">{t('connections.form.quota.headerMaxAge')}</label>
        <input id="quota-max-age" className="form-input" type="number" min={1} disabled={readOnly || q.header === false}
          value={q.headerMaxAgeSec ?? ''} placeholder={t('connections.form.quota.headerMaxAgePlaceholder')}
          onChange={e => { const { headerMaxAgeSec: _d, ...rest } = q; onChange(e.target.value ? { ...rest, headerMaxAgeSec: Number(e.target.value) } : rest); }} />
      </div>
      <div className="form-group">
        <span style={SUB}>{t('connections.form.quota.freeWindow')}</span>
        <SearchableSelect ariaLabel={t('connections.form.quota.freeWindow')} value={q.freeWindow ?? ''} disabled={readOnly}
          onChange={v => { const { freeWindow: _f, ...rest } = q; onChange(v ? { ...rest, freeWindow: v } : rest); }}
          options={[{ value: '', label: t('connections.form.quota.freeWindowNone') }, ...[...new Set([...WINDOWS, ...(q.freeWindow ? [q.freeWindow] : [])])].map(w => ({ value: w, label: quotaWindowLabel(t, w) }))]} />
        <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('connections.form.quota.freeWindowHint')}</div>
      </div>
      <span className="form-label">{t('connections.form.quota.declared')}</span>
      {declared.length === 0 && <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>{t('connections.form.quota.declaredEmpty')}</div>}
      {declared.map((d, i) => {
        const bad = d.unit === 'units' && !(d.limit && d.limit > 0);
        return (
          <div key={i} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8, margin: '8px 0', alignItems: 'end' }}>
            <div>
              <span style={SUB}>{t('connections.form.quota.window')}</span>
              <SearchableSelect ariaLabel={t('connections.form.quota.window')} value={d.window} disabled={readOnly}
                onChange={v => patch(i, { window: v })} options={[...new Set([...WINDOWS, d.window])].map(w => ({ value: w, label: quotaWindowLabel(t, w) }))} />
            </div>
            <div>
              <span style={SUB}>{t('connections.form.quota.unit')}</span>
              <SearchableSelect ariaLabel={t('connections.form.quota.unit')} value={d.unit} disabled={readOnly}
                onChange={v => { const { limit: _l, ...rest } = d; patch(i, { ...rest, unit: v as 'percent' | 'units' }); }}
                options={(['percent', 'units'] as const).map(u => ({ value: u, label: t(`connections.form.quota.unit_${u}`) }))} />
            </div>
            <div>
              <span style={SUB}>{t('connections.form.quota.used')}</span>
              <input className="form-input" type="number" min={0} aria-label={t('connections.form.quota.used')} value={d.used} disabled={readOnly}
                onChange={e => patch(i, { used: Number(e.target.value) })} />
            </div>
            {d.unit === 'units' && (
              <div>
                <span style={SUB}>{t('connections.form.quota.limit')}</span>
                <input className="form-input" type="number" min={1} aria-label={t('connections.form.quota.limit')} value={d.limit ?? ''} disabled={readOnly}
                  onChange={e => patch(i, { limit: Number(e.target.value) })} />
                {bad && <div role="alert" style={ERR}>{t('connections.form.quota.limitRequired')}</div>}
              </div>
            )}
            <div>
              <span style={SUB}>{t('connections.form.quota.resetsAt')}</span>
              <input className="form-input" type="datetime-local" aria-label={t('connections.form.quota.resetsAt')} value={toLocal(d.resetsAt)} disabled={readOnly}
                onChange={e => { const { resetsAt: _r, ...rest } = d; setDeclared(declared.map((x, j) => (j === i ? (e.target.value ? { ...rest, resetsAt: new Date(e.target.value + 'Z').toISOString() } : rest) : x))); }} />
            </div>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{t('connections.form.quota.declaredAt', { at: d.declaredAt.slice(0, 16).replace('T', ' ') })}</div>
            {!readOnly && (
              <button type="button" className="btn btn-secondary" aria-label={t('connections.form.quota.remove')}
                onClick={() => setDeclared(declared.filter((_, j) => j !== i))}>{t('connections.form.quota.remove')}</button>
            )}
          </div>
        );
      })}
      {!readOnly && (
        <button type="button" className="btn btn-secondary" onClick={() => setDeclared([...declared, { window: 'unified-5h', unit: 'percent', used: 0, declaredAt: new Date().toISOString() }])}>
          {t('connections.form.quota.add')}
        </button>
      )}
      <QuotaWeightFields weights={weights} onWeight={setWeight} readOnly={readOnly} serverErrors={serverErrors} connectionId={connectionId} />
    </div>
  );
}

const WEIGHT_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

/**
 * Quota weight per token kind (ROUT-1258): four optional numbers, empty = from the model price. Under Advanced
 * settings, like the equivalent cost. A saved connection also shows the effective weights of each model and
 * where each one comes from.
 */
function QuotaWeightFields({ weights, onWeight, readOnly, serverErrors, connectionId }: {
  weights: QuotaWeights;
  onWeight: (key: keyof QuotaWeights, raw: string) => void;
  readOnly: boolean;
  serverErrors: Record<string, string>;
  connectionId: string | undefined;
}) {
  const { t, i18n } = useTranslation();
  const [effective, setEffective] = React.useState<EffectiveQuotaWeights[] | null>(null);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    if (!connectionId) return;
    let live = true;
    getConnectionQuota(connectionId).then(r => { if (live) setEffective(r.weights); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [connectionId]);
  const weighted = WEIGHT_FIELDS.some(k => weights[k] !== undefined);
  const invalid = WEIGHT_FIELDS.some(k => serverErrors[`quota.weights.${k}`]);
  return (
    <AdvancedSettings testId="advanced-settings-quota-weights" forceOpen={weighted || invalid}>
      <span className="form-label">{t('connections.form.quota.weights.title')}</span>
      <p className="form-hint" style={{ marginTop: 0, marginBottom: 12 }}>{t('connections.form.quota.weights.hint')}</p>
      <div className="form-row">
        {WEIGHT_FIELDS.map(key => (
          <FormField key={key} label={t(`connections.form.quota.weights.${key}`)} error={serverErrors[`quota.weights.${key}`]}>
            <input className="form-input" type="number" min={0} step="any" disabled={readOnly}
              placeholder={t('connections.form.quota.weights.placeholder')}
              value={weights[key] ?? ''} onChange={e => onWeight(key, e.target.value)} />
          </FormField>
        ))}
      </div>
      {failed && <div role="alert" style={ERR}>{t('connections.form.quota.live.error')}</div>}
      {effective && effective.length > 0 && (
        <div style={{ marginTop: 16 }} data-testid="quota-weights-effective">
          <div className="form-label" style={{ marginBottom: 4 }}>{t('connections.form.quota.weights.effective')}</div>
          <div className="table-wrap"><table>
            <thead>
              <tr>
                <th>{t('connections.form.quota.weights.model')}</th>
                {WEIGHT_FIELDS.map(key => <th key={key} style={{ textAlign: 'right' }}>{t(`connections.form.quota.weights.${key}`)}</th>)}
              </tr>
            </thead>
            <tbody>
              {effective.map(row => (
                <tr key={row.modelId}>
                  <td><span className="mono">{row.modelId}</span></td>
                  {WEIGHT_FIELDS.map(key => {
                    const w = row[key];
                    return (
                      <td key={key} style={{ textAlign: 'right' }}>
                        {w.value === null ? t('connections.form.quota.weights.unknown') : w.value.toLocaleString(i18n.language, { maximumFractionDigits: 6 })}
                        <span style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-muted)' }}>{t(`connections.form.quota.weights.origin.${w.origin}`)}</span>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table></div>
        </div>
      )}
    </AdvancedSettings>
  );
}

const fmt = (n: number) => String(+n.toFixed(4));

/** What Routerly would use right now for each window of a saved connection: value, reset, source and whether it is stale. */
export function QuotaReadings({ connectionId }: { connectionId: string }) {
  const { t } = useTranslation();
  const [windows, setWindows] = React.useState<QuotaWindowStatus[] | null>(null);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    let live = true;
    getConnectionQuota(connectionId).then(r => { if (live) setWindows(r.windows); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [connectionId]);

  return (
    <div style={{ marginTop: 16 }}>
      <div className="form-label" style={{ marginBottom: 4 }}>{t('connections.form.quota.live.title')}</div>
      <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: '0 0 8px' }}>{t('connections.form.quota.live.desc')}</p>
      {failed && <div role="alert" style={ERR}>{t('connections.form.quota.live.error')}</div>}
      {!failed && windows === null && <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>{t('connections.form.quota.live.loading')}</div>}
      {windows?.length === 0 && <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>{t('connections.form.quota.live.empty')}</div>}
      {!!windows?.length && (
        <div className="table-wrap"><table>
          <thead>
            <tr>
              {(['window', 'usage', 'remaining', 'resets', 'source'] as const).map(c => <th key={c}>{t(`connections.form.quota.live.${c}`)}</th>)}
            </tr>
          </thead>
          <tbody>
            {windows.map(w => (
              <tr key={w.window}>
                <td>{quotaWindowLabel(t, w.window)}</td>
                <td>{fmt(w.used)} / {fmt(w.limit)} {t(`connections.form.quota.live.unit_${w.unit}`)}</td>
                <td>{fmt(w.remaining)}</td>
                <td>{w.resetsAt ? w.resetsAt.slice(0, 16).replace('T', ' ') + ' UTC' : '-'}</td>
                <td>
                  {t(`connections.form.quota.live.origin_${w.origin}`)}
                  {w.stale && <span className="badge badge-warning" style={{ marginInlineStart: 6 }}>{t('connections.form.quota.live.stale')}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </div>
  );
}
