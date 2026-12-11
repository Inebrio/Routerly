import { useTranslation } from 'react-i18next';
import { Plus, X } from 'lucide-react';
import type { PriceWindow, PricingTier } from '../api';

/** One tier of a window, as typed in the form. */
export interface WindowTierRow { above: string; input: string; output: string; cache: string }
/** One time-of-day price window, as typed in the form (ROUT-1328). */
export interface WindowRow {
  label: string; days: string[]; from: string; to: string;
  input: string; output: string; cache: string; cacheWrite: string;
  tiers: WindowTierRow[];
}

export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const str = (v: number | undefined) => (v != null ? String(v) : '');

export const tierToRow = (t: PricingTier): WindowTierRow => ({ above: String(t.above), input: String(t.inputPerMillion), output: String(t.outputPerMillion), cache: str(t.cachePerMillion) });

export function windowsToRows(ws: PriceWindow[] | undefined): WindowRow[] {
  return (ws ?? []).map(w => ({
    label: w.label ?? '', days: w.days ?? [], from: w.from, to: w.to,
    input: String(w.inputPerMillion), output: String(w.outputPerMillion), cache: str(w.cachePerMillion), cacheWrite: str(w.cacheWritePerMillion),
    tiers: (w.pricingTiers ?? []).map(tierToRow),
  }));
}

/** The body of `cost.pricingSchedule`; the timezone is one per model, copied into every window. */
export function rowsToWindows(rows: WindowRow[], timezone: string): PriceWindow[] {
  return rows.map(r => ({
    ...(r.label.trim() ? { label: r.label.trim() } : {}),
    ...(r.days.length && r.days.length < 7 ? { days: DAYS.filter(d => r.days.includes(d)) } : {}),
    from: r.from.trim(), to: r.to.trim(), timezone: timezone.trim(),
    inputPerMillion: parseFloat(r.input), outputPerMillion: parseFloat(r.output),
    ...(r.cache !== '' ? { cachePerMillion: parseFloat(r.cache) } : {}),
    ...(r.cacheWrite !== '' ? { cacheWritePerMillion: parseFloat(r.cacheWrite) } : {}),
    ...(r.tiers.length ? { pricingTiers: r.tiers.filter(t => t.above && t.input && t.output).map(t => ({
      metric: 'context_tokens', above: parseFloat(t.above), inputPerMillion: parseFloat(t.input), outputPerMillion: parseFloat(t.output),
      ...(t.cache !== '' ? { cachePerMillion: parseFloat(t.cache) } : {}),
    })) } : {}),
  }));
}

/** "from" is 00:00-23:59; "to" may also be 24:00. */
export const validTime = (v: string, end: boolean) => TIME.test(v.trim()) || (end && v.trim() === '24:00');

/** First malformed time or number of the rows, null when the rows can be sent. */
export function windowRowsInvalid(rows: WindowRow[], timezone: string): boolean {
  const num = (v: string) => v.trim() !== '' && Number.isFinite(Number(v));
  return !!rows.length && (!timezone.trim() || rows.some(r => !validTime(r.from, false) || !validTime(r.to, true) || !num(r.input) || !num(r.output)
    || (r.cache !== '' && !num(r.cache)) || (r.cacheWrite !== '' && !num(r.cacheWrite))
    || r.tiers.some(t => !num(t.above) || !num(t.input) || !num(t.output) || (t.cache !== '' && !num(t.cache)))));
}

export function timezoneOptions(saved: string): string[] {
  let all: string[] = [];
  try { all = (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf('timeZone'); } catch { /* shortcut: older browser, free text only */ }
  return [...new Set(['UTC', ...(saved ? [saved] : []), ...all])];
}

interface Props {
  rows: WindowRow[];
  timezone: string;
  /** Tiers of the base price, offered by "copy the tiers of the base price". */
  baseTiers: WindowTierRow[];
  basePrice: { input: string; output: string; cache: string; cacheWrite: string };
  onChange: (rows: WindowRow[], timezone: string) => void;
  /** Server errors by path, rendered under their field. */
  fieldError: (path: string) => React.ReactNode;
  invalid: (path: string) => Record<string, unknown>;
}

const labelStyle = { fontSize: '0.75rem' } as const;
const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, marginBottom: 12 } as const;

export function PriceWindowEditor({ rows, timezone, baseTiers, basePrice, onChange, fieldError, invalid }: Props) {
  const { t, i18n } = useTranslation();
  const dayName = (d: string) => new Intl.DateTimeFormat(i18n.language, { weekday: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 1 + DAYS.indexOf(d as typeof DAYS[number]))));
  const set = (i: number, patch: Partial<WindowRow>) => onChange(rows.map((r, k) => k === i ? { ...r, ...patch } : r), timezone);
  const setTier = (i: number, j: number, patch: Partial<WindowTierRow>) => set(i, { tiers: rows[i]!.tiers.map((x, k) => k === j ? { ...x, ...patch } : x) });
  const add = () => onChange([...rows, { label: '', days: [], from: '', to: '', input: basePrice.input, output: basePrice.output, cache: basePrice.cache, cacheWrite: basePrice.cacheWrite, tiers: [] }], timezone || 'UTC');
  const tz = timezoneOptions(timezone);
  return (
    <div data-testid="price-windows">
      {rows.length > 0 && (
        <div className="form-group" style={{ maxWidth: 320 }}>
          <label className="form-label" style={labelStyle} htmlFor="pw-timezone">{t('models.form.windows.timezone')}</label>
          <input id="pw-timezone" className="form-input" list="pw-timezones" value={timezone} onChange={e => onChange(rows, e.target.value)} {...invalid('cost.pricingSchedule[0].timezone')} />
          <datalist id="pw-timezones">{tz.map(z => <option key={z} value={z} />)}</datalist>
          {fieldError('cost.pricingSchedule[0].timezone')}
        </div>
      )}
      {rows.map((r, i) => {
        const p = (f: string) => `cost.pricingSchedule[${i}].${f}`;
        const err = (f: string, bad: boolean) => <>{fieldError(p(f))}{bad && !fieldError(p(f)) ? <div className="form-error" style={{ marginTop: 4 }}>{t('models.form.windows.invalidTime')}</div> : null}</>;
        return (
          <div key={i} data-testid={`price-window-${i}`} style={{ background: 'var(--surface-2, rgba(255,255,255,0.04))', border: '1px solid var(--border)', borderRadius: 8, padding: 16, marginBottom: 12, position: 'relative' }}>
            <button type="button" onClick={() => onChange(rows.filter((_, k) => k !== i), timezone)} title={t('models.form.windows.remove')} aria-label={t('models.form.windows.remove')}
              style={{ position: 'absolute', top: 12, right: 12, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 4, display: 'flex', borderRadius: 6 }}>
              <X size={16} />
            </button>
            <div style={{ ...grid, paddingRight: 24 }}>
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label" style={labelStyle}>{t('models.form.windows.label')} <span style={{ color: 'var(--text-muted)' }}>{t('models.form.pricing.optional')}</span></label>
                <input className="form-input" value={r.label} onChange={e => set(i, { label: e.target.value })} {...invalid(p('label'))} />
                {fieldError(p('label'))}
              </div>
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label" style={labelStyle}>{t('models.form.windows.from')}</label>
                <input className="form-input" inputMode="numeric" placeholder="00:00" value={r.from} onChange={e => set(i, { from: e.target.value })} aria-label={t('models.form.windows.from')} {...invalid(p('from'))} />
                {err('from', r.from !== '' && !validTime(r.from, false))}
              </div>
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label" style={labelStyle}>{t('models.form.windows.to')}</label>
                <input className="form-input" inputMode="numeric" placeholder="00:00" value={r.to} onChange={e => set(i, { to: e.target.value })} aria-label={t('models.form.windows.to')} {...invalid(p('to'))} />
                {err('to', r.to !== '' && !validTime(r.to, true))}
              </div>
            </div>
            <div style={{ marginBottom: 12 }}>
              <div className="form-label" style={labelStyle}>{t('models.form.windows.days')}</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }} role="group" aria-label={t('models.form.windows.days')}>
                {DAYS.map(d => {
                  const on = r.days.includes(d);
                  return <button key={d} type="button" aria-pressed={on} className={`btn ${on ? 'btn-primary' : 'btn-secondary'}`} style={{ padding: '4px 10px', fontSize: '0.8rem' }}
                    onClick={() => set(i, { days: on ? r.days.filter(x => x !== d) : [...r.days, d] })}>{dayName(d)}</button>;
                })}
              </div>
              <div className="form-hint" style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('models.form.windows.daysHint')}</div>
              {fieldError(p('days'))}
            </div>
            <div style={grid}>
              {([['input', 'inputPerMillion', 'inputPerMillion'], ['output', 'outputPerMillion', 'outputPerMillion'], ['cache', 'cachePerMillion', 'cachePerMillion'], ['cacheWrite', 'cacheWritePerMillion', 'cacheWritePerMillion']] as const).map(([k, f, key]) => (
                <div className="form-group" style={{ margin: 0 }} key={k}>
                  <label className="form-label" style={labelStyle}>{t(`models.form.pricing.${key}`)}{k.startsWith('cache') && <> <span style={{ color: 'var(--text-muted)' }}>{t('models.form.pricing.optional')}</span></>}</label>
                  <input className="form-input" type="number" step="any" min="0" value={r[k]} onChange={e => set(i, { [k]: e.target.value })} {...invalid(p(f))} />
                  {fieldError(p(f))}
                </div>
              ))}
            </div>
            <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
              <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: 8, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em' }}>{t('models.form.windows.tiersTitle')}</div>
              {fieldError(p('pricingTiers'))}
              {r.tiers.map((x, j) => (
                <div key={j} style={{ ...grid, alignItems: 'end', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr)) auto', marginBottom: 8 }}>
                  {([['above', 'models.form.tiers.above'], ['input', 'models.form.pricing.inputPerMillion'], ['output', 'models.form.pricing.outputPerMillion'], ['cache', 'models.form.pricing.cachePerMillion']] as const).map(([k, key]) => (
                    <div className="form-group" style={{ margin: 0 }} key={k}>
                      <label className="form-label" style={labelStyle}>{t(key)}</label>
                      <input className="form-input" type="number" step="any" value={x[k]} onChange={e => setTier(i, j, { [k]: e.target.value })} {...invalid(p(`pricingTiers[${j}]`))} />
                    </div>
                  ))}
                  <button type="button" onClick={() => set(i, { tiers: r.tiers.filter((_, k) => k !== j) })} title={t('models.form.tiers.removeTier')} aria-label={t('models.form.tiers.removeTier')}
                    style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 8 }}><X size={16} /></button>
                  {fieldError(p(`pricingTiers[${j}]`))}
                </div>
              ))}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="btn btn-secondary" style={{ fontSize: '0.8rem' }} onClick={() => set(i, { tiers: [...r.tiers, { above: '', input: '', output: '', cache: '' }] })}><Plus size={14} /> {t('models.form.tiers.addTier')}</button>
                {baseTiers.length > 0 && <button type="button" className="btn btn-secondary" style={{ fontSize: '0.8rem' }} onClick={() => set(i, { tiers: baseTiers.map(x => ({ ...x })) })}>{t('models.form.windows.copyTiers')}</button>}
              </div>
            </div>
          </div>
        );
      })}
      {rows.length === 0 && <p className="section-desc" data-testid="price-windows-empty">{t('models.form.windows.empty')}</p>}
      <button type="button" onClick={add}
        style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'none', border: '1.5px dashed var(--border)', borderRadius: 8, cursor: 'pointer', color: 'var(--text-muted)', fontSize: '0.85rem', padding: '10px 16px', width: '100%', justifyContent: 'center' }}>
        <Plus size={16} /> {t('models.form.windows.add')}
      </button>
    </div>
  );
}
