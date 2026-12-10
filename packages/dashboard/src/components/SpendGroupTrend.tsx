import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Activity, Clock, Coins, Gauge, Hash, Pencil, Wallet } from 'lucide-react';
import { formatBudgetUsd, type SpendGroupBreakdownRow, type SpendGroupDashboard, type SpendGroupDashboardLimit } from '@routerly/shared';
import { getSpendGroupDashboard, type SpendGroup, type Limit } from '../api';
import { useAuth } from '../AuthContext';
import { useFilterState } from '../hooks/useFilterState';
import { localTime } from '../utils/localTime';
import { trendChartData } from '../utils/spendTrend';
import { CostValue } from './CostValue';
import { DateRangePicker, PRESETS, RECENT_PRESETS, parseStoredRange, type DateRange } from './DateRangePicker';
import { EmptyState } from './EmptyState';
import { fmtLimit } from './LimitRowsEditor';
import { fmtUsed } from './LimitUsageList';
import { SegmentedChoice } from './SegmentedChoice';
import { UsageBreakdownTable } from './UsageBreakdownTable';
import { TimeSeriesChart, seriesColor, type ChartSeries } from './charts';
import { StatCard, compactTokens } from './savings';

type View = 'router' | 'model' | 'token' | 'group';
const thisMonth = () => PRESETS.find(p => p.label === 'This month')!.range();

/** The query of the endpoint: a limit, or for a group without limits a window ("This month" is its default). */
function query(hasLimits: boolean, limit: number, range: DateRange) {
  if (hasLimits) return { limit };
  if (range.label === 'This month') return {};
  const { from, to } = RECENT_PRESETS.find(p => p.label === range.label)?.range() ?? range;
  return from && to ? { from, to } : {};
}

/**
 * Spend trend of one group (ROUT-1395): GET /api/spend-groups/:id/dashboard. Every figure is the service's, nothing
 * is recomputed here. Key it by group id so the chosen limit does not carry over to another group.
 */
export function SpendGroupTrend({ group, hasRouters, actions }: {
  group: SpendGroup;
  /** Whether the group or a sub-group has a router: without any, nothing is ever counted. */
  hasRouters: boolean;
  /** The page's buttons, on the same bar as the window choice. */
  actions?: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const { can } = useAuth();
  const limits = group.limits as Limit[];
  const [limit, setLimit] = useState(0);
  const [range, setRange] = useFilterState<DateRange>({
    key: `spend-group-${group.id}-range`, defaultValue: thisMonth(), deserialize: parseStoredRange,
  });
  const [data, setData] = useState<SpendGroupDashboard | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let live = true;
    setData(null);
    setError('');
    getSpendGroupDashboard(group.id, query(limits.length > 0, limit, range))
      .then(d => { if (live) setData(d); })
      .catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [group.id, limits.length, limit, range, reload]);

  const choice = limits.length > 1 ? (
    <SegmentedChoice label={t('spendGroups.trend.limit')} value={String(limit)} onChange={k => setLimit(Number(k))}
      options={limits.map((l, i) => ({
        key: String(i),
        label: (group.usage?.[i]?.remaining ?? 1) <= 0 ? `${fmtLimit(t, l)} · ${t('common.limitRows.reached')}` : fmtLimit(t, l),
      }))} />
  ) : limits.length === 1 ? <span>{fmtLimit(t, limits[0]!)}</span>
    : <DateRangePicker value={range} onChange={setRange} noAllTime />;

  return (
    <section aria-label={t('spendGroups.trend.title')} style={{ marginBottom: 24 }}>
      <div className="toolbar" style={{ marginBottom: 16, flexWrap: 'wrap', gap: 12 }}>
        <div className="toolbar-title" style={{ minWidth: 0 }}>{choice}</div>
        {actions && <div className="toolbar-actions" style={{ flexWrap: 'wrap' }}>{actions}</div>}
      </div>
      {error ? (
        <div className="form-error" role="alert">
          {error}
          <div style={{ marginTop: 8 }}><button type="button" className="btn btn-sm btn-secondary" onClick={() => setReload(n => n + 1)}>{t('timeline.list.retry')}</button></div>
        </div>
      ) : !data ? (
        <div className="loading-center"><div className="spinner" role="status" aria-label={t('spendGroups.trend.title')} /></div>
      ) : (
        <Trend data={data} hasRouters={hasRouters} lang={i18n.language} canManage={can('spend-groups:manage')} canOpenRouters={can('router:read')} />
      )}
    </section>
  );
}

function Trend({ data, hasRouters, lang, canManage, canOpenRouters }: {
  data: SpendGroupDashboard; hasRouters: boolean; lang: string; canManage: boolean; canOpenRouters: boolean;
}) {
  const { t } = useTranslation();
  const current = data.selectedLimit === null ? undefined : data.limits[data.selectedLimit];
  const { totals, series } = data;
  const metric = current?.metric ?? 'cost';
  const noCalls = totals.calls === 0 && !series?.points.some(p => p.value > 0);

  const format = (v: number) => (metric === 'cost' ? formatBudgetUsd(v) : Math.round(v).toLocaleString(lang));
  const formatAxis = (v: number) => (metric === 'cost' ? formatBudgetUsd(v) : compactTokens(v));
  const utc = (iso: string) => new Date(iso).toLocaleString(lang, series?.bucket === 'hour'
    ? { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }
    : { day: 'numeric', month: 'short', timeZone: 'UTC' });

  const chartSeries: ChartSeries[] = [
    { key: 'used', label: t('spendGroups.trend.consumption'), color: seriesColor(0) },
    ...(series?.limitValue != null ? [{ key: 'limit', label: t('spendGroups.trend.limit'), color: seriesColor(2), dashed: true }] : []),
    ...(series?.projection ? [{ key: 'projected', label: t('spendGroups.trend.projection'), color: seriesColor(3), dashed: true }] : []),
  ];

  return (
    <>
      <div className="stats-grid" style={{ marginBottom: 24 }}>
        {current ? <LimitCards data={data} limit={current} lang={lang} /> : <>
          <StatCard icon={<Coins size={18} />} label={t('spendGroups.trend.spend')}
            value={<><CostValue usd={totals.cost} subscriptionCalls={totals.subscriptionCalls} subscriptionOnly={totals.subscriptionOnly} format={v => formatBudgetUsd(v!)} />{totals.unpricedCalls > 0 && ` +${totals.unpricedCalls} ${t('usage.record.sections.tokensUnknown')}`}</>}
            sub={t('spendGroups.list.noLimits')} />
          <StatCard icon={<Hash size={18} />} label={t('spendGroups.trend.calls')} value={totals.calls.toLocaleString(lang)} sub={t('spendGroups.trend.periodHint')} />
        </>}
      </div>

      {data.scoped && <p className="field-hint" style={{ margin: '0 0 16px' }}>{t('spendGroups.trend.scoped')}</p>}

      {!hasRouters ? (
        <EmptyState title={t('spendGroups.trend.noRouters')} description={t('spendGroups.trend.noRoutersHint')}
          actions={canManage ? <Link to={`/dashboard/spend-groups/${encodeURIComponent(data.group.id)}/edit`} className="btn btn-primary"><Pencil size={14} /> {t('spendGroups.list.edit')}</Link> : undefined} />
      ) : noCalls ? (
        <EmptyState icon={<Activity size={40} />} title={t('spendGroups.trend.noCalls')} />
      ) : (
        <>
          {series && data.window && series.points.length > 0 && (
            <div className="chart-card" style={{ marginBottom: 24 }}>
              <div className="chart-card-head"><h3>{t('spendGroups.trend.chartTitle')}</h3></div>
              <TimeSeriesChart data={trendChartData(series, data.window)} series={chartSeries} height={220}
                formatValue={format} formatAxis={formatAxis} formatTick={utc} formatLabel={utc} />
            </div>
          )}
          <Ranking data={data} metric={metric} canOpenRouters={canOpenRouters} />
        </>
      )}
    </>
  );
}

function LimitCards({ data, limit, lang }: { data: SpendGroupDashboard; limit: SpendGroupDashboardLimit; lang: string }) {
  const { t } = useTranslation();
  const { totals, scoped } = data;
  const fmt = (n: number) => fmtUsed(limit.metric, n);
  const pct = (f: number) => new Intl.NumberFormat(lang, { style: 'percent', maximumFractionDigits: 0 }).format(f);
  const na = t('usage.record.sections.tokensUnknown');
  const cost = limit.metric === 'cost';
  // The totals of a scoped reader are partial: they cannot say how the whole limit was paid.
  const included = cost && !scoped && totals.subscriptionOnly;
  const used = included
    ? <CostValue usd={limit.current} subscriptionOnly />
    : <>{t('spendGroups.trend.usedOf', { used: fmt(limit.current), limit: fmt(limit.value) })}{cost && totals.unpricedCalls > 0 && ` +${totals.unpricedCalls} ${na}`}</>;

  const { pace } = limit;
  // A linear estimate of calls or tokens is a fraction: there is no fraction of a call.
  const estimate = (n: number) => (cost ? n : Math.round(n));
  const resets = limit.resetsAt && limit.kind !== 'rolling' ? localTime(limit.resetsAt, lang) : '—';
  const resetSub = limit.kind === 'rolling' ? t('spendGroups.trend.rolling')
    : !limit.windowStart ? t(limit.kind === 'session' ? 'spendGroups.trend.reason.no_active_session' : 'spendGroups.trend.reason.not_measured')
    : t('spendGroups.trend.since', { time: localTime(limit.windowStart, lang) });
  const paceSub = pace.status === 'unknown' ? t(`spendGroups.trend.reason.${pace.reason!}`)
    : pace.exhaustsAt ? t('spendGroups.trend.exhausts', { time: localTime(pace.exhaustsAt, lang) })
    : pace.projected !== null ? t('spendGroups.trend.estimate', { value: fmt(estimate(pace.projected)), pct: pct(pace.projectedFraction ?? 0) })
    : t('spendGroups.trend.noEstimate');
  const color = pace.status === 'reached' ? 'var(--danger)' : pace.status === 'over_pace' ? 'var(--warning)' : pace.status === 'unknown' ? 'var(--text-muted)' : 'var(--success)';

  return (
    <>
      <StatCard icon={<Coins size={18} />} label={t('spendGroups.trend.used')} value={used}
        sub={limit.usedFraction === null ? t('spendGroups.trend.reason.not_measured') : t('spendGroups.trend.usedPct', { pct: pct(limit.usedFraction) })} />
      <StatCard icon={<Wallet size={18} />} label={t('spendGroups.trend.remaining')} value={fmt(limit.remaining)}
        sub={limit.remaining <= 0 ? t('common.limitRows.reached') : t('spendGroups.trend.untilReached')} />
      <StatCard icon={<Clock size={18} />} label={t('spendGroups.trend.resets')} value={resets} sub={resetSub} />
      <StatCard icon={<Gauge size={18} />} label={t('spendGroups.trend.pace')} value={t(`spendGroups.trend.status.${pace.status}`)} valueColor={color}
        sub={paceSub} {...(pace.exhaustsAt && pace.projected !== null ? { detail: t('spendGroups.trend.estimate', { value: fmt(estimate(pace.projected)), pct: pct(pace.projectedFraction ?? 0) }) } : {})} />
    </>
  );
}

function Ranking({ data, metric, canOpenRouters }: { data: SpendGroupDashboard; metric: string; canOpenRouters: boolean }) {
  const { t } = useTranslation();
  const [view, setView] = useState<View>('router');
  const [page, setPage] = useState(1);
  const { breakdown } = data;
  const views: View[] = ['router', 'model', 'token', ...(data.group.childIds.length ? ['group' as const] : [])];
  const rows = view === 'router' ? breakdown.byRouter : view === 'model' ? breakdown.byModel : view === 'group' ? breakdown.byGroup : breakdown.byToken;
  // Largest share first, in the unit of the limit; unknown shares last.
  const sorted = rows && [...rows].sort((a, b) => (b.share ?? -1) - (a.share ?? -1));
  const gone = <span className="badge badge-neutral" style={{ marginInlineStart: 6 }}>{t('usage.page.table.deleted')}</span>;
  const link = (to: string, text: string) => <Link to={to} className="inline-link">{text}</Link>;

  // Never an id: what is gone is named for what it was.
  const name = (r: SpendGroupBreakdownRow): ReactNode => {
    if (view === 'model') return <><span className="mono">{r.key}</span>{r.deleted && gone}</>;
    if (view === 'token') {
      if (r.key === null) return <span style={{ color: 'var(--text-muted)' }}>{t('usage.quota.table.noToken')}</span>;
      return r.deleted ? <>{t('usage.breakdown.tokenRemoved')}{gone}</> : r.label ?? t('usage.breakdown.by.token');
    }
    if (view === 'group') return r.direct ? t('spendGroups.trend.direct') : link(`/dashboard/spend-groups/${encodeURIComponent(r.key!)}`, r.label!);
    if (r.deleted || !r.label) return <>{t('spendGroups.trend.routerRemoved')}{gone}</>;
    return canOpenRouters ? link(`/dashboard/routers/${encodeURIComponent(r.key!)}`, r.label) : r.label;
  };
  const header = view === 'model' ? t('usage.page.table.model') : view === 'token' ? t('usage.quota.table.token')
    : view === 'router' ? t('usage.quota.table.router') : t('spendGroups.list.columns.name');

  return (
    <div data-testid="spend-group-ranking">
      <SegmentedChoice className="spend-group-ranking-views" label={t('usage.breakdown.label')} value={view}
        onChange={v => { setView(v); setPage(1); }}
        options={views.map(v => ({ key: v, label: v === 'group' ? t('spendGroups.trend.byGroup') : t(`usage.breakdown.by.${v}`) }))} />
      <p className="field-hint" style={{ margin: '8px 0 12px' }}>{t(`spendGroups.trend.share.${metric === 'cost' ? 'cost' : metric === 'calls' ? 'calls' : 'tokens'}`)}</p>
      {!sorted ? (
        <p className="field-hint">{t('spendGroups.trend.tokensRequire', { permission: breakdown.byTokenRequires })}</p>
      ) : sorted.length === 0 ? (
        <p className="field-hint">{t('usage.breakdown.empty')}</p>
      ) : (
        <UsageBreakdownTable rows={sorted} nameHeader={header} name={name} showShare page={page} onPage={setPage} />
      )}
    </div>
  );
}
