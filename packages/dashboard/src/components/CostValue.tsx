import { useTranslation } from 'react-i18next';
import { formatCallCost } from '../utils/traceUtils';

interface Props {
  /** Amount in USD: a number, null (price not tracked) or undefined (nothing to show). */
  usd: number | null | undefined;
  /** 'subscription' when the call is included in a subscription; absent means pay per use (no default, L12). */
  billing?: 'subscription' | undefined;
  /** Subscription calls inside a total that also has a paid part. */
  subscriptionCalls?: number | undefined;
  /** Every call of a total is on a subscription. */
  subscriptionOnly?: boolean | undefined;
  format?: (usd: number | null) => string;
}

/** A cost: the amount, a muted dash for a price not tracked, or the subscription label instead of a false $0. */
export function CostValue({ usd, billing, subscriptionCalls = 0, subscriptionOnly = false, format = formatCallCost }: Props) {
  const { t } = useTranslation();
  if (usd === undefined) return null;
  if (billing === 'subscription' || subscriptionOnly) {
    return <span className="text-muted" title={t('common.cost.subscriptionHint')}>{t('common.cost.subscription')}</span>;
  }
  if (usd === null) return <span className="text-muted" title={t('models.table.untrackedHint')}>—</span>;
  if (subscriptionCalls > 0) {
    return <span title={t('common.cost.subscriptionCalls', { count: subscriptionCalls })}>{format(usd)} {t('common.cost.plusSubscription')}</span>;
  }
  return <>{format(usd)}</>;
}
