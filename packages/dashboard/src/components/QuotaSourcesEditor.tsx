import React from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { ConnectionQuota, DeclaredQuotaWindow, EffectiveQuotaWeights, QuotaWeights } from '@routerly/shared';
import { getConnectionQuota } from '../api';
import { AdvancedSettings } from './AdvancedSettings';
import { Toggle } from './Toggle';
import { FormField } from './FormField';
import { RowGrid } from './RowGrid';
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
  return (v?.declared ?? []).some(d => !d.window || d.used < 0 || (d.unit === 'units' && !(d.limit && d.limit > 0)))
    || quotaProviderInvalid(v) || quotaAlertsInvalid(v);
}
const wholeWithin = (n: number | undefined, min: number, max: number) => n === undefined || (Number.isInteger(n) && n >= min && n <= max);
/** Ranges of the provider read, the same as the service's (ROUT-1362). */
const intervalValid = (n: number | undefined) => wholeWithin(n, 30, 3600);
const maxAgeValid = (n: number | undefined) => wholeWithin(n, 1, 31 * 86_400);
export function quotaProviderInvalid(v: ConnectionQuota | undefined): boolean {
  return !intervalValid(v?.provider?.intervalSec) || !maxAgeValid(v?.provider?.maxAgeSec);
}
/** True when an alert threshold is wrong (ROUT-1296); the row says why. */
export function quotaAlertsInvalid(v: ConnectionQuota | undefined): boolean {
  const rows = v?.alertAt ?? [];
  return alertErrors(rows).some(Boolean) || rows.filter(n => !Number.isNaN(n)).length > MAX_ALERTS;
}

const MAX_ALERTS = 10;
/**
 * Alert thresholds as edited (ROUT-1296): one entry per row, NaN = empty row (ignored on save), -1 = unreadable
 * input. Returns the error key of each row: outside 1-100 or not whole, or a repeat of an earlier row.
 */
function alertErrors(rows: number[]): (null | 'range' | 'duplicate')[] {
  return rows.map((n, i) => Number.isNaN(n) ? null
    : !Number.isInteger(n) || n < 1 || n > 100 ? 'range'
    : rows.indexOf(n) < i ? 'duplicate' : null);
}
/** The thresholds the server receives: set, whole, sorted, once each. */
const alertsForSave = (rows: number[] | undefined) => [...new Set((rows ?? []).filter(n => !Number.isNaN(n)))].sort((a, b) => a - b);

/** What to send: nothing set becomes null (clears on update, omitted on create). */
export function quotaForSave(v: ConnectionQuota | undefined): ConnectionQuota | null {
  if (!v) return null;
  const out: ConnectionQuota = {
    ...(v.header === false ? { header: false } : {}),
    ...(v.headerMaxAgeSec ? { headerMaxAgeSec: v.headerMaxAgeSec } : {}),
    ...(v.declared?.length ? { declared: v.declared } : {}),
    ...(v.freeWindow ? { freeWindow: v.freeWindow } : {}),
    // Off with nothing else set is the absence; `historyHours` (CLI, API, MCP) is kept (ROUT-1362).
    ...(v.provider && Object.entries(v.provider).some(([k, x]) => x !== undefined && !(k === 'enabled' && !x)) ? { provider: v.provider } : {}),
    // Not edited here: set from the CLI, API or MCP (ROUT-1258); kept so saving the form never drops them.
    // A weight left empty is not sent: it follows the model price again (ROUT-1258).
    ...(alertsForSave(v.alertAt).length ? { alertAt: alertsForSave(v.alertAt) } : {}),
    ...(v.weights && Object.values(v.weights).some(n => n !== undefined) ? { weights: Object.fromEntries(Object.entries(v.weights).filter(([, n]) => n !== undefined)) } : {}),
  };
  return Object.keys(out).length ? out : null;
}

const toLocal = (iso?: string) => (iso ? new Date(iso).toISOString().slice(0, 16) : '');

/**
 * Real-quota sources of a connection: the provider's own endpoint (ROUT-1362), provider headers, operator-declared
 * readings (ROUT-570) and token weights (ROUT-1258). Only the switches are in view; every parameter is under one
 * Advanced settings section.
 */
export function QuotaSourcesEditor({ value, onChange, readOnly = false, connectionId, serverErrors = {}, providerSupported, dependsOnAddress = false }: {
  value: ConnectionQuota | undefined;
  onChange: (v: ConnectionQuota) => void;
  readOnly?: boolean;
  /** A saved connection: its effective weights per model are shown. */
  connectionId?: string;
  /** Server messages by field path (`quota.weights.input`), shown under their field. */
  serverErrors?: Record<string, string>;
  /** A reader exists for this connection; undefined = not known, the switch stays usable. */
  providerSupported?: boolean;
  /** The typed address is not the provider's own: whether it can be read is known after saving. */
  dependsOnAddress?: boolean;
}) {
  const { t } = useTranslation();
  const q = value ?? {};
  const provider = q.provider ?? {};
  const declared = q.declared ?? [];
  const setProviderNumber = (key: 'intervalSec' | 'maxAgeSec', raw: string) => {
    const { [key]: _old, ...rest } = provider;
    onChange({ ...q, provider: raw === '' ? rest : { ...rest, [key]: Number(raw) } });
  };
  const providerError = (key: 'intervalSec' | 'maxAgeSec', valid: boolean, range: string) =>
    !valid ? t(`connections.form.quota.provider.${range}`) : serverErrors[`quota.provider.${key}`];
  const intervalError = providerError('intervalSec', intervalValid(provider.intervalSec), 'intervalRange');
  const maxAgeError = providerError('maxAgeSec', maxAgeValid(provider.maxAgeSec), 'maxAgeRange');
  // Whatever is set or rejected is never hidden.
  const configured = provider.intervalSec !== undefined || provider.maxAgeSec !== undefined || !!q.headerMaxAgeSec || !!q.freeWindow
    || declared.length > 0 || !!q.alertAt?.length || Object.values(q.weights ?? {}).some(n => n !== undefined)
    || Object.keys(serverErrors).some(k => k === 'quota' || k.startsWith('quota.'));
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
        <Toggle checked={provider.enabled === true} disabled={readOnly || (providerSupported === false && provider.enabled !== true)}
          label={t('connections.form.quota.provider.toggle')}
          hint={providerSupported === false ? t('connections.quota.read.unsupported')
            : dependsOnAddress ? t('connections.form.quota.provider.dependsOnAddress') : t('connections.form.quota.provider.hint')}
          onChange={on => onChange({ ...q, provider: { ...provider, enabled: on } })} />
      </div>
      <div className="form-group">
        <Toggle checked={q.header !== false} disabled={readOnly} label={t('connections.form.quota.header')} hint={t('connections.form.quota.headerHint')}
          onChange={on => onChange({ ...q, header: on })} />
      </div>
      <AdvancedSettings testId="advanced-settings-quota" forceOpen={configured}>
      <div className="form-row">
        <FormField label={t('connections.form.quota.provider.interval')} error={intervalError}>
          <input className="form-input" type="number" min={30} max={3600} step={1} disabled={readOnly}
            placeholder={t('connections.form.quota.provider.intervalPlaceholder')}
            value={provider.intervalSec ?? ''} onChange={e => setProviderNumber('intervalSec', e.target.value)} />
        </FormField>
        <FormField label={t('connections.form.quota.provider.maxAge')} error={maxAgeError}>
          <input className="form-input" type="number" min={1} step={1} disabled={readOnly}
            placeholder={t('connections.form.quota.provider.maxAgePlaceholder')}
            value={provider.maxAgeSec ?? ''} onChange={e => setProviderNumber('maxAgeSec', e.target.value)} />
        </FormField>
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
              {/* A declared balance is money: a `balance` limit reads it only as `units`, in USD (ROUT-1366). */}
              <SearchableSelect ariaLabel={t('connections.form.quota.window')} value={d.window} disabled={readOnly}
                onChange={v => patch(i, { window: v, ...(v === 'balance' ? { unit: 'units' as const } : {}) })}
                options={[...new Set([...WINDOWS, 'balance', d.window])].map(w => ({ value: w, label: quotaWindowLabel(t, w) }))} />
            </div>
            <div>
              <span style={SUB}>{t('connections.form.quota.unit')}</span>
              <SearchableSelect ariaLabel={t('connections.form.quota.unit')} value={d.unit} disabled={readOnly}
                onChange={v => { const { limit: _l, ...rest } = d; patch(i, { ...rest, unit: v as 'percent' | 'units' }); }}
                options={d.window === 'balance'
                  ? [{ value: 'units', label: t('connections.form.quota.live.unit_usd') }]
                  : (['percent', 'units'] as const).map(u => ({ value: u, label: t(`connections.form.quota.unit_${u}`) }))} />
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
      {/* Alerts read the limit headers: with them off nothing would ever fire (ROUT-1091). */}
      <QuotaAlertFields alerts={q.alertAt ?? []} readOnly={readOnly || q.header === false} serverErrors={serverErrors}
        onChange={a => { const { alertAt: _a, ...rest } = q; onChange(a.length ? { ...rest, alertAt: a } : rest); }} />
      <QuotaWeightFields weights={weights} onWeight={setWeight} readOnly={readOnly} serverErrors={serverErrors} connectionId={connectionId} />
      </AdvancedSettings>
    </div>
  );
}

/**
 * Alert thresholds of the connection (ROUT-1296): percentages of a subscription window at which the notification
 * channels subscribed to quota events are told. A part of the quota's Advanced settings.
 */
function QuotaAlertFields({ alerts, onChange, readOnly, serverErrors }: {
  alerts: number[];
  onChange: (a: number[]) => void;
  readOnly: boolean;
  serverErrors: Record<string, string>;
}) {
  const { t } = useTranslation();
  const local = alertErrors(alerts);
  // The server indexes the array it received (sorted, once each): its message goes to the row holding that value.
  const saved = alertsForSave(alerts);
  const serverFor = (n: number) => {
    const i = saved.indexOf(n);
    return i >= 0 ? serverErrors[`quota.alertAt.${i}`] : undefined;
  };
  const listError = serverErrors['quota.alertAt'];
  return (
    <div data-testid="quota-alerts" style={{ marginTop: 24 }}>
      <span className="form-label">{t('connections.form.quota.alerts.title')}</span>
      <p className="form-hint" style={{ marginTop: 0, marginBottom: 12 }}>{t('connections.form.quota.alerts.hint')}</p>
      <RowGrid
        columns={[{ label: t('connections.form.quota.alerts.percent'), width: 'minmax(160px, 280px)' }]}
        emptyTitle={t('connections.form.quota.alerts.empty')}
        {...(readOnly ? {} : { removeLabel: t('connections.form.quota.alerts.remove') })}
        rows={alerts.map((n, i) => {
          const error = local[i] ? t(`connections.form.quota.alerts.${local[i]}`) : serverFor(n) && alerts.indexOf(n) === i ? serverFor(n) : undefined;
          return {
            key: i,
            ...(readOnly ? {} : { onRemove: () => onChange(alerts.filter((_, j) => j !== i)) }),
            cells: [
              <div key="p">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <input className="form-input" type="number" min={1} max={100} step={1} disabled={readOnly}
                    aria-label={t('connections.form.quota.alerts.percent')} aria-invalid={error ? true : undefined}
                    value={Number.isNaN(n) || n === -1 ? '' : n}
                    onChange={e => onChange(alerts.map((x, j) => (j === i ? (e.target.validity?.badInput ? -1 : e.target.value === '' ? NaN : Number(e.target.value)) : x)))} />
                  <span className="form-hint" style={{ margin: 0 }}>%</span>
                </div>
                {error && <p className="form-error" role="alert" style={{ marginTop: 8, marginBottom: 0 }}>{error}</p>}
              </div>,
            ],
          };
        })}
      />
      {listError && <p className="form-error" role="alert" style={{ marginTop: 8, marginBottom: 0 }}>{listError}</p>}
      {!readOnly && alerts.length < MAX_ALERTS && (
        <button type="button" className="btn btn-secondary" style={{ marginTop: 12 }} onClick={() => onChange([...alerts, NaN])}>
          {t('connections.form.quota.alerts.add')}
        </button>
      )}
    </div>
  );
}

const WEIGHT_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

/**
 * Quota weight per token kind (ROUT-1258): four optional numbers, empty = from the model price. A part of the
 * quota's Advanced settings. A saved connection also shows the effective weights of each model and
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
  return (
    <div data-testid="quota-weights" style={{ marginTop: 24 }}>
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
    </div>
  );
}
