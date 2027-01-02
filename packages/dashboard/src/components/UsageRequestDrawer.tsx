import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldOff } from 'lucide-react';
import type { TimelineGroup } from '@routerly/shared';
import { getTimelineGroup, type ApiError } from '../api';
import { useAuth } from '../AuthContext';
import { CostValue } from './CostValue';
import { Drawer } from './Drawer';
import { StatCard, TokensCard } from './savings';
import { EventRow } from './CallsList';
import { Facts } from './Facts';
import { TraceLog } from './TraceLog';

type View = { kind: 'loading' } | { kind: 'missing' } | { kind: 'error'; message: string } | { kind: 'group'; group: TimelineGroup };

const sectionTitle: React.CSSProperties = { fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', margin: '0 0 12px' };

/**
 * The recap of one request in the Usage page's side panel (ROUT-992): what all its calls add up to, then the calls
 * themselves; Details on a call switches the panel to that call. Every figure comes from the service (`summary` of
 * GET /api/timeline/:id).
 */
export function UsageRequestDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const canRead = can('report:read');
  const [view, setView] = useState<View>({ kind: 'loading' });

  const load = useCallback(() => {
    if (!canRead) return;
    setView({ kind: 'loading' });
    getTimelineGroup(id)
      .then(group => setView({ kind: 'group', group }))
      .catch((e: unknown) => setView((e as ApiError).status === 404
        ? { kind: 'missing' }
        : { kind: 'error', message: e instanceof Error ? e.message : String(e) }));
  }, [id, canRead]);
  useEffect(load, [load]);

  const group = view.kind === 'group' ? view.group : undefined;
  return (
    <Drawer wide label={t('timeline.request.title')} onClose={onClose}
      title={<>{t('timeline.request.title')}{group && <span className="drawer-subtitle">{new Date(group.startedAt).toLocaleString()}</span>}</>}>
      {!canRead ? (
        <div className="empty-state" data-testid="request-no-permission"><ShieldOff size={40} /><p>{t('usage.record.noPermission')}</p></div>
      ) : view.kind === 'loading' ? (
        <div className="loading-center"><div className="spinner" /></div>
      ) : view.kind !== 'group' ? (
        <div className="empty-state" data-testid={view.kind === 'error' ? 'request-error' : 'request-missing'}>
          <p>{view.kind === 'error' ? view.message : t('timeline.request.notFound')}</p>
          {view.kind === 'error' && <button className="btn btn-sm btn-secondary" style={{ marginTop: 8 }} onClick={load}>{t('timeline.list.retry')}</button>}
        </div>
      ) : (
        <RequestRecap group={view.group} />
      )}
    </Drawer>
  );
}

function RequestRecap({ group: g }: { group: TimelineGroup }) {
  const { t } = useTranslation();
  const s = g.summary;
  // Without a usage record no token and no cost was measured: their cards are left out rather than showing 0.
  const measured = g.events.some(ev => ev.recordId);
  return (
    <div data-testid="request-recap">
      {s && (
        <div className="stats-grid" style={{ marginBottom: 16 }} data-testid="request-summary">
          <StatCard testId="request-calls" label={t('usage.page.table.calls')} value={s.calls.toLocaleString()}
            sub={t('timeline.request.callsSub', { succeeded: s.succeeded, failed: s.failed, blocked: s.blocked })} />
          {measured && <TokensCard inputTokens={s.tokens.inputTokens} outputTokens={s.tokens.outputTokens} cachedTokens={s.tokens.cachedInputTokens} unknownCalls={s.tokens.unknownTokenCalls} />}
          {measured && <StatCard testId="request-cost" label={t('timeline.list.cost')} value={<CostValue usd={g.cost} subscriptionCalls={g.subscriptionCalls} subscriptionOnly={g.subscriptionOnly} excludedCalls={g.unknownCostCalls} />}
            sub={s.unpricedCalls > 0 ? t('timeline.request.unpriced', { count: s.unpricedCalls }) : t('timeline.request.costSub')} />}
          <StatCard testId="request-duration" label={t('timeline.request.duration')} value={`${g.durationMs.toLocaleString()} ms`}
            sub={t('timeline.request.durationSub')} />
        </div>
      )}
      {s && s.models.length > 0 && (
        <div style={{ marginBottom: 24 }} data-testid="request-models"><Facts items={[[t('timeline.request.models'), s.models.join(', ')]]} /></div>
      )}
      <h3 style={sectionTitle}>{t('usage.page.table.calls')}</h3>
      <div data-testid="request-calls-list">
        {g.events.map(ev => (
          <div key={ev.id}>
            <EventRow ev={ev} byUser={!!g.userId} />
            {/* A call with no usage record has no detail page: its trace is read here. */}
            {!ev.recordId && ev.trace && <div style={{ margin: '4px 0 12px' }} data-testid="event-trace"><TraceLog entries={ev.trace} /></div>}
          </div>
        ))}
      </div>
    </div>
  );
}
