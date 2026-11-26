import { useTranslation } from 'react-i18next';
import { fmtLimit } from './LimitRowsEditor';
import type { Limit } from '../api';

/** Cost is money (never the raw float of the usage log); counts are grouped numbers. */
export function fmtUsed(metric: string, n: number): string {
  return metric === 'cost'
    ? `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`
    : n.toLocaleString();
}

/**
 * Configured limits with their consumption, one line each: the limit, what is used, a badge when it is reached.
 * `usage` is what the service computed (same order as `limits`); nothing is recomputed here.
 * Used by Spend groups and by the secrets of an MCP gateway.
 */
export function LimitUsageList({ limits, usage, empty, showReset }: {
  limits: Limit[] | undefined;
  usage: { current: number; remaining: number; resetsAt?: string }[] | undefined;
  empty: string;
  showReset?: boolean;
}) {
  const { t } = useTranslation();
  if (!limits?.length) return <span style={{ color: 'var(--text-muted)' }}>{empty}</span>;
  return (
    <>
      {limits.map((l, i) => {
        const u = usage?.[i];
        return (
          <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span>{fmtLimit(t, l)}</span>
            {u && <span style={{ color: 'var(--text-muted)' }}>{t('common.limitRows.used', { used: fmtUsed(l.metric, u.current) })}</span>}
            {u && u.remaining <= 0 && <span className="badge badge-error">{t('common.limitRows.reached')}</span>}
            {showReset && u?.resetsAt && <span style={{ color: 'var(--text-muted)' }}>{t('common.limitRows.resets', { date: new Date(u.resetsAt).toLocaleString() })}</span>}
          </div>
        );
      })}
    </>
  );
}
