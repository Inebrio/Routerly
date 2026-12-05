import { useTranslation } from 'react-i18next';

export interface PaginationProps {
  page: number;
  totalPages: number;
  onPage: (page: number) => void;
  /** Already-translated total, e.g. "42 requests"; omitted when the caller has none. */
  total?: string;
}

/** Previous / Next with "Page X of Y". Renders nothing when everything fits on one page. */
export function Pagination({ page, totalPages, onPage, total }: PaginationProps) {
  const { t } = useTranslation();
  if (totalPages <= 1) return null;
  return (
    <div data-testid="pagination" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap', gap: 12, marginTop: 16, padding: '10px 0' }}>
      <button type="button" className="btn btn-sm btn-secondary" disabled={page <= 1} onClick={() => onPage(Math.max(1, page - 1))}>{t('common.pagination.previous')}</button>
      <span style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
        {t('common.pagination.pageOf', { page, totalPages })}
        {/* Isolated: in right-to-left the digits of the total would join those of the page count. */}
        {total && <bdi style={{ color: 'var(--text-muted)', marginInlineStart: 8 }}>{total}</bdi>}
      </span>
      <button type="button" className="btn btn-sm btn-secondary" disabled={page >= totalPages} onClick={() => onPage(page + 1)}>{t('common.pagination.next')}</button>
    </div>
  );
}
