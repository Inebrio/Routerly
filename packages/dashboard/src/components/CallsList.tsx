import { useEffect, useState, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { errorCodeLabel, localizeRuleText } from './TraceEntryRenderer';
import { Link, useSearchParams } from 'react-router-dom';
import { type TimelineGroup, type TimelineEvent, type InFlightRequest } from '@routerly/shared';
import { getTimeline, type TimelineResponse } from '../api';
import { useLiveTraces } from '../hooks/useLiveTraces';
import { CostValue } from './CostValue';
import { RECENT_PRESETS, type DateRange } from './DateRangePicker';
import { Pagination } from './Pagination';
import { AuxiliaryBadge } from './AuxiliaryBadge';
import { ForwardedUnreadBadge, forwardedUnreadReason } from './ForwardedUnread';
import { routingPurposeLabel } from './RoutingPoliciesEditor';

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

/** The detail of a call opens in the Usage page's side panel (`?call=<id>`, ROUT-991): the list stays where it is. */
function useCallLink(): (id: string) => { search: string } {
  const [searchParams] = useSearchParams();
  return id => { const p = new URLSearchParams(searchParams); p.set('call', id); return { search: `?${p}` }; };
}

export function EventRow({ ev, byUser }: { ev: TimelineEvent; byUser: boolean }) {
  const { t } = useTranslation();
  const callLink = useCallLink();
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
      {ev.cacheSwitch && <span className="badge badge-warning" title={t('timeline.list.cacheSwitchHint', { model: ev.cacheSwitch.fromModel })} data-testid="event-cache-switch">{t('timeline.list.cacheSwitch')}</span>}
      {ev.purpose && <span className="badge badge-neutral" data-testid="event-routing-purpose">{routingPurposeLabel(t, ev.purpose)}</span>}
      {ev.routingReserve && <span className="badge badge-neutral" data-testid="event-routing-reserve">{t('common.modelFallback.reserveLabel', { n: ev.routingReserve })}</span>}
      {what && <span className="mono" style={{ wordBreak: 'break-all' }}>{what}</span>}
      {ev.gatewayId && <span className="badge badge-neutral" data-testid="group-gateway" title={t('timeline.list.gateway')}>{ev.gatewayId}</span>}
      {ev.kind === 'mcp' && ev.gatewayId && (
        <span style={{ color: 'var(--text-secondary)' }} data-testid="group-caller">
          {ev.anonymous ? t('timeline.list.anonymous') : ev.secretName ?? (byUser ? t('timeline.list.byUser') : '')}
        </span>
      )}
      {ev.status != null && <span className="mono" style={mutedStyle}>{ev.status}</span>}
      <span className={`badge ${outcomeBadge(ev.outcome)}`}>{t(`timeline.outcomes.${ev.outcome}`, { defaultValue: ev.outcome })}</span>
      {ev.forwardedUnread && <ForwardedUnreadBadge />}
      <span style={{ ...mutedStyle, fontVariantNumeric: 'tabular-nums' }}>
        {ev.durationMs} ms{ev.ttftMs != null && ` · ${t('timeline.event.ttft', { ms: `${ev.ttftMs} ms` })}`}
        {ev.answerTtftMs != null && ev.answerTtftMs !== ev.ttftMs && ` · ${t('timeline.event.answerTtft', { ms: `${ev.answerTtftMs} ms` })}`}
      </span>
      {(ev.inputTokens != null || ev.outputTokens != null) && (
        <span style={{ ...mutedStyle, fontVariantNumeric: 'tabular-nums' }}>
          {ev.tokensUnknown ? `${t('usage.record.fields.totalTokens')}: ${t('usage.record.sections.tokensUnknown')}` : t('timeline.event.tokens', { in: ev.inputTokens ?? '—', out: ev.outputTokens ?? '—' })}
        </span>
      )}
      <span className="mono" style={{ marginLeft: 'auto' }} data-testid="event-cost">{ev.recordId ? <CostValue usd={ev.cost ?? null} billing={ev.billing} /> : <span className="text-muted">—</span>}</span>
      {ev.recordId && (
        <Link to={callLink(ev.recordId)} className="btn btn-sm btn-secondary" data-testid="event-detail">
          {t('timeline.live.detail')}
        </Link>
      )}
      {ev.forwardedUnread && (
        <div style={{ flexBasis: '100%', color: 'var(--text-secondary)' }} data-testid="event-forwarded-unread">{forwardedUnreadReason(t, ev.forwardedUnread)}</div>
      )}
      {(ev.blockedBy || ev.errorMessage || ev.errorStatus !== undefined) && (
        <div style={{ flexBasis: '100%', color: ev.outcome === 'success' ? 'var(--text-secondary)' : 'var(--danger)', wordBreak: 'break-word' }}>
          {ev.blockedBy && <span>{t('timeline.event.blockedBy', { rule: errorCodeLabel(t, localizeRuleText(t, ev.blockedBy)) })}</span>}
          {ev.blockedBy && ev.errorStatus !== undefined && ' · '}
          {ev.errorStatus !== undefined && <span className="mono" data-testid="event-http-status">HTTP {ev.errorStatus}{ev.errorMessage && ev.errorMessage !== ev.blockedBy ? ' · ' : ''}</span>}
          {/* A block can carry its own rule or code as the message: said once. */}
          {ev.blockedBy && ev.errorMessage && ev.errorMessage !== ev.blockedBy && ev.errorStatus === undefined && ' · '}
          {ev.errorMessage && ev.errorMessage !== ev.blockedBy && errorCodeLabel(t, ev.errorMessage)}
        </div>
      )}
    </div>
  );
}

/** The recap of a request opens in the same side panel as a call (`?request=<trace id>`, ROUT-992). */
function useRequestLink(): (id: string) => { search: string } {
  const [searchParams] = useSearchParams();
  return id => { const p = new URLSearchParams(searchParams); p.delete('call'); p.set('request', id); return { search: `?${p}` }; };
}

/**
 * A request is always open: its calls are the content, not something to dig for. Each call opens in the page's side
 * panel; a request with a trace also opens its recap there (an uncorrelated row is a single call, its own Details).
 */
/** Names of the experiments and their variants, for the badge; absent for a viewer without `experiments:read`. */
export type ExperimentNames = Record<string, { name: string; variants: Record<string, string> }>;

/** Marks a request an experiment routed (ROUT-1305): neutral, like the accessory badge; names only with `experiments:read`. */
export function ExperimentBadge({ id, variantId, names }: { id: string; variantId?: string | undefined; names: ExperimentNames | undefined }) {
  const { t } = useTranslation();
  const label = t('usage.page.filters.experiment');
  const known = names?.[id];
  // What no longer exists says so in words; its generated ids stay in the title, never as content (DESIGN.md 4).
  if (names && !known) {
    return <span className="badge badge-neutral" data-testid="experiment-badge" title={[id, variantId].filter(Boolean).join(' · ')}>{t('usage.detail.experiment.deleted')}</span>;
  }
  const parts = [label];
  const variantGone = !!known && !!variantId && known.variants[variantId] === undefined;
  if (known) {
    parts.push(known.name);
    if (variantId) parts.push(known.variants[variantId] ?? t('usage.detail.experiment.variantDeleted'));
  }
  return <span className="badge badge-neutral" data-testid="experiment-badge" title={variantGone ? variantId : undefined}>{parts.join(' · ')}</span>;
}

function GroupCard({ g, routerName, experimentNames }: { g: TimelineGroup; routerName: string | undefined; experimentNames: ExperimentNames | undefined }) {
  const { t } = useTranslation();
  const requestLink = useRequestLink();
  // A single call with no usage record has its trace only in the request panel: what it says about the checks must be reachable.
  const unrecordedChecks = g.events.some(ev => !ev.recordId && (ev.forwardedUnread || ev.blockedBy));
  return (
    <div className="card" data-testid="timeline-group" style={{ padding: '12px 16px', marginBottom: 10 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 12px' }}>
        <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: '0.85rem' }}>{new Date(g.startedAt).toLocaleString()}</span>
        <span style={{ fontSize: '0.85rem', fontWeight: 600 }}>{routerName ?? (g.routerId ? g.routerId : <span style={mutedStyle}>{t('timeline.list.noRouter')}</span>)}</span>
        <span className={`badge ${outcomeBadge(g.outcome)}`}>{t(`timeline.outcomes.${g.outcome}`, { defaultValue: g.outcome })}</span>
        {g.attempts > 0 && <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{t('timeline.list.attempts', { count: g.attempts })}</span>}
        {g.auxiliary && <AuxiliaryBadge kind={g.auxiliary} />}
        {g.experimentId && <ExperimentBadge id={g.experimentId} variantId={g.experimentVariantId} names={experimentNames} />}
        {/* One badge: a fallback that ended on a quota model says so in words (ROUT-1066). */}
        {(g.fallback || g.quotaFallback) && <span className="badge badge-warning">{t(g.quotaFallback ? 'timeline.list.quotaFallback' : 'timeline.list.fallback')}</span>}
        {g.clientAborted && <span className="badge badge-warning" title={t('timeline.list.clientAbortedHint')} data-testid="group-aborted">{t('timeline.list.clientAborted')}</span>}
        {!g.correlated && <span className="badge badge-neutral" title={t('timeline.list.uncorrelatedHint')}>{t('timeline.list.uncorrelated')}</span>}
        <span style={{ ...mutedStyle, fontSize: '0.8rem', fontVariantNumeric: 'tabular-nums', marginLeft: 'auto' }}>{g.durationMs} ms</span>
        <span className="mono" style={{ fontSize: '0.85rem', minWidth: 64, textAlign: 'right' }} data-testid="group-cost">{g.events.some(ev => ev.recordId) ? <CostValue usd={g.cost} subscriptionCalls={g.subscriptionCalls} subscriptionOnly={g.subscriptionOnly} excludedCalls={g.unknownCostCalls} /> : <span className="text-muted">—</span>}</span>
        {(g.correlated || unrecordedChecks) && (
          <Link to={requestLink(g.id)} className="btn btn-sm btn-secondary" data-testid="group-detail" aria-label={t('timeline.request.open')}>
            {t('timeline.live.detail')}
          </Link>
        )}
      </div>
      <div style={{ marginTop: 10 }}>
        {g.events.map(ev => <EventRow key={ev.id} ev={ev} byUser={!!g.userId} />)}
      </div>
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

/** A request being served: its steps live in the side panel, the same view as a finished call. */
function InFlightCard({ f, routerName }: { f: InFlightRequest; routerName: string | undefined }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  const callLink = useCallLink();
  const stage = stageOf(f);
  const elapsed = Math.max(f.elapsedMs, now - new Date(f.timestamp).getTime());
  return (
    <div className="card" data-testid="timeline-inflight" style={{ padding: '12px 16px', marginBottom: 10, borderLeft: '3px solid var(--warning)' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 12px' }}>
        <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: '0.85rem' }}>{new Date(f.timestamp).toLocaleString()}</span>
        <span style={{ fontSize: '0.85rem', fontWeight: 600 }}>{routerName ?? (f.routerId ? f.routerId : <span style={mutedStyle}>{t('timeline.list.noRouter')}</span>)}</span>
        <span className="badge badge-warning" data-testid="inflight-badge">{t('timeline.live.inProgress')}</span>
        {f.auxiliary && <AuxiliaryBadge kind={f.auxiliary} />}
        <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }} data-testid="inflight-stage">{t(`timeline.live.stage.${stage.key}`, { n: stage.n })}</span>
        {f.modelId && <span className="mono" style={{ fontSize: '0.8rem', wordBreak: 'break-all' }}>{f.modelId}</span>}
        {f.routing && f.routing.models.length > 1 && <span className="field-hint">{t('usage.page.recentCalls.pendingFallbacks', { models: f.routing.models.filter(m => m !== f.modelId).join(', ') })}</span>}
        {f.attempts > 0 && <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{t('timeline.list.attempts', { count: f.attempts })}</span>}
        <span style={{ ...mutedStyle, fontSize: '0.8rem', fontVariantNumeric: 'tabular-nums', marginLeft: 'auto' }}>{elapsed} ms</span>
        <span className="mono" style={{ fontSize: '0.85rem', minWidth: 64, textAlign: 'right', ...mutedStyle }}>—</span>
        <Link to={callLink(f.traceId)} className="btn btn-sm btn-secondary" data-testid="event-detail">{t('timeline.live.detail')}</Link>
      </div>
    </div>
  );
}

/** Filters are owned by the Usage page: the Calls and Timeline tabs read the same window. */
/** Stable default: a new [] on every render would reload the list in a loop. */
const NO_IDS: string[] = [];

export interface CallsListProps {
  dateRange: DateRange;
  routerIds: string[];
  modelIds: string[];
  tokenIds: string[];
  /** Experiments whose token the calls came in on (ROUT-1021). */
  experimentIds?: string[];
  sessionId: string;
  endUserId: string;
  requestType: string;
  auxiliary?: string;
  /** Only the calls that moved their conversation to another model (ROUT-1108). */
  cacheSwitch?: boolean;
  tag: string;
  kind: string;
  outcome: string;
  /** HTTP status filter: a status, `unknown` or `all` (ROUT-1098). */
  status?: string;
  routerNames: Record<string, string>;
  /** Experiment and variant names for the badge; undefined without `experiments:read`. */
  experimentNames?: ExperimentNames | undefined;
  /** Bumped by the page header's refresh button. */
  /** Follow the traffic as it happens (the page's Live switch). */
  live: boolean;
  refreshKey: number;
}

export function CallsList({ dateRange, routerIds, modelIds, tokenIds, experimentIds = NO_IDS, sessionId, endUserId, requestType, auxiliary = 'all', cacheSwitch = false, tag, kind, outcome, status = 'all', routerNames, experimentNames, live, refreshKey }: CallsListProps) {
  const { t } = useTranslation();
  const [data, setData] = useState<TimelineResponse | null>(null);
  // The page is in the URL, so a call's own page (opened from outside) and a reload come back to the same page.
  const [searchParams, setSearchParams] = useSearchParams();
  const page = Math.max(1, Number(searchParams.get('page')) || 1);
  const setPage = useCallback((n: number): void => {
    setSearchParams(prev => { if (n > 1) prev.set('page', String(n)); else prev.delete('page'); return prev; }, { replace: true });
  }, [setSearchParams]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback((): Promise<void> => {
    let from = dateRange.from || undefined;
    let to = dateRange.to || undefined;
    const recent = RECENT_PRESETS.find(p => p.label === dateRange.label);
    if (recent) { const fresh = recent.range(); from = fresh.from; to = fresh.to; }
    return getTimeline({
      ...(from ? { from } : {}), ...(to ? { to } : {}),
      routerIds, modelIds, tokenIds, experimentIds, sessionId: sessionId.trim(), endUserId: endUserId.trim(), requestType, auxiliary, tag: tag.trim(), kind, outcome, status,
      ...(cacheSwitch ? { cacheSwitch: 'true' } : {}),
      page, pageSize: PAGE_SIZE,
    })
      .then(d => { setData(d); setError(null); })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, [dateRange, routerIds, modelIds, tokenIds, experimentIds, sessionId, endUserId, requestType, auxiliary, cacheSwitch, tag, kind, outcome, status, page]);

  useEffect(() => {
    setLoading(true);
    load().finally(() => setLoading(false));
  }, [load, refreshKey]);

  // A changed filter starts from page 1; the first run keeps the page the URL came with.
  // Keyed on the filter values: setSearchParams changes identity with every page change, so it must not trigger the reset.
  const filterKey = JSON.stringify([dateRange, routerIds, modelIds, tokenIds, experimentIds, sessionId, endUserId, requestType, auxiliary, cacheSwitch, tag, kind, outcome, status]);
  const lastFilterKey = useRef(filterKey);
  useEffect(() => {
    if (lastFilterKey.current === filterKey) return;
    lastFilterKey.current = filterKey;
    setPage(1);
  }, [filterKey, setPage]);

  // Live (page 1 only: older pages do not move). Refreshing never shows the spinner and never remounts a card.
  useLiveTraces(page === 1 && live, load);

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

      {data.inFlight.map(f => <InFlightCard key={f.traceId} f={f} routerName={f.routerId ? routerNames[f.routerId] : undefined} />)}
      {data.groups.length === 0 ? (
        data.inFlight.length === 0 && <div className="empty-state"><p>{t('timeline.list.empty')}</p></div>
      ) : (
        <>
          {data.groups.map(g => <GroupCard key={g.id} g={g} routerName={g.routerId ? routerNames[g.routerId] : undefined} experimentNames={experimentNames} />)}
          <Pagination page={data.pagination.page} totalPages={data.pagination.totalPages} onPage={setPage} total={t('timeline.pagination.total', { count: data.pagination.totalRecords })} />
        </>
      )}
    </>
  );
}
