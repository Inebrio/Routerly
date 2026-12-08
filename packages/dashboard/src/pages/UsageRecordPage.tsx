import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ShieldOff } from 'lucide-react';
import { getRouters, getTimelineGroup, getTrace, getUsageRecord, type ApiError, type Router, type TraceEntry, type UsageRecord } from '../api';
import { TraceLog } from '../components/TraceLog';
import { UsageRecordDetail } from '../components/UsageRecordDetail';
import { useLiveTraces } from '../hooks/useLiveTraces';
import { useAuth } from '../AuthContext';

/**
 * What an id on this page stands for (ROUT-855). The page is the one place that shows a call in full, and it is
 * also the page of a request still being served, which has only a trace id: the request's own page, with its
 * steps live, and when it ends the page moves to the call that answered.
 */
type View =
  | { kind: 'loading' }
  | { kind: 'record'; record: UsageRecord }
  | { kind: 'live'; trace: TraceEntry[] }
  | { kind: 'redirect'; recordId: string }
  | { kind: 'missing' }
  | { kind: 'error'; message: string };

/** A request that just ended may reach the usage store a moment later: wait this many poll cycles before "not found". */
const MAX_PENDING_CYCLES = 3;

const notFound = (e: unknown): boolean => (e as ApiError).status === 404;

/** Decide by the trace, not by the record: a retry leaves the failed attempt's record while the request is still going. */
async function resolve(id: string, pending: { n: number }): Promise<View> {
  let record: UsageRecord | undefined;
  try { record = await getUsageRecord(id); } catch (e) { if (!notFound(e)) throw e; }
  if (record && record.id === id) return { kind: 'record', record };

  // The id is a trace id from here on.
  let live: { trace: TraceEntry[]; open?: boolean } | undefined;
  try { live = await getTrace(id); } catch (e) { if (!notFound(e)) throw e; }
  if (live?.open) { pending.n = 0; return { kind: 'live', trace: live.trace }; }

  let group;
  try { group = await getTimelineGroup(id); } catch (e) { if (!notFound(e)) throw e; }
  const withRecord = [...(group?.events ?? [])].reverse().filter(ev => ev.recordId);
  const target = withRecord.find(ev => ev.final) ?? withRecord[0];
  if (target?.recordId) return { kind: 'redirect', recordId: target.recordId };
  if (record) return { kind: 'redirect', recordId: record.id };

  if (live && pending.n++ < MAX_PENDING_CYCLES) return { kind: 'live', trace: live.trace };
  return { kind: 'missing' };
}

export function UsageRecordPage() {
  const { t } = useTranslation();
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { can } = useAuth();
  // The call, its trace and the router names each need their own read permission: nothing is asked without it.
  const canRead = can('report:read');
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [routers, setRouters] = useState<Router[]>([]);
  const pending = useRef({ n: 0 });

  useEffect(() => { if (canRead && can('router:read')) getRouters().then(setRouters).catch(console.error); }, [canRead, can]);

  const load = useCallback(async (): Promise<void> => {
    if (!id || !canRead) return;
    try {
      const next = await resolve(id, pending.current);
      if (next.kind === 'redirect') navigate(`/dashboard/usage/${next.recordId}`, { replace: true });
      else setView(next);
    } catch (e) {
      setView({ kind: 'error', message: e instanceof Error ? e.message : t('usage.record.errors.loadFailed') });
    }
  }, [id, navigate, t, canRead]);

  useEffect(() => {
    pending.current = { n: 0 };
    setView({ kind: 'loading' });
    void load();
  }, [load]);

  useLiveTraces(canRead && view.kind === 'live', load, id);

  const header = (title: string, sub?: string) => (
    <div className="page-header" style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
      <button className="btn btn-secondary btn-sm" onClick={() => navigate(-1)} style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
        <ArrowLeft size={14} /> {t('usage.record.back')}
      </button>
      <div>
        <h1 style={{ margin: 0 }}>{title}</h1>
        {sub && <p style={{ margin: 0 }}>{sub}</p>}
      </div>
    </div>
  );

  if (!canRead) {
    return <>{header(t('usage.record.title'))}<div className="page-body"><div className="empty-state" data-testid="record-no-permission"><ShieldOff size={40} /><p>{t('usage.record.noPermission')}</p></div></div></>;
  }

  if (view.kind === 'loading' || view.kind === 'redirect') {
    return <>{header(t('usage.record.title'))}<div className="page-body"><div className="loading-center"><div className="spinner" /></div></div></>;
  }

  if (view.kind === 'error' || view.kind === 'missing') {
    return (
      <>
        {header(t('usage.record.notFoundTitle'))}
        <div className="page-body">
          <div className="empty-state" data-testid={view.kind === 'error' ? 'record-error' : 'record-missing'}>
            <p>{view.kind === 'error' ? view.message : t('usage.record.notFoundBody', { id })}</p>
            {view.kind === 'error' && <button className="btn btn-sm btn-secondary" style={{ marginTop: 8 }} onClick={() => { setView({ kind: 'loading' }); void load(); }}>{t('timeline.list.retry')}</button>}
          </div>
        </div>
      </>
    );
  }

  if (view.kind === 'live') {
    return (
      <>
        {header(t('usage.record.title'))}
        <div className="page-body">
          <div className="card" style={{ padding: 24 }} data-testid="live-request">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
              <span className="badge badge-warning" data-testid="inflight-badge">{t('timeline.live.inProgress')}</span>
              <h3 style={{ margin: 0, fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{t('usage.record.sections.traceLog')}</h3>
            </div>
            {view.trace.length > 0 ? <TraceLog entries={view.trace} /> : <p style={{ margin: 0, color: 'var(--text-muted)', fontStyle: 'italic' }}>{t('timeline.live.noSteps')}</p>}
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      {header(t('usage.record.title'), new Date(view.record.timestamp).toLocaleString())}
      <div className="page-body">
        <UsageRecordDetail record={view.record} routers={routers} />
      </div>
    </>
  );
}
