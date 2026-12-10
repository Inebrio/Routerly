import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react';
import type { ConnectionPause, ProviderReadStatus, QuotaWindowStatus } from '@routerly/shared';
import { getConnectionQuota, refreshConnectionQuota, resetResilience } from '../api';
import { ConfirmDialog } from './ConfirmDialog';
import { quotaWindowLabel } from './QuotaSourcesEditor';
import { hasQuota } from './ConnectionQuotaSummary';
import { QuotaWindowBars } from './QuotaWindowBars';
import { usePolling } from '../hooks/usePolling';
import { isolated } from '../utils/isolated';
import { localTime } from '../utils/localTime';

/** Longest delay setTimeout accepts (about 24.8 days); a later end is only checked at render. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const MUTED = { fontSize: '0.8rem', color: 'var(--text-muted)' } as const;

/** The pause only while it runs: an end already past is no pause. */
export const activePause = (p: ConnectionPause | null | undefined): ConnectionPause | null =>
  p && Date.parse(p.until) > Date.now() ? p : null;

type QuotaSectionProps = {
  connectionId: string;
  label: string;
  /** resilience:manage */
  canResume: boolean;
  /** connections:manage: «Refresh now» and the link that turns the provider read on. */
  canRefresh?: boolean;
  onResumed?: () => void;
  /** On a model's page: nothing at all until a read shows a quota or a running pause. */
  onlyQuota?: boolean;
  style?: CSSProperties;
};

/**
 * Quota of one connection on its page (ROUT-1278, ROUT-1371): the provider-limit pause with «Resume now», the state
 * of the provider read, then what Routerly reads right now for each window, updated by itself. Unknown stays unknown.
 */
export function ConnectionQuotaSection(props: QuotaSectionProps) {
  // Another connection starts from nothing: an answer still in flight for the previous one is never shown.
  return <QuotaSection key={props.connectionId} {...props} />;
}

function QuotaSection({ connectionId, label, canResume, canRefresh = false, onResumed, onlyQuota = false, style }: QuotaSectionProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const [windows, setWindows] = useState<QuotaWindowStatus[] | null>(null);
  const [read, setRead] = useState<ProviderReadStatus | null>(null);
  const [pause, setPause] = useState<ConnectionPause | null>(null);
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resumeError, setResumeError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [tooSoon, setTooSoon] = useState(false);
  const [refreshError, setRefreshError] = useState('');

  const load = useCallback(() => getConnectionQuota(connectionId)
    .then(r => { setWindows(r.windows); setRead(r.providerRead ?? null); setPause(r.pause ?? null); setFailed(false); })
    .catch(() => setFailed(true)), [connectionId]);

  usePolling(load);

  const running = activePause(pause);
  // One timer at the end of the pause: the notice goes away without reloading the page.
  useEffect(() => {
    if (!running) return;
    const ms = Date.parse(running.until) - Date.now();
    if (ms > MAX_TIMER_MS) return;
    const id = setTimeout(() => void load(), ms + 500);
    return () => clearTimeout(id);
  }, [running?.until, load]);

  async function refresh() {
    setRefreshing(true);
    setTooSoon(false);
    setRefreshError('');
    try {
      const r = await refreshConnectionQuota(connectionId);
      setWindows(r.windows);
      setRead(r.providerRead);
      setTooSoon(!r.read);
    } catch (e) {
      setRefreshError(e instanceof Error && e.message ? e.message : t('connections.quota.read.refreshFailed'));
    } finally {
      setRefreshing(false);
    }
  }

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

  // A provider with no reader has nothing to turn on: say that, not «off».
  const readState = read && (read.state === 'disabled' && !read.supported ? 'unsupported' : read.state);
  const canRead = readState !== null && readState !== 'disabled' && readState !== 'unsupported';

  if (onlyQuota && !running && !(windows && hasQuota({ windows, providerRead: read ?? undefined }))) return null;

  return (
    <section style={{ marginBottom: 24, ...style }} aria-labelledby="connection-quota-title">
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

      {read && readState && (
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
          <span data-testid="quota-read-state" role="status" style={{ ...MUTED, flex: 1, minWidth: 220 }}>
            {isolated(t, `connections.quota.read.${readState}`, { time: read.lastReadAt ? localTime(read.lastReadAt, lang) : '' })}
            {canRead && read.errorCategory && <> {t('connections.quota.read.failed', { reason: t(`connections.quota.read.error.${read.errorCategory}`) })}</>}
            {readState === 'disabled' && canRefresh && (
              <> <Link to={`/dashboard/connections/${encodeURIComponent(connectionId)}/edit`} className="inline-link">{t('connections.quota.read.turnOn')}</Link></>
            )}
          </span>
          {canRead && canRefresh && (
            <button type="button" className="btn btn-secondary btn-sm" disabled={refreshing} onClick={() => void refresh()}>
              {refreshing ? <span className="spinner" aria-hidden="true" /> : <RefreshCw size={14} />} {t('connections.quota.read.refresh')}
            </button>
          )}
        </div>
      )}
      {tooSoon && <div role="status" style={{ ...MUTED, marginBottom: 12 }}>{t('connections.quota.read.tooSoon')}</div>}
      {refreshError && <div className="form-error" role="alert">{refreshError}</div>}

      {failed && <div className="form-error" role="alert">{t(windows === null ? 'connections.form.quota.live.error' : 'connections.quota.read.updateFailed')}</div>}
      {!failed && windows === null && <div style={MUTED}>{t('connections.form.quota.live.loading')}</div>}
      {windows?.length === 0 && <div style={MUTED}>{t('connections.quota.empty')}</div>}
      {windows && <QuotaWindowBars windows={windows} />}
      {confirm && (
        <ConfirmDialog message={t('connections.quota.pause.confirm', { label })} confirmLabel={t('connections.quota.pause.resume')} danger={false}
          onConfirm={() => void resume()} onCancel={() => setConfirm(false)} />
      )}
    </section>
  );
}
