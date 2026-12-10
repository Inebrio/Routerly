import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { UsageAggregateFigures } from '@routerly/shared';
import { Pagination } from './Pagination';
import { CostValue } from './CostValue';

const ROWS_PER_PAGE = 10;

export type UsageBreakdownRow = UsageAggregateFigures & {
  key: string | null;
  previous?: UsageAggregateFigures;
  /** Share of the total as a fraction; null when it cannot be known. Read with `showShare`. */
  share?: number | null;
};

/** Percentage change against the other window; null (n/a) when there is nothing to divide by or a side is unknown. */
function change(cur: number | null, prev: number | null): number | null {
  return cur === null || prev === null || prev === 0 ? null : ((cur - prev) / prev) * 100;
}

/** The ranking table of Usage and of a spend group trend: one row per name, paged. Names are the caller's. */
export function UsageBreakdownTable<R extends UsageBreakdownRow>({ rows, nameHeader, name, comparing = false, showShare = false, page, onPage }: {
  rows: R[]; nameHeader: string; name: (row: R) => ReactNode; comparing?: boolean; showShare?: boolean; page: number; onPage: (page: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const na = t('usage.record.sections.tokensUnknown');
  const pct = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1, signDisplay: 'exceptZero' });
  const sharePct = new Intl.NumberFormat(i18n.language, { style: 'percent', maximumFractionDigits: 1 });

  // n/a when no call of the row was measured, "+N n/a" when only some were (the model ranking's reading).
  const tokens = (n: number, f: UsageAggregateFigures) =>
    f.unknownTokenCalls === 0 ? n.toLocaleString() : f.unknownTokenCalls >= f.calls ? na : `${n.toLocaleString()} (+${f.unknownTokenCalls} ${na})`;
  const cost = (f: UsageAggregateFigures) => (
    <><CostValue usd={f.cost} subscriptionCalls={f.subscriptionCalls} subscriptionOnly={f.subscriptionOnly} />{f.unpricedCalls > 0 && ` (+${f.unpricedCalls} ${na})`}</>
  );
  const delta = (cur: number | null, prev: number | null | undefined) => {
    if (!comparing || cur === null) return null;
    const c = prev === undefined ? null : change(cur, prev);
    return <div className="field-hint" style={{ margin: 0 }}>{c === null ? na : `${pct.format(c)}%`}</div>;
  };
  // Costs that leave out different subscription calls are not a price change: no delta.
  const costDelta = (r: R) => r.subscriptionCalls > 0 || (r.previous?.subscriptionCalls ?? 0) > 0 ? null : delta(r.cost, r.previous?.cost);
  const noTokens = (f: UsageAggregateFigures | undefined) => (f && f.unknownTokenCalls >= f.calls ? null : undefined);

  const pages = Math.max(1, Math.ceil(rows.length / ROWS_PER_PAGE));
  const current = Math.min(page, pages);
  const visible = rows.slice((current - 1) * ROWS_PER_PAGE, current * ROWS_PER_PAGE);
  const right = { textAlign: 'right' } as const;

  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>{nameHeader}</th>
            <th style={right}>{t('usage.page.table.calls')}</th>
            {showShare && <th style={{ width: '24%' }}>{t('routers.dashboard.traffic.columns.share')}</th>}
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
                {showShare && <td>
                  {r.share == null ? <span style={{ color: 'var(--text-muted)' }}>{na}</span> : (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <div style={{ flex: 1, minWidth: 40, height: 6, borderRadius: 99, background: 'var(--border)' }}>
                        <div style={{ width: `${r.share * 100}%`, height: '100%', borderRadius: 99, background: 'var(--primary)' }} />
                      </div>
                      <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', minWidth: 40, textAlign: 'right' }}>{sharePct.format(r.share)}</span>
                    </div>
                  )}
                </td>}
                <td style={{ ...right, color: r.errors > 0 ? 'var(--danger)' : 'inherit' }}>{r.errors.toLocaleString()}{delta(r.errors, p?.errors)}</td>
                <td style={right}>{tokens(r.inputTokens, r)}{delta(r.unknownTokenCalls >= r.calls ? null : r.inputTokens, noTokens(p) === null ? null : p?.inputTokens)}</td>
                <td style={right}>{tokens(r.outputTokens, r)}{delta(r.unknownTokenCalls >= r.calls ? null : r.outputTokens, noTokens(p) === null ? null : p?.outputTokens)}</td>
                <td style={right} className="mono">{cost(r)}{costDelta(r)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <Pagination page={current} totalPages={pages} onPage={onPage} total={t('usage.quota.rowCount', { count: rows.length })} />
    </div>
  );
}
