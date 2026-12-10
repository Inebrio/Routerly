import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { UsageAggregateFigures, UsageAggregateResponse, UsageAggregateRow, UsageGroupBy } from '@routerly/shared';
import { getUsageAggregate, type GetUsageOptions, type Router } from '../api';
import { Pagination } from './Pagination';
import { Toggle } from './Toggle';
import { tokenLabel } from '../utils/tokenLabel';
import { CostValue } from './CostValue';

const ROWS_PER_PAGE = 10;
const VIEWS = ['model', 'token', 'router'] as const satisfies readonly UsageGroupBy[];
export type BreakdownView = (typeof VIEWS)[number];

export interface UsageBreakdownSectionProps {
  view: BreakdownView;
  onView: (view: BreakdownView) => void;
  compare: boolean;
  onCompare: (compare: boolean) => void;
  /** The window of the page, already resolved (a recent preset re-read on every fetch). */
  resolveWindow: () => { from?: string; to?: string };
  /** The filters of the page, the same ones /api/usage gets. */
  filters: GetUsageOptions;
  routers: Router[];
  deletedModelIds: string[];
  /** Changes on a manual refresh and on every filter change. */
  refreshKey: number;
  /** 0 = no polling. */
  pollInterval: number;
  /** The model ranking of the page, shown for the model view when no comparison is asked. */
  children: ReactNode;
}

/** Percentage change against the other window; null (n/a) when there is nothing to divide by or a side is unknown. */
function change(cur: number | null, prev: number | null): number | null {
  return cur === null || prev === null || prev === 0 ? null : ((cur - prev) / prev) * 100;
}

/**
 * Ranking by model, router token or router, with the window just before as comparison (ROUT-1101):
 * GET /api/usage/aggregate. Nothing is computed here but the percentage of change; unknown stays n/a.
 */
export function UsageBreakdownSection({ view, onView, compare, onCompare, resolveWindow, filters, routers, deletedModelIds, refreshKey, pollInterval, children }: UsageBreakdownSectionProps) {
  const { t } = useTranslation();
  const [data, setData] = useState<UsageAggregateResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const window = resolveWindow();
  // The window before needs a start: "all time" has none.
  const canCompare = Boolean(window.from);
  const comparing = compare && canCompare;
  const aggregated = view !== 'model' || comparing;

  useEffect(() => {
    if (!aggregated) return;
    let cancelled = false;
    setData(null);
    const load = () => getUsageAggregate(view, { ...filters, ...resolveWindow(), compare: comparing })
      .then(d => { if (!cancelled) { setData(d); setError(null); } })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); });
    void load();
    const id = pollInterval > 0 ? setInterval(load, pollInterval) : undefined;
    return () => { cancelled = true; if (id) clearInterval(id); };
  }, [aggregated, view, comparing, refreshKey, pollInterval, JSON.stringify(filters)]);

  useEffect(() => { setPage(1); }, [view, comparing, refreshKey, JSON.stringify(filters)]);

  return (
    <section data-testid="usage-breakdown" style={{ marginBottom: 24 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12, marginBottom: 12 }}>
        <div className="segmented" role="group" aria-label={t('usage.breakdown.label')}>
          {VIEWS.map(v => (
            <button key={v} type="button" className={`segmented-item${view === v ? ' is-active' : ''}`} aria-pressed={view === v}
              data-testid={`breakdown-${v}`} onClick={() => onView(v)}>
              {t(`usage.breakdown.by.${v}`)}
            </button>
          ))}
        </div>
        <Toggle checked={comparing} disabled={!canCompare} onChange={onCompare} testId="breakdown-compare"
          label={t('usage.breakdown.compare')} hint={canCompare ? undefined : t('usage.breakdown.compareNeedsWindow')} />
      </div>
      {!aggregated ? children : error ? (
        <div className="form-error" role="alert">{t('usage.breakdown.loadFailed', { error })}</div>
      ) : !data ? (
        <div className="loading-center"><div className="spinner" role="status" aria-label={t('usage.breakdown.label')} /></div>
      ) : data.rows.length === 0 ? (
        <p className="field-hint">{t('usage.breakdown.empty')}</p>
      ) : (
        <>
          {comparing && data.totals.previous?.calls === 0 && <p className="field-hint" style={{ margin: '0 0 12px' }}>{t('usage.breakdown.previousEmpty')}</p>}
          <BreakdownTable data={data} view={view} comparing={comparing} routers={routers} deletedModelIds={deletedModelIds} page={page} onPage={setPage} />
        </>
      )}
    </section>
  );
}

function BreakdownTable({ data, view, comparing, routers, deletedModelIds, page, onPage }: {
  data: UsageAggregateResponse; view: BreakdownView; comparing: boolean; routers: Router[]; deletedModelIds: string[]; page: number; onPage: (page: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const na = t('usage.record.sections.tokensUnknown');
  const tokenNames = new Map(routers.flatMap(r => (r.tokens ?? []).map(tk => [tk.id, tokenLabel(tk)] as const)));
  const routerNames = new Map(routers.map(r => [r.id, r.name]));
  const pct = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1, signDisplay: 'exceptZero' });
  const gone = <span className="badge badge-neutral" style={{ marginLeft: 6 }}>{t('usage.page.table.deleted')}</span>;

  const name = (r: UsageAggregateRow) => {
    if (view === 'model') return <><span className="mono">{r.key}</span>{r.key && deletedModelIds.includes(r.key) && gone}</>;
    if (view === 'token') {
      if (r.key === null) return <span style={{ color: 'var(--text-muted)' }}>{t('usage.quota.table.noToken')}</span>;
      return tokenNames.get(r.key) ?? <span>{t('usage.breakdown.tokenRemoved')}</span>;
    }
    const label = r.label ?? (r.key ? routerNames.get(r.key) : undefined);
    return label ? <>{label}</> : <><span className="mono">{r.key}</span>{gone}</>;
  };
  // n/a when no call of the row was measured, "+N n/a" when only some were (the model ranking's reading).
  const tokens = (n: number, f: UsageAggregateFigures) =>
    f.unknownTokenCalls === 0 ? n.toLocaleString() : f.unknownTokenCalls >= f.calls ? na : `${n.toLocaleString()} (+${f.unknownTokenCalls} ${na})`;
  const cost = (f: UsageAggregateFigures) => (
    <><CostValue usd={f.cost} subscriptionCalls={f.subscriptionCalls} subscriptionOnly={f.subscriptionOnly} />{f.unpricedCalls > 0 && ` (+${f.unpricedCalls} ${na})`}</>
  );
  // Costs that leave out different subscription calls are not a price change: no delta.
  const costDelta = (r: UsageAggregateRow) => r.subscriptionCalls > 0 || (r.previous?.subscriptionCalls ?? 0) > 0 ? null : delta(r.cost, r.previous?.cost);
  const delta = (cur: number | null, prev: number | null | undefined) => {
    if (!comparing || cur === null) return null;
    const c = prev === undefined ? null : change(cur, prev);
    return <div className="field-hint" style={{ margin: 0 }}>{c === null ? na : `${pct.format(c)}%`}</div>;
  };
  const noTokens = (f: UsageAggregateFigures | undefined) => (f && f.unknownTokenCalls >= f.calls ? null : undefined);

  const pages = Math.max(1, Math.ceil(data.rows.length / ROWS_PER_PAGE));
  const current = Math.min(page, pages);
  const visible = data.rows.slice((current - 1) * ROWS_PER_PAGE, current * ROWS_PER_PAGE);
  const right = { textAlign: 'right' } as const;

  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>{t(view === 'model' ? 'usage.page.table.model' : view === 'token' ? 'usage.quota.table.token' : 'usage.quota.table.router')}</th>
            <th style={right}>{t('usage.page.table.calls')}</th>
            <th style={right}>{t('usage.page.table.errors')}</th>
            <th style={right}>{t('usage.page.table.inputTokens')}</th>
            <th style={right}>{t('usage.page.table.outputTokens')}</th>
            <th style={right}>{t('usage.page.table.cost')}</th>
          </tr>
        </thead>
        <tbody>
          {visible.map(r => {
            const p = r.previous;
            return (
              <tr key={r.key ?? ''}>
                <td>{name(r)}</td>
                <td style={right}>{r.calls.toLocaleString()}{delta(r.calls, p?.calls)}</td>
                <td style={{ ...right, color: r.errors > 0 ? 'var(--danger)' : 'inherit' }}>{r.errors.toLocaleString()}{delta(r.errors, p?.errors)}</td>
                <td style={right}>{tokens(r.inputTokens, r)}{delta(r.unknownTokenCalls >= r.calls ? null : r.inputTokens, noTokens(p) === null ? null : p?.inputTokens)}</td>
                <td style={right}>{tokens(r.outputTokens, r)}{delta(r.unknownTokenCalls >= r.calls ? null : r.outputTokens, noTokens(p) === null ? null : p?.outputTokens)}</td>
                <td style={right} className="mono">{cost(r)}{costDelta(r)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <Pagination page={current} totalPages={pages} onPage={onPage} total={t('usage.quota.rowCount', { count: data.rows.length })} />
    </div>
  );
}
