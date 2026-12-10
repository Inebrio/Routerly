import { useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { quotaRemainingShare } from '@routerly/shared';
import { getConnectionsQuota } from '../api';
import { useAuth } from '../AuthContext';
import { usePolling } from '../hooks/usePolling';
import { localTime } from '../utils/localTime';
import { ConnectionQuotaSummary, hasQuota } from './ConnectionQuotaSummary';
import { activePause } from './ConnectionQuotaSection';
import { Pagination } from './Pagination';

const PAGE_SIZE = 12;
type Row = Awaited<ReturnType<typeof getConnectionsQuota>>[number];

/** The least quota left on any window that is not a per-minute rate limit; unknown goes last. */
const tightest = (c: Row) => Math.min(Infinity, ...(c.windows ?? []).filter(w => w.kind !== 'rolling').map(w => quotaRemainingShare(w) ?? Infinity));

/**
 * Quota of every connection that has some (ROUT-1398), on the overview and, with `routerId`, on a router's dashboard.
 * No block at all without the permissions or with nothing to show.
 */
export function QuotaOverview({ routerId, notice }: { routerId?: string; notice?: ReactNode }) {
  const { can } = useAuth();
  if (!can('connections:read') || (routerId && !can('router:read'))) return null;
  // Another router starts from nothing: an answer still in flight for the previous one is never shown.
  return <QuotaBlock key={routerId ?? ''} {...(routerId ? { routerId } : {})} notice={notice} />;
}

function QuotaBlock({ routerId, notice }: { routerId?: string; notice?: ReactNode }) {
  const { t, i18n } = useTranslation();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [page, setPage] = useState(1);

  usePolling(useCallback(() => getConnectionsQuota(routerId)
    .then(r => { setRows(r); setFailed(false); })
    .catch(() => setFailed(true)), [routerId]));

  const shown = (rows ?? []).filter(hasQuota)
    .map(c => ({ c, left: tightest(c) }))
    .sort((a, b) => (a.left === b.left ? a.c.label.localeCompare(b.c.label, i18n.language) : a.left - b.left))
    .map(r => r.c);
  const totalPages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  // Fewer pages than the one being read: go to the last, and stay there.
  if (rows && page > totalPages) setPage(totalPages);
  if (rows ? !shown.length : !failed) return null;

  return (
    <section style={{ marginBottom: 24 }} aria-labelledby="quota-overview-title">
      <h3 id="quota-overview-title" className="section-title">{t('connections.quota.title')}</h3>
      {notice}
      {failed && <div className="form-error" role="alert">{t(rows ? 'connections.quota.read.updateFailed' : 'connections.form.quota.live.error')}</div>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(280px, 100%), 1fr))', gap: 12 }}>
        {shown.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(c => {
          const href = `/dashboard/connections/${encodeURIComponent(c.id)}`;
          const pause = activePause(c.pause);
          return (
            <div key={c.id} className="card" data-testid={`quota-card-${c.id}`} style={{ padding: 14, minWidth: 0 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
                <Link to={href} className="tree-label" style={{ overflowWrap: 'anywhere' }}>{c.label}</Link>
                {!c.enabled && <span className="badge badge-neutral">{t('connections.list.status.disabled')}</span>}
                {pause && (
                  <span className="badge badge-warning">
                    {t(pause.scope === 'models' ? 'connections.list.status.modelsPaused' : 'connections.list.status.paused', { time: localTime(pause.until, i18n.language) })}
                  </span>
                )}
              </div>
              <ConnectionQuotaSummary windows={c.windows} providerRead={c.providerRead} href={href} />
            </div>
          );
        })}
      </div>
      <Pagination page={page} totalPages={totalPages} onPage={setPage} />
    </section>
  );
}
