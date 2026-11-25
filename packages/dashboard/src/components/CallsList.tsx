import { useEffect, useState, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ChevronRight, ExternalLink } from 'lucide-react';
import { type TimelineGroup, type TimelineEvent, type InFlightRequest, type TraceEntry } from '@routerly/shared';
import { getTimeline, getTrace, getUsageRecord, streamTraces, type TimelineResponse, type Router, type UsageRecord } from '../api';
import { formatCallCost } from '../utils/traceUtils';
import { RECENT_PRESETS, type DateRange } from './DateRangePicker';
import { TraceLog } from './TraceLog';
import { UsageRecordDetail } from './UsageRecordDetail';

const PAGE_SIZE = 25;
/** Live updates arrive as a burst: one refresh per window, however many trace steps landed in it. */
const LIVE_COALESCE_MS = 800;
/** Safety net when the live channel is unavailable. */
const LIVE_POLL_MS = 5000;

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

/** The full record of one call, in the page (the declared exception to "no inline panels", ROUT-846). */
function RecordDetail({ recordId, routers }: { recordId: string; routers: Router[] }) {
  const [record, setRecord] = useState<UsageRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    getUsageRecord(recordId).then(setRecord).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [recordId]);
  if (error) return <p style={{ color: 'var(--danger)', margin: '8px 0' }} data-testid="record-detail-error">{error}</p>;
  if (!record) return <div className="loading-center"><div className="spinner" /></div>;
  return <div data-testid="record-detail" style={{ marginTop: 8 }}><UsageRecordDetail record={record} routers={routers} /></div>;
}

function EventRow({ ev, routers, defaultOpen = false }: { ev: TimelineEvent; routers: Router[]; defaultOpen?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(defaultOpen);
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
        <button type="button" className="btn btn-sm btn-secondary" aria-expanded={open} onClick={() => setOpen(o => !o)} data-testid="event-detail-toggle">
          {open ? t('timeline.live.hideDetail') : t('timeline.live.detail')}
        </button>
      )}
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
      {open && ev.recordId && <div style={{ flexBasis: '100%' }}><RecordDetail recordId={ev.recordId} routers={routers} /></div>}
    </div>
  );
}

/**
 * `open` is owned by the list, keyed by traceId: a request opened while in progress stays open when it
 * finishes (`followed`), and its last call's detail opens by itself, so the detail follows the same call.
 */
function GroupCard({ g, routerName, routers, open, followed, onToggle }: { g: TimelineGroup; routerName: string | undefined; routers: Router[]; open: boolean; followed: boolean; onToggle: () => void }) {
  const { t } = useTranslation();
  const lastWithRecord = [...g.events].reverse().find(ev => ev.recordId)?.id;
  // An MCP / proxy event is its own group: name it in the header, not only once expanded (ROUT-588).
  const activity = g.events.length === 1 && (g.events[0]!.kind === 'mcp' || g.events[0]!.kind === 'proxy') ? g.events[0]! : undefined;
  return (
    <div className="card" data-testid="timeline-group" style={{ padding: '12px 16px', marginBottom: 10 }}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-label={open ? t('timeline.list.collapse') : t('timeline.list.expand')}
        style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 12px', width: '100%', background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', font: 'inherit', textAlign: 'left' }}
      >
        <ChevronRight size={15} style={{ flexShrink: 0, transition: 'transform 0.15s ease', transform: open ? 'rotate(90deg)' : 'none', color: 'var(--text-muted)' }} />
        <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: '0.85rem' }}>{new Date(g.startedAt).toLocaleString()}</span>
        <span style={{ fontSize: '0.85rem', fontWeight: 600 }}>{routerName ?? (g.routerId ? g.routerId : <span style={mutedStyle}>{t('timeline.list.noRouter')}</span>)}</span>
        <span className={`badge ${outcomeBadge(g.outcome)}`}>{t(`timeline.outcomes.${g.outcome}`, { defaultValue: g.outcome })}</span>
        {activity && <span className={`badge ${KIND_BADGE[activity.kind] ?? 'badge-neutral'}`} data-testid="group-kind">{t(`timeline.kinds.${activity.kind}`)}</span>}
        {activity?.name && <span className="mono" style={{ fontSize: '0.8rem', wordBreak: 'break-all' }}>{activity.name}</span>}
        {activity?.gatewayId && <span className="badge badge-neutral" data-testid="group-gateway" title={t('timeline.list.gateway')}>{activity.gatewayId}</span>}
        {activity?.kind === 'mcp' && activity.gatewayId && (
          <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }} data-testid="group-caller">
            {activity.anonymous ? t('timeline.list.anonymous') : activity.secretName ?? (g.userId ? t('timeline.list.byUser') : '')}
          </span>
        )}
        {activity?.security && <span className="badge badge-neutral" data-testid="group-security" title={t('timeline.list.securityHint', { profile: activity.security.profileId })}>{t('timeline.list.security', { request: t(`timeline.securityState.${activity.security.request}`, { defaultValue: activity.security.request }), response: t(`timeline.securityState.${activity.security.response}`, { defaultValue: activity.security.response }) })}</span>}
        {g.attempts > 0 && <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{t('timeline.list.attempts', { count: g.attempts })}</span>}
        {g.fallback && <span className="badge badge-warning">{t('timeline.list.fallback')}</span>}
        {g.clientAborted && <span className="badge badge-warning" title={t('timeline.list.clientAbortedHint')} data-testid="group-aborted">{t('timeline.list.clientAborted')}</span>}
        {!g.correlated && <span className="badge badge-neutral" title={t('timeline.list.uncorrelatedHint')}>{t('timeline.list.uncorrelated')}</span>}
        <span style={{ ...mutedStyle, fontSize: '0.8rem', fontVariantNumeric: 'tabular-nums', marginLeft: 'auto' }}>{g.durationMs} ms</span>
        <span className="mono" style={{ fontSize: '0.85rem', minWidth: 64, textAlign: 'right' }} title={g.cost == null ? t('timeline.list.unknownCost') : undefined} data-testid="group-cost">{formatCallCost(g.cost)}</span>
      </button>
      {open && (
        <div style={{ marginTop: 10 }}>
          {g.events.map(ev => <EventRow key={ev.id} ev={ev} routers={routers} defaultOpen={followed && ev.id === lastWithRecord} />)}
        </div>
      )}
    </div>
  );
}

/** What the request is doing now, from the last trace step. Unknown steps read as a generic "working". */
export function stageOf(f: InFlightRequest): { key: string; n?: number } {
  if (f.stage === 'model:request') return { key: 'attempt', n: f.attempts };
  if (f.stage === 'model:success') return { key: 'completing' };
  if (f.stage === 'model:error' || f.stage === 'router:fallback' || f.stage === 'model:skipped') return { key: 'retrying' };
  if (f.stage === 'model:thinking' || f.stage === 'content:received') return { key: 'streaming', n: f.attempts };
  if (f.stage === 'guardrail:evaluated') return { key: 'guardrail' };
  if (f.stage.startsWith('router:') || f.stage.startsWith('policy:')) return { key: 'routing' };
  return { key: 'working' };
}

/** A call being composed: the steps so far, refreshed with every trace step that arrives. */
function InFlightCard({ f, routerName, tick, open, onToggle }: { f: InFlightRequest; routerName: string | undefined; tick: number; open: boolean; onToggle: () => void }) {
  const { t } = useTranslation();
  const [trace, setTrace] = useState<TraceEntry[] | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  useEffect(() => {
    if (!open) return;
    getTrace(f.traceId).then(r => setTrace(r.trace)).catch(() => setTrace(null));
  }, [open, f.traceId, tick]);
  const stage = stageOf(f);
  const elapsed = Math.max(f.elapsedMs, now - new Date(f.timestamp).getTime());
  return (
    <div className="card" data-testid="timeline-inflight" style={{ padding: '12px 16px', marginBottom: 10, borderLeft: '3px solid var(--warning)' }}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-label={open ? t('timeline.list.collapse') : t('timeline.list.expand')}
        style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 12px', width: '100%', background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', font: 'inherit', textAlign: 'left' }}
      >
        <ChevronRight size={15} style={{ flexShrink: 0, transition: 'transform 0.15s ease', transform: open ? 'rotate(90deg)' : 'none', color: 'var(--text-muted)' }} />
        <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: '0.85rem' }}>{new Date(f.timestamp).toLocaleString()}</span>
        <span style={{ fontSize: '0.85rem', fontWeight: 600 }}>{routerName ?? (f.routerId ? f.routerId : <span style={mutedStyle}>{t('timeline.list.noRouter')}</span>)}</span>
        <span className="badge badge-warning" data-testid="inflight-badge">{t('timeline.live.inProgress')}</span>
        <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }} data-testid="inflight-stage">{t(`timeline.live.stage.${stage.key}`, { n: stage.n })}</span>
        {f.modelId && <span className="mono" style={{ fontSize: '0.8rem', wordBreak: 'break-all' }}>{f.modelId}</span>}
        {f.routing && f.routing.models.length > 1 && <span className="field-hint">{t('usage.page.recentCalls.pendingFallbacks', { models: f.routing.models.filter(m => m !== f.modelId).join(', ') })}</span>}
        {f.attempts > 0 && <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{t('timeline.list.attempts', { count: f.attempts })}</span>}
        <span style={{ ...mutedStyle, fontSize: '0.8rem', fontVariantNumeric: 'tabular-nums', marginLeft: 'auto' }}>{elapsed} ms</span>
        <span className="mono" style={{ fontSize: '0.85rem', minWidth: 64, textAlign: 'right', ...mutedStyle }}>—</span>
      </button>
      {open && (
        <div style={{ marginTop: 10 }} data-testid="inflight-detail">
          {trace && trace.length > 0 ? <TraceLog entries={trace} /> : <p style={{ ...mutedStyle, margin: 0, fontStyle: 'italic' }}>{t('timeline.live.noSteps')}</p>}
        </div>
      )}
    </div>
  );
}

/** Filters are owned by the Usage page: the Calls and Timeline tabs read the same window. */
export interface CallsListProps {
  dateRange: DateRange;
  routerIds: string[];
  modelIds: string[];
  tokenIds: string[];
  sessionId: string;
  endUserId: string;
  requestType: string;
  tag: string;
  kind: string;
  outcome: string;
  routerNames: Record<string, string>;
  routers: Router[];
  /** Bumped by the page header's refresh button. */
  /** Follow the traffic as it happens (the page's Live switch). */
  live: boolean;
  refreshKey: number;
}

export function CallsList({ dateRange, routerIds, modelIds, tokenIds, sessionId, endUserId, requestType, tag, kind, outcome, routerNames, routers, live, refreshKey }: CallsListProps) {
  const { t } = useTranslation();
  const [data, setData] = useState<TimelineResponse | null>(null);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** Bumped on every live refresh: open in-progress details re-read their trace. */
  const [tick, setTick] = useState(0);
  /** Open requests by traceId (in progress and finished share it). `true` = opened while in progress. */
  const [openIds, setOpenIds] = useState<Map<string, boolean>>(() => new Map());
  const toggle = (id: string, inFlight: boolean): void => setOpenIds(prev => {
    const next = new Map(prev);
    if (next.has(id)) next.delete(id); else next.set(id, inFlight);
    return next;
  });

  const load = useCallback((): Promise<void> => {
    let from = dateRange.from || undefined;
    let to = dateRange.to || undefined;
    const recent = RECENT_PRESETS.find(p => p.label === dateRange.label);
    if (recent) { const fresh = recent.range(); from = fresh.from; to = fresh.to; }
    return getTimeline({
      ...(from ? { from } : {}), ...(to ? { to } : {}),
      routerIds, modelIds, tokenIds, sessionId: sessionId.trim(), endUserId: endUserId.trim(), requestType, tag: tag.trim(), kind, outcome,
      page, pageSize: PAGE_SIZE,
    })
      .then(d => { setData(d); setError(null); })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, [dateRange, routerIds, modelIds, tokenIds, sessionId, endUserId, requestType, tag, kind, outcome, page]);

  useEffect(() => {
    setLoading(true);
    load().finally(() => setLoading(false));
  }, [load, refreshKey]);

  useEffect(() => { setPage(1); }, [dateRange, routerIds, modelIds, tokenIds, sessionId, endUserId, requestType, tag, kind, outcome]);

  // Live (page 1 only: older pages do not move). Every trace step asks for a refresh; a burst of steps
  // is served by one, so a busy router costs one request per window, not one per step. The poll covers a
  // missing or dropped live channel. Refreshing never shows the spinner and never remounts a card.
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (page !== 1 || !live) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let stopStream: (() => void) | undefined;
    const refresh = (): void => { timer = undefined; void loadRef.current().then(() => { if (!stopped) setTick(n => n + 1); }); };
    const schedule = (): void => { if (!timer && !stopped) timer = setTimeout(refresh, LIVE_COALESCE_MS); };
    void streamTraces({}, schedule).then(stop => { if (stopped) stop(); else stopStream = stop; });
    const poll = setInterval(schedule, LIVE_POLL_MS);
    return () => { stopped = true; clearInterval(poll); if (timer) clearTimeout(timer); stopStream?.(); };
  }, [page, live]);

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
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
        <span className="badge badge-neutral" data-testid="calls-live">{page === 1 && live ? t('timeline.live.live') : t('timeline.live.paused')}</span>
        <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>{t('timeline.live.hint')}</span>
      </div>

      {data.inFlight.map(f => <InFlightCard key={f.traceId} f={f} routerName={f.routerId ? routerNames[f.routerId] : undefined} tick={tick} open={openIds.has(f.traceId)} onToggle={() => toggle(f.traceId, true)} />)}
      {data.groups.length === 0 ? (
        data.inFlight.length === 0 && <div className="empty-state"><p>{t('timeline.list.empty')}</p></div>
      ) : (
        <>
          {data.groups.map(g => <GroupCard key={g.id} g={g} routerName={g.routerId ? routerNames[g.routerId] : undefined} routers={routers} open={openIds.has(g.id)} followed={openIds.get(g.id) === true} onToggle={() => toggle(g.id, false)} />)}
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
