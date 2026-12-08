import { useTranslation } from 'react-i18next';
import { ShieldOff } from 'lucide-react';
import type { MaskedExperiment, Router } from '../api';
import { useUsageCall, type UsageCallView } from '../hooks/useUsageCall';
import { Drawer } from './Drawer';
import { TraceLog } from './TraceLog';
import { UsageRecordDetail } from './UsageRecordDetail';

/** The content of a call, the same on its page and in the Usage side panel (ROUT-991): only the frame differs. */
export function UsageCallBody({ id, view, routers, experiments = [], onRetry }: { id: string; view: UsageCallView; routers: Router[]; experiments?: MaskedExperiment[]; onRetry: () => void }) {
  const { t } = useTranslation();

  if (view.kind === 'forbidden') return <div className="empty-state" data-testid="record-no-permission"><ShieldOff size={40} /><p>{t('usage.record.noPermission')}</p></div>;
  if (view.kind === 'loading') return <div className="loading-center"><div className="spinner" /></div>;

  if (view.kind === 'error' || view.kind === 'missing') {
    return (
      <div className="empty-state" data-testid={view.kind === 'error' ? 'record-error' : 'record-missing'}>
        <p>{view.kind === 'error' ? view.message : t('usage.record.notFoundBody', { id })}</p>
        {view.kind === 'error' && <button className="btn btn-sm btn-secondary" style={{ marginTop: 8 }} onClick={onRetry}>{t('timeline.list.retry')}</button>}
      </div>
    );
  }

  if (view.kind === 'live') {
    return (
      <div className="card" style={{ padding: 24 }} data-testid="live-request">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
          <span className="badge badge-warning" data-testid="inflight-badge">{t('timeline.live.inProgress')}</span>
          <h3 style={{ margin: 0, fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{t('usage.record.sections.traceLog')}</h3>
        </div>
        {view.trace.length > 0 ? <TraceLog entries={view.trace} /> : <p style={{ margin: 0, color: 'var(--text-muted)', fontStyle: 'italic' }}>{t('timeline.live.noSteps')}</p>}
      </div>
    );
  }

  return <UsageRecordDetail record={view.record} routers={routers} experiments={experiments} />;
}

/** Title and subtitle of a call: the time of the record once it is known. */
export function usageCallTitle(t: (k: string) => string, view: UsageCallView): { title: string; sub?: string } {
  if (view.kind === 'error' || view.kind === 'missing') return { title: t('usage.record.notFoundTitle') };
  if (view.kind === 'record') return { title: t('usage.record.title'), sub: new Date(view.record.timestamp).toLocaleString() };
  return { title: t('usage.record.title') };
}

/** A call in the Usage page's side panel (ROUT-991): the list behind keeps its scroll, filters and page. */
export function UsageCallDrawer({ id, onClose, onRedirect }: { id: string; onClose: () => void; onRedirect: (recordId: string) => void }) {
  const { t } = useTranslation();
  const { view, routers, experiments, retry } = useUsageCall(id, onRedirect);
  const { title, sub } = usageCallTitle(t, view);
  return (
    <Drawer wide label={t('usage.record.title')} onClose={onClose}
      title={<>{title}{sub && <span className="drawer-subtitle">{sub}</span>}</>}>
      <UsageCallBody id={id} view={view} routers={routers} experiments={experiments} onRetry={retry} />
    </Drawer>
  );
}
