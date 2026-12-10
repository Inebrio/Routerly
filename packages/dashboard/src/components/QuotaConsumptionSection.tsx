import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { QuotaAlertState, QuotaAlertStatus, QuotaConsumptionResponse, QuotaConsumptionSeries, TokenTotals } from '@routerly/shared';
import { getQuotaConsumption, type Router } from '../api';
import { Pagination } from './Pagination';
import { StatCard, TokensCard, TOKEN_IN_COLOR, TOKEN_OUT_COLOR, compactTokens } from './savings';
import { TimeSeriesChart } from './charts';
import { tokenLabel } from '../utils/tokenLabel';
import { formatTokens } from '../utils/traceUtils';

/** Rows shown per page, like the model ranking above it. */
const ROWS_PER_PAGE = 10;

const STATE_BADGE: Record<QuotaAlertState, string> = {
  ok: 'badge-success',
  high: 'badge-error',
  unknown: 'badge-warning',
  off: 'badge-neutral',
};

/** Start of a UTC bucket of the series (`YYYY-MM-DDTHH` or `YYYY-MM-DD`). */
const bucketStart = (bucket: string): Date => new Date(bucket.length > 10 ? `${bucket}:00:00Z` : `${bucket}T00:00:00Z`);

export interface QuotaConsumptionSectionProps {
  /** The window of the page, already resolved (a recent preset re-read on every fetch). */
  resolveWindow: () => { from?: string; to?: string };
  routerIds: string[];
  tokenIds: string[];
  /** Experiments whose token the calls came in on (ROUT-1021). */
  experimentIds?: string[];
  routers: Router[];
  /** Changes on a manual refresh and on every filter change. */
  refreshKey: number;
  /** 0 = no polling. */
  pollInterval: number;
}

/**
 * Token consumption on quota models (ROUT-1062, ROUT-1064): GET /api/usage/quota-consumption as the totals of
 * the window, the state of each router's alert in the current UTC hour, the tokens over time and the hourly
 * rows. Nothing is computed here: unknown stays unknown, a read error is never shown as zeros.
 */
export function QuotaConsumptionSection({ resolveWindow, routerIds, tokenIds, experimentIds, routers, refreshKey, pollInterval }: QuotaConsumptionSectionProps) {
  const { t } = useTranslation();
  const [data, setData] = useState<QuotaConsumptionResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);

  useEffect(() => {
    let cancelled = false;
    const load = () => getQuotaConsumption({ ...resolveWindow(), routerIds, tokenIds, ...(experimentIds ? { experimentIds } : {}) })
      .then(d => { if (!cancelled) { setData(d); setError(null); } })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); });
    void load();
    // The figures move by the minute at most: never polled faster than that.
    const id = pollInterval > 0 ? setInterval(load, Math.max(pollInterval, 60_000)) : undefined;
    return () => { cancelled = true; if (id) clearInterval(id); };
  }, [refreshKey, pollInterval]);

  useEffect(() => { setPage(1); }, [refreshKey]);

  const routerById = useMemo(() => new Map(routers.map(r => [r.id, r])), [routers]);

  return (
    <section data-testid="quota-consumption" style={{ marginBottom: 24 }}>
      <h3 style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', margin: '0 0 4px' }}>
        {t('usage.quota.title')}
      </h3>
      {error ? (
        <div className="form-error" role="alert" style={{ marginTop: 8 }}>{t('usage.quota.loadFailed', { error })}</div>
      ) : !data ? (
        <div className="loading-center"><div className="spinner" role="status" aria-label={t('usage.quota.title')} /></div>
      ) : (
        <>
          <p className="field-hint" style={{ margin: '0 0 12px' }}>{t('usage.quota.hint')}</p>
          {data.totals.calls > 0 && <PeriodCards totals={data.totals} />}
          {data.alerts.length > 0 && (
            <div className="stats-grid" style={{ marginBottom: 16 }}>
              {data.alerts.map(a => <AlertCard key={a.routerId} alert={a} router={routerById.get(a.routerId)} />)}
            </div>
          )}
          {data.totals.calls > 0 ? (
            <>
              {data.series.points.length > 0 && <ConsumptionChart series={data.series} unknownCalls={data.totals.unknownTokenCalls} />}
              <ConsumptionTable rows={data.rows} routers={routers} page={page} onPage={setPage} />
              {data.unclassifiedCalls > 0 && (
                <p className="field-hint" style={{ margin: '8px 0 0' }}>{t('usage.quota.unclassified', { count: data.unclassifiedCalls })}</p>
              )}
            </>
          ) : (
            // Calls that cannot be classified may have drawn on a quota: «no calls» would not be true.
            <p className="field-hint" style={{ margin: '0 0 12px' }}>
              {data.unclassifiedCalls > 0 ? t('usage.quota.onlyUnclassified', { count: data.unclassifiedCalls }) : t('usage.quota.empty')}
            </p>
          )}
        </>
      )}
    </section>
  );
}

/** Totals of the window: the Tokens card of the page, over the quota calls only. */
function PeriodCards({ totals }: { totals: TokenTotals }) {
  const { t } = useTranslation();
  const unmeasured = totals.unknownTokenCalls >= totals.calls;
  return (
    <div className="stats-grid" style={{ marginBottom: 16 }} data-testid="quota-totals">
      <StatCard label={t('usage.page.table.calls')} value={totals.calls.toLocaleString()} sub={t('usage.quota.cards.callsSub')} />
      <TokensCard inputTokens={totals.inputTokens} outputTokens={totals.outputTokens} cachedTokens={totals.cachedInputTokens} unknownCalls={totals.unknownTokenCalls} />
      <StatCard label={t('usage.quota.table.cacheWrite')}
        value={unmeasured ? t('usage.record.sections.tokensUnknown') : compactTokens(totals.cacheCreationInputTokens)}
        sub={t('usage.quota.cards.cacheWriteSub')} />
    </div>
  );
}

/** The current UTC hour against a router's threshold; the card opens the router settings where it is set. */
function AlertCard({ alert, router }: { alert: QuotaAlertStatus; router: Router | undefined }) {
  const { t } = useTranslation();
  const missing = alert.unknownTokenCalls + alert.unclassifiedCalls;
  return (
    <StatCard
      testId={`quota-alert-${alert.routerId}`}
      {...(router ? { to: `/dashboard/routers/${router.id}/general` } : {})}
      label={router?.name ?? alert.routerId}
      value={alert.tokens === null ? t('usage.record.sections.tokensUnknown') : alert.tokens.toLocaleString()}
      extra={<div style={{ margin: '4px 0' }}><span className={`badge ${STATE_BADGE[alert.state]}`}>{t(`usage.quota.state.${alert.state}`)}</span></div>}
      sub={t('usage.quota.alertThreshold', { tokens: alert.tokensPerHour.toLocaleString() })}
      {...(missing > 0 ? { sub2: t('usage.quota.alertUnknownCalls', { count: missing }) } : {})}
    />
  );
}

/** Input and output tokens of the series the service computed; a gap is a stretch where nothing was measured. */
function ConsumptionChart({ series, unknownCalls }: { series: QuotaConsumptionSeries; unknownCalls: number }) {
  const { t, i18n } = useTranslation();
  const severalDays = new Set(series.points.map(p => p.bucket.slice(0, 10))).size > 1;
  const when = new Intl.DateTimeFormat(i18n.language, {
    timeZone: 'UTC',
    ...(series.bucket === 'day' || severalDays ? { day: 'numeric', month: 'short' } : {}),
    ...(series.bucket === 'hour' ? { hour: '2-digit', minute: '2-digit' } : {}),
  });
  const format = (bucket: string) => when.format(bucketStart(bucket));
  return (
    <div className="chart-card" style={{ marginBottom: 16 }} data-testid="quota-chart">
      <h3>{series.bucket === 'hour' ? t('usage.quota.chart.titleHour') : t('usage.quota.chart.titleDay')}</h3>
      <TimeSeriesChart
        data={series.points.map(p => ({ bucket: p.bucket, inputTokens: p.inputTokens, outputTokens: p.outputTokens }))}
        xKey="bucket"
        series={[
          { key: 'inputTokens', label: t('common.savings.input'), color: TOKEN_IN_COLOR },
          { key: 'outputTokens', label: t('common.savings.output'), color: TOKEN_OUT_COLOR },
        ]}
        formatValue={formatTokens}
        formatAxis={compactTokens}
        formatTick={format}
        formatLabel={format}
      />
      {unknownCalls > 0 && <p className="field-hint" style={{ margin: '8px 0 0' }}>{t('usage.quota.chart.unknown', { count: unknownCalls })}</p>}
    </div>
  );
}

/** One row per UTC hour, router and token, as the service returns them. */
function ConsumptionTable({ rows, routers, page, onPage }: {
  rows: QuotaConsumptionResponse['rows']; routers: Router[]; page: number; onPage: (page: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const routerNames = new Map(routers.map(r => [r.id, r.name]));
  const tokenNames = new Map(routers.flatMap(r => (r.tokens ?? []).map(tk => [tk.id, tokenLabel(tk)] as const)));
  const hour = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC' });
  const na = t('usage.record.sections.tokensUnknown');
  // Same reading as the model ranking: n/a when no call of the row was measured, "+N n/a" when only some were.
  const tokens = (n: number, v: Pick<TokenTotals, 'calls' | 'unknownTokenCalls'>) =>
    v.unknownTokenCalls === 0 ? n.toLocaleString() : v.unknownTokenCalls >= v.calls ? na : `${n.toLocaleString()} (+${v.unknownTokenCalls} ${na})`;
  // Same badge as a deleted model in the ranking. Only the service can tell that something no longer exists.
  const gone = (deleted: true | undefined) => deleted && <span className="badge badge-neutral" style={{ marginLeft: 6 }}>{t('usage.page.table.deleted')}</span>;

  const pages = Math.max(1, Math.ceil(rows.length / ROWS_PER_PAGE));
  const current = Math.min(page, pages);
  const visible = rows.slice((current - 1) * ROWS_PER_PAGE, current * ROWS_PER_PAGE);

  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>{t('usage.quota.table.hour')}</th>
            <th>{t('usage.quota.table.router')}</th>
            <th>{t('usage.quota.table.token')}</th>
            <th style={{ textAlign: 'right' }}>{t('usage.page.table.calls')}</th>
            <th style={{ textAlign: 'right' }}>{t('usage.page.table.inputTokens')}</th>
            <th style={{ textAlign: 'right' }}>{t('usage.quota.table.cacheRead')}</th>
            <th style={{ textAlign: 'right' }}>{t('usage.quota.table.cacheWrite')}</th>
            <th style={{ textAlign: 'right' }}>{t('usage.page.table.outputTokens')}</th>
          </tr>
        </thead>
        <tbody>
          {visible.map(r => (
            <tr key={`${r.hour}|${r.routerId}|${r.tokenId ?? ''}`}>
              <td style={{ whiteSpace: 'nowrap' }}>{hour.format(new Date(r.hour))}</td>
              <td>{routerNames.get(r.routerId) ?? <span className="mono">{r.routerId}</span>}{gone(r.routerDeleted)}</td>
              <td style={{ color: r.tokenId ? undefined : 'var(--text-muted)' }}>
                {r.tokenId ? (tokenNames.get(r.tokenId) ?? <span className="mono">{r.tokenId}</span>) : t('usage.quota.table.noToken')}
                {gone(r.tokenDeleted)}
              </td>
              <td style={{ textAlign: 'right' }}>{r.calls}</td>
              <td style={{ textAlign: 'right' }}>{tokens(r.inputTokens, r)}</td>
              <td style={{ textAlign: 'right' }}>{tokens(r.cachedInputTokens, r)}</td>
              <td style={{ textAlign: 'right' }}>{tokens(r.cacheCreationInputTokens, r)}</td>
              <td style={{ textAlign: 'right' }}>{tokens(r.outputTokens, r)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Pagination page={current} totalPages={pages} onPage={onPage} total={t('usage.quota.rowCount', { count: rows.length })} />
    </div>
  );
}
