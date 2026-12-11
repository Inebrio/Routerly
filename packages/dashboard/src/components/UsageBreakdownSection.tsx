import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { UsageAggregateResponse, UsageAggregateRow, UsageGroupBy } from '@routerly/shared';
import { getUsageAggregate, type GetUsageOptions, type Router } from '../api';
import { Toggle } from './Toggle';
import { tokenLabel } from '../utils/tokenLabel';
import { UsageBreakdownTable } from './UsageBreakdownTable';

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

  const tokenNames = new Map(routers.flatMap(r => (r.tokens ?? []).map(tk => [tk.id, tokenLabel(tk)] as const)));
  const routerNames = new Map(routers.map(r => [r.id, r.name]));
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
          <UsageBreakdownTable rows={data.rows} comparing={comparing} page={page} onPage={setPage} name={name}
            nameHeader={t(view === 'model' ? 'usage.page.table.model' : view === 'token' ? 'usage.quota.table.token' : 'usage.quota.table.router')} />
        </>
      )}
    </section>
  );
}
