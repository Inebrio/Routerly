import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useParams } from 'react-router-dom';
import { Activity, Clock, Coins, LayoutDashboard, PiggyBank, ShieldOff } from 'lucide-react';
import { activeCompactor, optimizerLabel, PASSTHROUGH_MODEL_ID } from '@routerly/shared';
import { getUsage, type UsageStats } from '../../api';
import { useAuth } from '../../AuthContext';
import { DateRangePicker, PRESETS, RECENT_PRESETS, parseStoredRange, type DateRange } from '../../components/DateRangePicker';
import { EmptyPeriodState } from '../../components/EmptyPeriodState';
import { CostValue } from '../../components/CostValue';
import { EmptyState } from '../../components/EmptyState';
import { CacheQuotaSection } from '../../components/CacheQuotaSection';
import { QuotaOverview } from '../../components/QuotaOverview';
import { RoutingWarnings } from '../../components/RoutingWarnings';
import { useAllTimeActivity } from '../../hooks/useAllTimeActivity';
import { useFilterState } from '../../hooks/useFilterState';
import { useRouter } from './RouterLayout';

type RouterT = ReturnType<typeof useRouter>['router'];

const ms = (n: number | undefined) => (n == null ? '—' : `${Math.round(n).toLocaleString()} ms`);
const usd = (n: number | null | undefined) =>
  n == null ? '—' : `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(n !== 0 && Math.abs(n) < 0.0001 ? 8 : 4)}`;

const hasRealModel = (router: RouterT) => !!router?.models?.some(m => m.modelId !== PASSTHROUGH_MODEL_ID);

/** True only when the router is known to have no token: who cannot read them gets an empty list too. */
const lacksToken = (router: RouterT, can: ReturnType<typeof useAuth>['can']) =>
  (can('token:read') || can('token:write') || can('router:write'))
  && Array.isArray(router?.tokens) && router.tokens.length === 0;

/**
 * Router Dashboard (T62). The first thing a router shows: what the routing
 * saved against the router's own target models, how fast it answered, and how
 * reliable it was. Every figure comes from the same `GET /api/usage` the Logs
 * tab reads, so the two tabs can never disagree.
 */
export function RouterDashboardTab() {
  const { t } = useTranslation();
  const { id: routerId } = useParams<{ id: string }>();
  const { can } = useAuth();
  const canReport = can('report:read');
  const { router } = useRouter();
  const base = `/dashboard/routers/${routerId}`;

  const [stats, setStats]   = useState<UsageStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr]       = useState('');
  const [dateRange, setDateRange] = useFilterState<DateRange>({
    key: `router-${routerId}-dashboard-dateRange`,
    defaultValue: { from: '', to: '', label: 'This month' },
    deserialize: parseStoredRange,
  });

  const fetchStats = useCallback(() => {
    /* v8 ignore next */
    if (!routerId) return Promise.resolve();
    if (!canReport) return Promise.resolve();
    let from = dateRange.from || undefined;
    let to = dateRange.to || undefined;
    const recentPreset = RECENT_PRESETS.find(p => p.label === dateRange.label);
    if (recentPreset) {
      const fresh = recentPreset.range();
      from = fresh.from;
      to = fresh.to;
    }
    const period = from || to ? 'custom' : 'all';
    // pageSize 1: this tab reads aggregates only, the record list belongs to Logs.
    return getUsage(period, routerId, from, to, 1, 1, { savings: true, cacheQuota: true })
      .then(data => { setStats(data); setErr(''); })
      .catch(e => setErr(e.message));
  }, [routerId, dateRange, canReport, t]);

  useEffect(() => {
    setLoading(true);
    fetchStats().finally(() => setLoading(false));
  }, [fetchStats]);

  const summary = stats?.summary;
  const savings = stats?.savings;
  const kind = router?.kind ?? 'router';
  const isPassthrough = kind === 'passthrough';
  const emptyPeriod = !loading && summary?.totalCalls === 0;
  // "All time" is the window without bounds: nothing older to look for.
  const periodIsAll = !dateRange.from && !dateRange.to;
  const activity = useAllTimeActivity(emptyPeriod && !periodIsAll && canReport, routerId);
  const neverUsed = emptyPeriod && (periodIsAll || (activity.status === 'ready' && !activity.hasHistory));
  const showAllTime = () => setDateRange(PRESETS.find(p => p.label === 'All time')!.range());
  const reading = canReport && (loading || (emptyPeriod && !periodIsAll && activity.status !== 'ready' && activity.status !== 'failed'));
  // A passthrough with real models and no token of its own (RLY-634). On a never used router NeverUsed
  // says it; while usage is being read nothing is drawn, not to flash before it is known which case this is.
  const showTokenNotice = isPassthrough && !reading && !neverUsed && hasRealModel(router) && lacksToken(router, can);

  // The headline number is the worst case avoided: the most expensive target
  // the router could have used for the whole window.
  const worst = useMemo(() => {
    if (!savings?.baselines.length) return null;
    return savings.baselines.reduce((a, b) => (b.cost > a.cost ? b : a));
  }, [savings]);

  const models = useMemo(() => {
    if (!stats) return [];
    return Object.entries(stats.byModel).sort((a, b) => b[1].calls - a[1].calls);
  }, [stats]);
  const totalModelCalls = models.reduce((s, [, v]) => s + v.calls, 0);

  const tokensIn = models.reduce((s, [, v]) => s + v.inputTokens, 0);
  const tokensOut = models.reduce((s, [, v]) => s + v.outputTokens, 0);

  return (
    <div style={{ padding: '24px 0', maxWidth: 1100 }}>

      {showTokenNotice && (
        <div className="notice-warning" role="status" data-testid="token-notice" style={{ flexDirection: 'column', marginBottom: 16 }}>
          <span>{t('routers.dashboard.tokenNotice')}</span>
          {can('token:write') || can('router:write')
            ? <Link to={`${base}/token`} className="inline-link">{t('routers.dashboard.emptyState.createToken')}</Link>
            : <span>{t('common.emptyDashboard.needsPermission')}</span>}
        </div>
      )}

      {/* Quota is of now, not of the period below: above the picker, and there without reports too. */}
      {routerId && <QuotaOverview routerId={routerId}
        notice={<RoutingWarnings warnings={router?.routingWarnings?.filter(w => w.code === 'quota_throttle_no_effect')} profileAssigned={false} />} />}

      {canReport && !neverUsed && <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 20 }}>
        <span style={{
          fontSize: '0.68rem', fontWeight: 600, textTransform: 'uppercase',
          letterSpacing: '0.05em', color: 'var(--text-muted)',
        }}>
          {t('routers.dashboard.period')}
        </span>
        <DateRangePicker value={dateRange} onChange={setDateRange} />
      </div>}

      {err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}

      {!canReport ? (
        <EmptyState icon={<ShieldOff size={40} />} title={t('overview.noPermission')} />
      ) : reading ? (
        <div className="loading-center"><div className="spinner" /></div>
      ) : !summary ? null : neverUsed ? (
        <NeverUsed router={router} base={base} />
      ) : summary.totalCalls === 0 ? (
        <EmptyPeriodState activity={activity} onShowAll={showAllTime} />
      ) : (
        <>
          <div className="stats-grid" style={{ marginBottom: 24 }}>
            {!isPassthrough && <div className="stat-card">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#10B981' }}>
                <PiggyBank size={18} /><span className="stat-label">{t('routers.dashboard.stats.savings')}</span>
              </div>
              {/* No target to compare is not a loss: neutral, never the error colour. */}
              <div className="stat-value" style={{ color: !worst ? 'var(--text-muted)' : worst.costDelta >= 0 ? '#10B981' : 'var(--danger)' }}>
                {worst ? usd(worst.costDelta) : '—'}
              </div>
              <div className="stat-sub">
                {worst
                  ? <>{t('routers.dashboard.stats.vsPrefix')} <span className="mono">{worst.modelId}</span> {t('routers.dashboard.stats.forEverything')}</>
                  : t('routers.dashboard.stats.noTargetToCompare')}
              </div>
            </div>}
            <div className="stat-card">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#3D75F5' }}>
                <Coins size={18} /><span className="stat-label">{t('routers.dashboard.stats.cost')}</span>
              </div>
              {/* The passthrough lane forwards the answer unread: its cost is unknown, not zero. */}
              <div className="stat-value" style={isPassthrough ? { color: 'var(--text-muted)' } : undefined}>
                {isPassthrough ? t('routers.dashboard.stats.notMeasuredValue') : <CostValue usd={summary.totalCost} subscriptionCalls={summary.subscriptionCalls} subscriptionOnly={summary.subscriptionOnly} excludedCalls={summary.unknownCostCalls} format={usd} />}
              </div>
              <div className="stat-sub">
                {summary.totalCalls === 1 ? t('routers.dashboard.stats.callCount') : t('routers.dashboard.stats.callCount_other', { count: summary.totalCalls })}
                {isPassthrough && <> · {t('routers.dashboard.stats.passthroughHint')}</>}
                {!isPassthrough && !summary.subscriptionOnly && (summary.subscriptionCalls ?? 0) > 0 && <> · {t('common.cost.subscriptionCalls', { count: summary.subscriptionCalls })}</>}
              </div>
            </div>
            <div className="stat-card">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#8B5CF6' }}>
                <Clock size={18} /><span className="stat-label">{t('routers.dashboard.stats.latency')}</span>
              </div>
              <div className="stat-value">{ms(summary.latencyMedianMs)}</div>
              <div className="stat-sub">{t('routers.dashboard.stats.medianP95', { value: ms(summary.latencyP95Ms) })}</div>
            </div>
            <div className="stat-card">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#A78BFA' }}>
                <Clock size={18} style={{ flexShrink: 0 }} /><span className="stat-label">{t('routers.dashboard.stats.ttft')}</span>
              </div>
              <div className="stat-value">{summary.ttftSamples ? ms(summary.ttftMedianMs) : '—'}</div>
              <div className="stat-sub">
                {summary.ttftSamples
                  ? t('routers.dashboard.stats.medianP95', { value: ms(summary.ttftP95Ms) })
                  : t('routers.dashboard.stats.notMeasured')}
              </div>
            </div>
            <div className="stat-card">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#A78BFA' }}>
                <Clock size={18} style={{ flexShrink: 0 }} /><span className="stat-label">{t('routers.dashboard.stats.answerTtft')}</span>
              </div>
              <div className="stat-value">{summary.answerTtftSamples ? ms(summary.answerTtftMedianMs) : '—'}</div>
              <div className="stat-sub">
                {summary.answerTtftSamples
                  ? t('routers.dashboard.stats.medianP95', { value: ms(summary.answerTtftP95Ms) })
                  : t('routers.dashboard.stats.notMeasured')}
              </div>
            </div>
            <div className="stat-card">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#10B981' }}>
                <Activity size={18} /><span className="stat-label">{t('routers.dashboard.stats.reliability')}</span>
              </div>
              <div className="stat-value">
                {((summary.successCalls / summary.totalCalls) * 100).toFixed(1)}%
              </div>
              <div className="stat-sub">
                {t('routers.dashboard.stats.errorsAndBlocked', { count: summary.errorCalls, errors: summary.errorCalls, blocked: summary.blockedCalls ?? 0 })}
              </div>
            </div>
          </div>

          {/* Tokens (not read on the passthrough lane: the cost card says so) */}
          {!isPassthrough && <div style={{ marginBottom: 24, fontSize: '0.8rem', color: 'var(--text-muted)', display: 'flex', gap: 16, flexWrap: 'wrap' }}>
            <span>{t('routers.dashboard.tokens.input')} <strong style={{ color: 'var(--text-secondary)' }}>{tokensIn.toLocaleString()}</strong></span>
            <span>&middot;</span>
            <span>{t('routers.dashboard.tokens.output')} <strong style={{ color: 'var(--text-secondary)' }}>{tokensOut.toLocaleString()}</strong></span>
          </div>}

          {/* Cache and quota of the same window (ROUT-1259): the cache saving sits on the hit rate card */}
          {stats?.cacheQuota && <CacheQuotaSection summary={stats.cacheQuota} cachedInputTokens={stats.summary.cachedInputTokens} {...(savings ? { savings } : {})} {...(routerId ? { routerId } : {})} passthrough={isPassthrough} />}

          {/* Counterfactual against the router targets (does not apply to the passthrough lane) */}
          {!isPassthrough && <>
          <h3 className="section-title">{t('routers.dashboard.oneModel.heading')}</h3>
          {!savings?.baselines.length ? (
            <p className="empty-state-note">
              {t('routers.dashboard.oneModel.empty')}
              {can('router:write') && <> <Link to={`${base}/${kind === 'orchestrator' ? 'orchestrator' : 'routing'}`}>
                {kind === 'orchestrator' ? t('routers.dashboard.emptyState.configureOrchestrator') : t('routers.dashboard.emptyState.configureRouting')}
              </Link></>}
            </p>
          ) : (
            <div className="table-wrap" style={{ marginBottom: 24 }}>
              <table>
                <thead>
                  <tr>
                    <th>{t('routers.dashboard.oneModel.columns.targetModel')}</th>
                    <th style={{ textAlign: 'right' }}>{t('routers.dashboard.oneModel.columns.wouldHaveCost')}</th>
                    <th style={{ textAlign: 'right' }}>{t('routers.dashboard.oneModel.columns.saved')}</th>
                  </tr>
                </thead>
                <tbody>
                  {savings.baselines.map(b => (
                    <tr key={b.modelId}>
                      <td><span className="mono">{b.modelId}</span></td>
                      <td style={{ textAlign: 'right' }}>{usd(b.cost)}</td>
                      <td style={{ textAlign: 'right', color: b.costDelta >= 0 ? 'var(--success)' : 'var(--danger)' }}>
                        {usd(b.costDelta)} ({b.costDeltaPercent.toFixed(1)}%)
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', margin: '-12px 0 24px' }}>
            {t('routers.dashboard.oneModel.costsHint')}
          </p>
          </>}

          {/* What the optimizers actually removed (T63) */}
          {savings && savings.optimizers.length > 0 && (
            <>
              <h3 className="section-title">{t('routers.dashboard.optimizers.heading')}</h3>
              <div className="table-wrap" style={{ marginBottom: 8 }}>
                <table>
                  <thead>
                    <tr>
                      <th>{t('routers.dashboard.optimizers.columns.optimizer')}</th>
                      <th style={{ textAlign: 'right' }}>{t('routers.dashboard.optimizers.columns.callsChanged')}</th>
                      <th style={{ textAlign: 'right' }}>{t('routers.dashboard.optimizers.columns.tokensSaved')}</th>
                      <th style={{ textAlign: 'right' }}>{t('routers.dashboard.optimizers.columns.costSaved')}</th>
                      <th style={{ textAlign: 'right' }}>{t('routers.dashboard.optimizers.columns.rolledBack')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {savings.optimizers.map(o => (
                      <tr key={o.id}>
                        <td>{optimizerLabel(o.id)}</td>
                        <td style={{ textAlign: 'right' }}>{o.calls.toLocaleString()}</td>
                        <td style={{ textAlign: 'right' }}>{o.tokensSaved.toLocaleString()}</td>
                        <td style={{ textAlign: 'right', color: o.costSaved > 0 ? 'var(--success)' : 'var(--text-muted)' }}>
                          {usd(o.costSaved)}
                        </td>
                        <td style={{ textAlign: 'right', color: o.rolledBack > 0 ? 'var(--warning)' : 'var(--text-muted)' }}>
                          {o.rolledBack > 0 ? o.rolledBack.toLocaleString() : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', margin: '0 0 24px' }}>
                {t('routers.dashboard.optimizers.hint')}
              </p>
            </>
          )}

          {/* What the compactor did (ROUT-729). Older services omit the key: treated as zeros. */}
          {/* Only the plain router has a compactor; shown when it is on (enabled) or has data in the period. */}
          {savings && kind === 'router' && (activeCompactor(router?.compactor) !== undefined || (savings.compactor?.calls ?? 0) > 0 || (savings.compactor?.summaryCostUsd ?? 0) > 0 || (savings.compactor?.cacheRewrites ?? 0) > 0) && (
            <>
              <h3 className="section-title">{t('routers.dashboard.compactor.heading')}</h3>
              {(savings.compactor?.calls ?? 0) === 0 && (savings.compactor?.summaryCostUsd ?? 0) === 0 && (savings.compactor?.cacheRewrites ?? 0) === 0 ? (
                <p className="empty-state-note">{t('routers.dashboard.compactor.empty')}</p>
              ) : (
                <>
                  <div className="table-wrap" style={{ marginBottom: 8 }}>
                    <table>
                      <thead>
                        <tr>
                          <th style={{ textAlign: 'right' }}>{t('routers.dashboard.compactor.columns.calls')}</th>
                          <th style={{ textAlign: 'right' }}>{t('routers.dashboard.compactor.columns.tokensSaved')}</th>
                          <th style={{ textAlign: 'right' }}>{t('routers.dashboard.compactor.columns.summaryCost')}</th>
                          <th style={{ textAlign: 'right' }}>{t('routers.dashboard.compactor.columns.cacheRewrites')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td style={{ textAlign: 'right' }}>{(savings.compactor?.calls ?? 0).toLocaleString()}</td>
                          <td style={{ textAlign: 'right' }}>{(savings.compactor?.tokensSaved ?? 0).toLocaleString()}</td>
                          <td style={{ textAlign: 'right' }}>{usd(savings.compactor?.summaryCostUsd ?? 0)}</td>
                          <td style={{ textAlign: 'right' }}>{(savings.compactor?.cacheRewrites ?? 0).toLocaleString()}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', margin: '0 0 24px' }}>
                    {t('routers.dashboard.compactor.hint')}
                  </p>
                </>
              )}
            </>
          )}

          {/* Where the traffic went */}
          <h3 className="section-title">{t('routers.dashboard.traffic.heading')}</h3>
          {models.length === 0 ? (
            <p className="empty-state-note">{t('routers.dashboard.traffic.empty')}</p>
          ) : <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t('routers.dashboard.traffic.columns.model')}</th>
                  <th style={{ textAlign: 'right' }}>{t('routers.dashboard.traffic.columns.calls')}</th>
                  <th style={{ width: '30%' }}>{t('routers.dashboard.traffic.columns.share')}</th>
                  <th style={{ textAlign: 'right' }}>{t('routers.dashboard.traffic.columns.cost')}</th>
                  <th style={{ textAlign: 'right' }}>{t('routers.dashboard.traffic.columns.p95Latency')}</th>
                  <th style={{ textAlign: 'right' }}>{t('routers.dashboard.traffic.columns.errors')}</th>
                </tr>
              </thead>
              <tbody>
                {models.map(([modelId, v]) => {
                  const share = totalModelCalls > 0 ? (v.calls / totalModelCalls) * 100 : 0;
                  return (
                    <tr key={modelId}>
                      <td><span className="mono">{modelId}</span></td>
                      <td style={{ textAlign: 'right' }}>{v.calls.toLocaleString()}</td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <div style={{ flex: 1, height: 6, borderRadius: 99, background: 'var(--border)' }}>
                            <div style={{ width: `${share}%`, height: '100%', borderRadius: 99, background: 'var(--primary)' }} />
                          </div>
                          <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', minWidth: 40, textAlign: 'right' }}>
                            {share.toFixed(1)}%
                          </span>
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>{isPassthrough ? '—' : <CostValue usd={v.cost} subscriptionCalls={v.subscriptionCalls} subscriptionOnly={v.subscriptionOnly} excludedCalls={v.unknownCostCalls} format={usd} />}</td>
                      <td style={{ textAlign: 'right', color: 'var(--text-muted)' }}>{ms(v.p95LatencyMs)}</td>
                      <td style={{ textAlign: 'right', color: v.errors > 0 ? 'var(--danger)' : 'var(--text-muted)' }}>
                        {v.errors > 0 ? v.errors : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>}
        </>
      )}
    </div>
  );
}

/** The router never received a request: what this page will show, why it is empty and the next step that is missing. */
function NeverUsed({ router, base }: { router: RouterT; base: string }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const kind = router?.kind ?? 'router';
  const canWrite = can('router:write');
  const canToken = can('token:write') || can('router:write');
  // The first thing missing, from the router's own configuration (no extra reads). Unknown (router not loaded,
  // tokens not sent or not readable) is never reported as missing.
  const noTargets = router != null && (kind === 'orchestrator' ? !router.candidates?.length : !router.models?.length);
  // A passthrough with only the pass-through entry needs no Routerly token: clients use the provider's own.
  const noToken = lacksToken(router, can) && (kind !== 'passthrough' || hasRealModel(router));
  const step = noTargets ? 'targets' : noToken ? 'token' : 'ready';
  const hint = step === 'targets' ? t('routers.dashboard.emptyState.noTargets')
    : step === 'token' ? t('routers.dashboard.emptyState.noToken')
    : t('routers.dashboard.emptyState.readyToSend');
  const allowed = step === 'targets' ? canWrite : step === 'token' ? canToken : true;
  const description = [t('routers.dashboard.emptyState.neverDesc'), hint, allowed ? '' : t('common.emptyDashboard.needsPermission')].filter(Boolean).join(' ');
  return (
    <EmptyState
      icon={<LayoutDashboard size={40} />}
      title={t('routers.dashboard.emptyState.neverTitle')}
      description={description}
      actions={<>
        {step === 'targets' && canWrite && (
          <Link className="btn btn-primary" to={`${base}/${kind === 'orchestrator' ? 'orchestrator' : 'routing'}`}>
            {kind === 'orchestrator' ? t('routers.dashboard.emptyState.configureOrchestrator') : t('routers.dashboard.emptyState.configureRouting')}
          </Link>
        )}
        {step === 'token' && canToken && <Link className="btn btn-primary" to={`${base}/token`}>{t('routers.dashboard.emptyState.createToken')}</Link>}
        {step === 'ready' && <>
          <Link className="btn btn-primary" to={`${base}/connect`}>{t('common.emptyDashboard.connectClient')}</Link>
        </>}
      </>}
    />
  );
}
