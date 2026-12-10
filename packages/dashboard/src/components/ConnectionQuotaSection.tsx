import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import type { TFunction } from 'i18next';
import type { ConnectionPause, QuotaWindowStatus } from '@routerly/shared';
import { getConnectionQuota, resetResilience } from '../api';
import { ConfirmDialog } from './ConfirmDialog';
import { quotaWindowLabel } from './QuotaSourcesEditor';
import { localTime } from '../utils/localTime';

/** Longest delay setTimeout accepts (about 24.8 days); a later end is only checked at render. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const MUTED = { fontSize: '0.8rem', color: 'var(--text-muted)' } as const;

const MARK = '\u2063';
/**
 * A translated sentence with each value in its own <bdi>, so times, numbers and ids keep their order in RTL text.
 * Values named in `ltr` (model ids, raw keys) are forced left-to-right; the others take their own direction.
 */
function isolated(t: TFunction, key: string, values: Record<string, string>, ltr: string[] = []) {
  const marked = Object.fromEntries(Object.keys(values).map(k => [k, `${MARK}${k}${MARK}`]));
  return t(key, marked).split(new RegExp(`${MARK}(\\w+)${MARK}`)).map((part, i) =>
    i % 2 ? <bdi key={i} dir={ltr.includes(part) ? 'ltr' : undefined}>{values[part]}</bdi> : part);
}

/** The pause only while it runs: an end already past is no pause. */
export const activePause = (p: ConnectionPause | null | undefined): ConnectionPause | null =>
  p && Date.parse(p.until) > Date.now() ? p : null;

/**
 * Quota of one connection on its page (ROUT-1278): the provider-limit pause with «Resume now», then what Routerly
 * reads right now for each window. Unknown stays unknown: no window is «No readings», never a 0% bar.
 */
export function ConnectionQuotaSection({ connectionId, label, canResume, onResumed }: {
  connectionId: string;
  label: string;
  /** resilience:manage */
  canResume: boolean;
  onResumed?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const [windows, setWindows] = useState<QuotaWindowStatus[] | null>(null);
  const [pause, setPause] = useState<ConnectionPause | null>(null);
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resumeError, setResumeError] = useState('');

  const load = useCallback(() => getConnectionQuota(connectionId)
    .then(r => { setWindows(r.windows); setPause(r.pause ?? null); setFailed(false); })
    .catch(() => setFailed(true)), [connectionId]);

  useEffect(() => { void load(); }, [load]);

  const running = activePause(pause);
  // One timer at the end of the pause: the notice goes away without reloading the page.
  useEffect(() => {
    if (!running) return;
    const ms = Date.parse(running.until) - Date.now();
    if (ms > MAX_TIMER_MS) return;
    const id = setTimeout(() => void load(), ms + 500);
    return () => clearTimeout(id);
  }, [running?.until, load]);

  async function resume() {
    setConfirm(false);
    setBusy(true);
    setResumeError('');
    try {
      await resetResilience({ level: 'connection', id: connectionId, includeModels: true });
      onResumed?.();
    } catch (e) {
      setResumeError(e instanceof Error && e.message ? e.message : t('connections.quota.pause.resumeFailed'));
    } finally {
      await load();
      setBusy(false);
    }
  }

  const num = (n: number) => n.toLocaleString(lang, { maximumFractionDigits: 2 });

  return (
    <section style={{ marginBottom: 24 }} aria-labelledby="connection-quota-title">
      <h3 id="connection-quota-title" className="section-title">{t('connections.quota.title')}</h3>
      <p style={{ ...MUTED, margin: '0 0 12px' }}>{t('connections.quota.desc')}</p>

      {running && (
        <div className="notice-warning" role="status" data-testid="connection-pause" style={{ marginBottom: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          <AlertTriangle size={15} style={{ flexShrink: 0 }} />
          <span style={{ flex: 1, minWidth: 220 }}>
            {running.scope === 'models'
              ? isolated(t, 'connections.quota.pause.models', { time: localTime(running.until, lang), models: (running.modelIds ?? []).join(', ') }, ['models'])
              : isolated(t, 'connections.quota.pause.connection', { time: localTime(running.until, lang) })}
            {' '}
            {running.window && <>{isolated(t, 'connections.quota.pause.window', { window: quotaWindowLabel(t, running.window) })}{' · '}</>}
            {t('connections.quota.pause.source', { source: t(`resilience.trace.origins.${running.source}`) })}
          </span>
          {canResume && (
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setConfirm(true)}>
              {busy ? <span className="spinner" aria-hidden="true" /> : <RotateCcw size={14} />} {t('connections.quota.pause.resume')}
            </button>
          )}
        </div>
      )}
      {resumeError && <div className="form-error" role="alert">{resumeError}</div>}

      {failed && <div className="form-error" role="alert">{t('connections.form.quota.live.error')}</div>}
      {!failed && windows === null && <div style={MUTED}>{t('connections.form.quota.live.loading')}</div>}
      {!failed && windows?.length === 0 && <div style={MUTED}>{t('connections.quota.empty')}</div>}
      {!failed && !!windows?.length && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 12 }}>
          {windows.map(w => {
            // A prepaid balance read as 0 from the start has no ceiling: it is used up, not unknown.
            const pct = w.limit > 0 ? Math.min(100, Math.max(0, (w.used / w.limit) * 100)) : w.kind === 'balance' ? 100 : null;
            const unit = t(`connections.form.quota.live.unit_${w.unit}`);
            const usage = w.unit === 'percent'
              ? isolated(t, 'connections.quota.usedPercent', { percent: num(w.used) })
              : pct === null
                ? isolated(t, 'connections.quota.usedOnly', { used: num(w.used), unit })
                : isolated(t, 'connections.quota.usedOf', { used: num(w.used), limit: num(w.limit), unit, percent: num(Math.round(pct)) });
            // Same signal as the other limit lists (LimitUsageList): no invented thresholds, a badge once nothing is left.
            const reached = pct !== null && (w.remaining <= 0 || pct >= 100);
            const remaining = w.unit === 'percent' ? `${num(w.remaining)}%` : `${num(w.remaining)} ${unit}`;
            return (
              <div key={w.window} className="card" style={{ padding: 14 }}>
                <div style={{ fontWeight: 600, fontSize: '0.85rem' }}><bdi>{quotaWindowLabel(t, w.window)}</bdi></div>
                <div style={{ ...MUTED, marginTop: 2 }}>
                  {t(`connections.form.quota.live.origin_${w.origin}`)}
                  {w.stale && <span className="badge badge-warning" style={{ marginInlineStart: 6 }}>{t('connections.form.quota.live.stale')}</span>}
                </div>
                {pct !== null && (
                  <div role="progressbar" aria-label={quotaWindowLabel(t, w.window)} aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}
                    style={{ height: 6, borderRadius: 3, background: 'var(--border)', overflow: 'hidden', margin: '10px 0 8px' }}>
                    <div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent)' }} />
                  </div>
                )}
                <div style={{ fontSize: '0.82rem', marginTop: pct === null ? 8 : 0, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span>{usage}</span>
                  {reached && <span className="badge badge-error">{t('common.limitRows.reached')}</span>}
                </div>
                {pct !== null && <div style={{ ...MUTED, marginTop: 2 }}>{isolated(t, 'connections.quota.remaining', { value: remaining })}</div>}
                {w.resetsAt && <div style={{ ...MUTED, marginTop: 2 }}>{isolated(t, 'connections.quota.resets', { time: localTime(w.resetsAt, lang) })}</div>}
              </div>
            );
          })}
        </div>
      )}
      {confirm && (
        <ConfirmDialog message={t('connections.quota.pause.confirm', { label })} confirmLabel={t('connections.quota.pause.resume')} danger={false}
          onConfirm={() => void resume()} onCancel={() => setConfirm(false)} />
      )}
    </section>
  );
}
