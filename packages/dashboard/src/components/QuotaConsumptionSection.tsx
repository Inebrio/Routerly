import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { QuotaAlertState, QuotaConsumptionResponse, TokenTotals } from '@routerly/shared';
import { getQuotaConsumption, type Router } from '../api';
import { Pagination } from './Pagination';
import { tokenLabel } from '../utils/tokenLabel';

/** Rows shown per page, like the model ranking above it. */
const ROWS_PER_PAGE = 10;

const STATE_BADGE: Record<QuotaAlertState, string> = {
  ok: 'badge-success',
  high: 'badge-error',
  unknown: 'badge-warning',
  off: 'badge-neutral',
};

export interface QuotaConsumptionSectionProps {
  /** The window of the page, already resolved (a recent preset re-read on every fetch). */
  resolveWindow: () => { from?: string; to?: string };
  routerIds: string[];
  tokenIds: string[];
  routers: Router[];
  /** Changes on a manual refresh and on every filter change. */
  refreshKey: number;
  /** 0 = no polling. */
  pollInterval: number;
}

/**
 * Token consumption on quota models (ROUT-1062): the hourly rows of GET /api/usage/quota-consumption and the
 * state of each router's alert in the current UTC hour. A read error is shown as an error, never as zeros;
 * calls without a token count are shown as "n/a", never added as 0.
 */
export function QuotaConsumptionSection({ resolveWindow, routerIds, tokenIds, routers, refreshKey, pollInterval }: QuotaConsumptionSectionProps) {
  const { t } = useTranslation();
  const [data, setData] = useState<QuotaConsumptionResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);

  useEffect(() => {
    let cancelled = false;
    const load = () => getQuotaConsumption({ ...resolveWindow(), routerIds, tokenIds })
      .then(d => { if (!cancelled) { setData(d); setError(null); } })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); });
    void load();
    // The figures move by the minute at most: never polled faster than that.
    const id = pollInterval > 0 ? setInterval(load, Math.max(pollInterval, 60_000)) : undefined;
    return () => { cancelled = true; if (id) clearInterval(id); };
  }, [refreshKey, pollInterval]);

  useEffect(() => { setPage(1); }, [refreshKey]);

  const routerNames = useMemo(() => new Map(routers.map(r => [r.id, r.name])), [routers]);
  const tokenNames = useMemo(() => new Map(routers.flatMap(r => (r.tokens ?? []).map(tk => [tk.id, tokenLabel(tk)] as const))), [routers]);

  const na = t('usage.record.sections.tokensUnknown');
  // Same reading as the model ranking: n/a when no call of the row was measured, "+N n/a" when only some were.
  const tokens = (n: number, v: Pick<TokenTotals, 'calls' | 'unknownTokenCalls'>) =>
    v.unknownTokenCalls === 0 ? n.toLocaleString() : v.unknownTokenCalls >= v.calls ? na : `${n.toLocaleString()} (+${v.unknownTokenCalls} ${na})`;

  const heading = (
    <h3 style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', margin: '0 0 4px' }}>
      {t('usage.quota.title')}
    </h3>
  );

  if (error) {
    return (
      <section data-testid="quota-consumption" style={{ marginBottom: 24 }}>
        {heading}
        <div className="form-error" role="alert" style={{ marginTop: 8 }}>{t('usage.quota.loadFailed', { error })}</div>
      </section>
    );
  }
  if (!data) return null;

  const pages = Math.max(1, Math.ceil(data.rows.length / ROWS_PER_PAGE));
  const current = Math.min(page, pages);
  const visible = data.rows.slice((current - 1) * ROWS_PER_PAGE, current * ROWS_PER_PAGE);

  return (
    <section data-testid="quota-consumption" style={{ marginBottom: 24 }}>
      {heading}
      <p className="field-hint" style={{ margin: '0 0 12px' }}>{t('usage.quota.hint')}</p>

      {data.alerts.length > 0 && (
        <div className="stats-grid" style={{ marginBottom: 16 }}>
          {data.alerts.map(a => (
            <div className="stat-card" key={a.routerId} data-testid={`quota-alert-${a.routerId}`}>
              <div className="stat-label">{routerNames.get(a.routerId) ?? a.routerId}</div>
              <div className="stat-value">{a.tokens === null ? na : a.tokens.toLocaleString()}</div>
              <div style={{ margin: '4px 0' }}><span className={`badge ${STATE_BADGE[a.state]}`}>{t(`usage.quota.state.${a.state}`)}</span></div>
              <div className="stat-sub">{t('usage.quota.alertThreshold', { tokens: a.tokensPerHour.toLocaleString() })}</div>
              {a.unknownTokenCalls + a.unclassifiedCalls > 0 && (
                <div className="stat-sub">{t('usage.quota.alertUnknownCalls', { count: a.unknownTokenCalls + a.unclassifiedCalls })}</div>
              )}
            </div>
          ))}
        </div>
      )}

      {data.rows.length === 0 ? (
        <p className="field-hint" style={{ margin: '0 0 12px' }}>{t('usage.quota.empty')}</p>
      ) : (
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
                  <td style={{ whiteSpace: 'nowrap' }}>{new Date(r.hour).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}</td>
                  <td>{routerNames.get(r.routerId) ?? r.routerId}</td>
                  <td style={{ color: r.tokenId ? undefined : 'var(--text-muted)' }}>
                    {r.tokenId ? (tokenNames.get(r.tokenId) ?? r.tokenId) : t('usage.quota.table.noToken')}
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
          <Pagination page={current} totalPages={pages} onPage={setPage} total={t('usage.quota.rowCount', { count: data.rows.length })} />
        </div>
      )}

      {data.unclassifiedCalls > 0 && (
        <p className="field-hint" style={{ margin: '8px 0 0' }}>{t('usage.quota.unclassified', { count: data.unclassifiedCalls })}</p>
      )}
    </section>
  );
}
