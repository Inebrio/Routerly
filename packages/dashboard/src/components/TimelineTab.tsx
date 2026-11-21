import { useEffect, useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ChevronRight, ExternalLink } from 'lucide-react';
import { type TimelineGroup, type TimelineEvent } from '@routerly/shared';
import { getTimeline, type TimelineResponse } from '../api';
import { formatCallCost } from '../utils/traceUtils';
import { RECENT_PRESETS, type DateRange } from './DateRangePicker';

const PAGE_SIZE = 25;

function outcomeBadge(outcome: string): string {
  if (outcome === 'success') return 'badge-success';
  if (outcome === 'error') return 'badge-error';
  return 'badge-warning';
}

const KIND_BADGE: Record<string, string> = {
  attempt: 'badge-completion', routing: 'badge-router', guardrail: 'badge-warning',
  judge: 'badge-neutral', compaction: 'badge-neutral', rewrite: 'badge-neutral', mcp: 'badge-policy', proxy: 'badge-neutral',
};

const mutedStyle: React.CSSProperties = { color: 'var(--text-muted)' };

function EventRow({ ev }: { ev: TimelineEvent }) {
  const { t } = useTranslation();
  const label = ev.kind === 'attempt'
    ? t('timeline.event.attemptN', { n: ev.attempt ?? 1 })
    : t(`timeline.kinds.${ev.kind}`);
  const what = ev.modelId ?? ev.name;
  return (
    <div data-testid="timeline-event" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 12px', padding: '8px 0', borderTop: '1px solid var(--border)', fontSize: '0.82rem' }}>
      <span style={{ ...mutedStyle, fontVariantNumeric: 'tabular-nums', minWidth: 78 }}>{new Date(ev.timestamp).toLocaleTimeString()}</span>
      <span className={`badge ${KIND_BADGE[ev.kind] ?? 'badge-neutral'}`}>{label}</span>
      {ev.final && <span className="badge badge-success">{t('timeline.event.final')}</span>}
      {ev.clientAborted && <span className="badge badge-warning" title={t('timeline.list.clientAbortedHint')} data-testid="event-aborted">{t('timeline.list.clientAborted')}</span>}
      {what && <span className="mono" style={{ wordBreak: 'break-all' }}>{what}</span>}
      {ev.status != null && <span className="mono" style={mutedStyle}>{ev.status}</span>}
      <span className={`badge ${outcomeBadge(ev.outcome)}`}>{t(`timeline.outcomes.${ev.outcome}`, { defaultValue: ev.outcome })}</span>
      <span style={{ ...mutedStyle, fontVariantNumeric: 'tabular-nums' }}>
        {ev.durationMs} ms{ev.ttftMs != null && ` · ${t('timeline.event.ttft', { ms: `${ev.ttftMs} ms` })}`}
      </span>
      {(ev.inputTokens != null || ev.outputTokens != null) && (
        <span style={{ ...mutedStyle, fontVariantNumeric: 'tabular-nums' }}>
          {t('timeline.event.tokens', { in: ev.inputTokens ?? '—', out: ev.outputTokens ?? '—' })}
        </span>
      )}
      <span className="mono" style={{ marginLeft: 'auto' }} data-testid="event-cost">{formatCallCost(ev.cost)}</span>
      {ev.recordId && (
        <Link to={`/dashboard/usage/${ev.recordId}`} title={t('timeline.event.openRecord')} aria-label={t('timeline.event.openRecord')} style={{ display: 'inline-flex', color: 'var(--accent)' }}>
          <ExternalLink size={14} />
        </Link>
      )}
      {(ev.blockedBy || ev.errorMessage) && (
        <div style={{ flexBasis: '100%', color: ev.outcome === 'success' ? 'var(--text-secondary)' : 'var(--danger)', wordBreak: 'break-word' }}>
          {ev.blockedBy && <span>{t('timeline.event.blockedBy', { rule: ev.blockedBy })}</span>}
          {ev.blockedBy && ev.errorMessage && ' · '}
          {ev.errorMessage}
        </div>
      )}
    </div>
  );
}

function GroupCard({ g, routerName }: { g: TimelineGroup; routerName: string | undefined }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  // An MCP / proxy event is its own group: name it in the header, not only once expanded.
  const activity = g.events.length === 1 && (g.events[0]!.kind === 'mcp' || g.events[0]!.kind === 'proxy') ? g.events[0]! : undefined;
  return (
    <div className="card" data-testid="timeline-group" style={{ padding: '12px 16px', marginBottom: 10 }}>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        aria-label={open ? t('timeline.list.collapse') : t('timeline.list.expand')}
        style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 12px', width: '100%', background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', font: 'inherit', textAlign: 'left' }}
      >
        <ChevronRight size={15} style={{ flexShrink: 0, transition: 'transform 0.15s ease', transform: open ? 'rotate(90deg)' : 'none', color: 'var(--text-muted)' }} />
        <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: '0.85rem' }}>{new Date(g.startedAt).toLocaleString()}</span>
        <span style={{ fontSize: '0.85rem', fontWeight: 600 }}>{routerName ?? (g.routerId ? g.routerId : <span style={mutedStyle}>{t('timeline.list.noRouter')}</span>)}</span>
        <span className={`badge ${outcomeBadge(g.outcome)}`}>{t(`timeline.outcomes.${g.outcome}`, { defaultValue: g.outcome })}</span>
        {activity && <span className={`badge ${KIND_BADGE[activity.kind] ?? 'badge-neutral'}`}>{t(`timeline.kinds.${activity.kind}`)}</span>}
        {activity?.name && <span className="mono" style={{ fontSize: '0.8rem', wordBreak: 'break-all' }}>{activity.name}</span>}
        {g.attempts > 0 && <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{t('timeline.list.attempts', { count: g.attempts })}</span>}
        {g.fallback && <span className="badge badge-warning">{t('timeline.list.fallback')}</span>}
        {g.clientAborted && <span className="badge badge-warning" title={t('timeline.list.clientAbortedHint')} data-testid="group-aborted">{t('timeline.list.clientAborted')}</span>}
        {!g.correlated && <span className="badge badge-neutral" title={t('timeline.list.uncorrelatedHint')}>{t('timeline.list.uncorrelated')}</span>}
        <span style={{ ...mutedStyle, fontSize: '0.8rem', fontVariantNumeric: 'tabular-nums', marginLeft: 'auto' }}>{g.durationMs} ms</span>
        <span className="mono" style={{ fontSize: '0.85rem', minWidth: 64, textAlign: 'right' }} title={g.cost == null ? t('timeline.list.unknownCost') : undefined} data-testid="group-cost">{formatCallCost(g.cost)}</span>
      </button>
      {open && (
        <div style={{ marginTop: 10 }}>
          {g.events.map(ev => <EventRow key={ev.id} ev={ev} />)}
        </div>
      )}
    </div>
  );
}

/** Filters are owned by the Usage page: the Calls and Timeline tabs read the same window. */
export interface TimelineTabProps {
  dateRange: DateRange;
  routerIds: string[];
  tokenIds: string[];
  sessionId: string;
  endUserId: string;
  kind: string;
  outcome: string;
  routerNames: Record<string, string>;
  /** Bumped by the page header's refresh button. */
  refreshKey: number;
}

export function TimelineTab({ dateRange, routerIds, tokenIds, sessionId, endUserId, kind, outcome, routerNames, refreshKey }: TimelineTabProps) {
  const { t } = useTranslation();
  const [data, setData] = useState<TimelineResponse | null>(null);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback((): Promise<void> => {
    let from = dateRange.from || undefined;
    let to = dateRange.to || undefined;
    const recent = RECENT_PRESETS.find(p => p.label === dateRange.label);
    if (recent) { const fresh = recent.range(); from = fresh.from; to = fresh.to; }
    return getTimeline({
      ...(from ? { from } : {}), ...(to ? { to } : {}),
      routerIds, tokenIds, sessionId: sessionId.trim(), endUserId: endUserId.trim(), kind, outcome,
      page, pageSize: PAGE_SIZE,
    })
      .then(d => { setData(d); setError(null); })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, [dateRange, routerIds, tokenIds, sessionId, endUserId, kind, outcome, page]);

  useEffect(() => {
    setLoading(true);
    load().finally(() => setLoading(false));
  }, [load, refreshKey]);

  useEffect(() => { setPage(1); }, [dateRange, routerIds, tokenIds, sessionId, endUserId, kind, outcome]);

  if (loading && !data) return <div className="loading-center"><div className="spinner" /></div>;
  if (error) {
    return (
      <div className="empty-state" style={{ color: 'var(--danger)' }}>
        <p>{t('timeline.list.loadFailedPrefix')} <strong>{error}</strong></p>
        <button className="btn btn-sm btn-secondary" style={{ marginTop: 8 }} onClick={() => { setLoading(true); load().finally(() => setLoading(false)); }}>{t('timeline.list.retry')}</button>
      </div>
    );
  }
  if (!data) return null;
  const activityEvents = (data.totals.eventsByKind.mcp ?? 0) + (data.totals.eventsByKind.proxy ?? 0);
  return (
    <>
      <div className="stats-grid" style={{ marginBottom: 20 }}>
        <div className="stat-card">
          <div className="stat-label">{t('timeline.summary.requests')}</div>
          <div className="stat-value">{data.totals.requests ?? data.totals.groups}</div>
          {activityEvents > 0 && <div className="stat-sub">{t('timeline.summary.activityNotCounted', { count: activityEvents })}</div>}
        </div>
        <div className="stat-card">
          <div className="stat-label">{t('timeline.summary.events')}</div>
          <div className="stat-value">{data.totals.events}</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">{t('timeline.summary.cost')}</div>
          <div className="stat-value">{formatCallCost(data.totals.cost)}</div>
          {data.totals.cost != null && (data.totals.unpricedCalls ?? 0) > 0 && (
            <div className="stat-sub">{t('common.savings.unpriced', { count: data.totals.unpricedCalls })}</div>
          )}
        </div>
      </div>

      {data.groups.length === 0 ? (
        <div className="empty-state"><p>{t('timeline.list.empty')}</p></div>
      ) : (
        <>
          {data.groups.map(g => <GroupCard key={g.id} g={g} routerName={g.routerId ? routerNames[g.routerId] : undefined} />)}
          {data.pagination.totalPages > 1 && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap', gap: 12, marginTop: 16, padding: '10px 0' }}>
              <button className="btn btn-sm btn-secondary" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>{t('timeline.pagination.previous')}</button>
              <span style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                {t('timeline.pagination.pageOf', { page: data.pagination.page, totalPages: data.pagination.totalPages })}
                <span style={{ color: 'var(--text-muted)', marginLeft: 8 }}>{t('timeline.pagination.total', { count: data.pagination.totalRecords })}</span>
              </span>
              <button className="btn btn-sm btn-secondary" disabled={page >= data.pagination.totalPages} onClick={() => setPage(p => p + 1)}>{t('timeline.pagination.next')}</button>
            </div>
          )}
        </>
      )}
    </>
  );
}
