import React, { useEffect, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw, ShieldOff, ScrollText } from 'lucide-react';
import { EmptyState } from '../components/EmptyState';
import { Pagination } from '../components/Pagination';
import { getAuditLog } from '../api';
import type { AuditEntry } from '../api';
import { DateRangePicker, parseStoredRange, type DateRange } from '../components/DateRangePicker';
import { useAuth } from '../AuthContext';
import { useFilterState } from '../hooks/useFilterState';
import { useRowLink } from '../hooks/useRowLink';
import { Checkbox } from '../components/Checkbox';
import { entrySummary } from '../utils/configChanges';

const PAGE_SIZE = 50;

const RESULT_COLOR: Record<AuditEntry['result'], string> = {
  success:   'var(--success, #22c55e)',
  forbidden: 'var(--warning, #f59e0b)',
  error:     'var(--error, #ef4444)',
};

function FilterLabel({ children }: { children: React.ReactNode }) {
  return (
    <span style={{ fontSize: '0.68rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)' }}>
      {children}
    </span>
  );
}

function fmt(ts: string): string {
  return new Date(ts).toLocaleString();
}

export function AuditPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const rowLink = useRowLink();
  const canRead = can('audit:read');
  const [entries, setEntries]     = useState<AuditEntry[]>([]);
  const [loading, setLoading]     = useState(true);
  const [error, setError]         = useState('');
  const [pagination, setPagination] = useState({ page: 1, totalRecords: 0, totalPages: 1 });
  const [page, setPage]           = useState(1);

  const [emailFilter, setEmail]   = useFilterState<string>({ key: 'audit-filter-email', defaultValue: '' });
  const [actionFilter, setAction] = useFilterState<string>({ key: 'audit-filter-action', defaultValue: '' });
  const [resultFilter, setResult] = useFilterState<'all' | AuditEntry['result']>({ key: 'audit-filter-result', defaultValue: 'all' });
  const [withChanges, setWithChanges] = useFilterState<boolean>({ key: 'audit-filter-withChanges', defaultValue: false });
  const [dateRange, setDateRange] = useFilterState<DateRange>({ key: 'audit-filter-dateRange', defaultValue: { from: '', to: '', label: 'All time' }, deserialize: parseStoredRange });

  const load = useCallback(async (p: number) => {
    if (!canRead) { setLoading(false); return; }
    setLoading(true);
    setError('');
    try {
      const resp = await getAuditLog({
        ...(emailFilter ? { userId: emailFilter } : {}),
        ...(actionFilter ? { action: actionFilter } : {}),
        ...(resultFilter !== 'all' ? { result: resultFilter } : {}),
        ...(withChanges ? { withChanges: true } : {}),
        ...(dateRange.from ? { from: dateRange.from } : {}),
        ...(dateRange.to ? { to: dateRange.to } : {}),
        page: p,
        pageSize: PAGE_SIZE,
      });
      setEntries(resp.entries);
      setPagination(resp.pagination);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('audit.errors.loadFailed'));
    } finally {
      setLoading(false);
    }
   
  }, [canRead, emailFilter, actionFilter, dateRange, resultFilter, withChanges]);

  // Reset to page 1 when filters change
  useEffect(() => { setPage(1); }, [emailFilter, actionFilter, dateRange, resultFilter, withChanges]);

  useEffect(() => { void load(page); }, [load, page]);

  function handleSearch() { setPage(1); void load(1); }

  if (!canRead) {
    return <div className="empty-state"><ShieldOff size={40} /><p>{t('audit.noPermission')}</p></div>;
  }

  return (
    <>
      {/* Filter bar */}
      <div className="card" style={{ padding: '14px 18px', marginBottom: 20, position: 'relative', zIndex: 10 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-end' }}>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <FilterLabel>{t('audit.filters.period')}</FilterLabel>
            <DateRangePicker value={dateRange} onChange={setDateRange} />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 180 }}>
            <FilterLabel>{t('audit.filters.user')}</FilterLabel>
            <input
              className="form-input"
              placeholder={t('audit.filters.userPlaceholder')}
              value={emailFilter}
              onChange={e => setEmail(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleSearch()}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 180 }}>
            <FilterLabel>{t('audit.filters.action')}</FilterLabel>
            <input
              className="form-input"
              placeholder={t('audit.filters.actionPlaceholder')}
              value={actionFilter}
              onChange={e => setAction(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleSearch()}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <FilterLabel>{t('audit.filters.result')}</FilterLabel>
            <div style={{ display: 'flex', gap: 4 }}>
              {(['all', 'success', 'forbidden', 'error'] as const).map(r => (
                <button
                  key={r}
                  className={`btn btn-sm ${resultFilter === r ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setResult(r)}
                >
                  {t(`audit.filters.results.${r}`)}
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <FilterLabel>&nbsp;</FilterLabel>
            <Checkbox checked={withChanges} onChange={setWithChanges} label={t('audit.filters.withChanges')} testId="audit-filter-with-changes" />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <FilterLabel>&nbsp;</FilterLabel>
            <button className="btn btn-sm btn-secondary" onClick={() => handleSearch()} disabled={loading}>
              <RefreshCw size={13} /> {t('audit.filters.refresh')}
            </button>
          </div>

        </div>
      </div>

      {error && <div className="form-error" style={{ marginBottom: 16 }}>{error}</div>}

      {loading ? (
        <div className="loading-center"><div className="spinner" /></div>
      ) : entries.length === 0 ? (
        <EmptyState icon={<ScrollText size={40} />} title={t('audit.empty')} />
      ) : (
        <>
          <div className="table-wrap" style={{ overflowX: 'auto' }}>
            <table className="table-compact">
              <thead>
                <tr>
                  {[
                    t('audit.columns.timestamp'), t('audit.columns.user'), t('audit.columns.action'),
                    t('audit.columns.endpoint'), t('audit.columns.result'), t('audit.columns.details'),
                  ].map(h => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {entries.map(e => (
                  <tr key={e.id} data-testid="audit-row" {...rowLink(`/dashboard/settings/audit/${e.id}`)}>
                    <td>{fmt(e.timestamp)}</td>
                    <td>{e.email || e.userId}</td>
                    <td><code className="mono">{e.action}</code></td>
                    <td>{e.endpoint}</td>
                    <td><span style={{ color: RESULT_COLOR[e.result], fontWeight: 600 }}>{e.result}</span></td>
                    <td style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={entrySummary(e, t)}>{entrySummary(e, t)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <Pagination page={page} totalPages={pagination.totalPages} onPage={setPage} total={t('audit.pagination.total', { count: pagination.totalRecords })} />
        </>
      )}
    </>
  );
}
