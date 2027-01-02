import { useTranslation } from 'react-i18next';
import { formatCallCost } from '../utils/traceUtils';

interface Props {
  /** Amount in USD: a number, null (cost unknown) or undefined (nothing to show). */
  usd: number | null | undefined;
  /** 'subscription' when the call is included in a subscription; absent means pay per use (no default, L12). */
  billing?: 'subscription' | undefined;
  /** Subscription calls inside a total that also has a paid part. */
  subscriptionCalls?: number | undefined;
  /** Every call of a total is on a subscription. */
  subscriptionOnly?: boolean | undefined;
  /** Calls left out of a partial total because their cost is unknown (RLY-776): shown as « (+N n/d)» after the amount. */
  excludedCalls?: number | undefined;
  format?: (usd: number | null) => string;
}

/**
 * A cost: the amount, a muted n/d for a cost that is unknown, or the subscription label instead of a false $0.
 * An amount that leaves calls out says how many (RLY-776).
 */
export function CostValue({ usd, billing, subscriptionCalls = 0, subscriptionOnly = false, excludedCalls = 0, format = formatCallCost }: Props) {
  const { t } = useTranslation();
  if (usd === undefined) return null;
  if (billing === 'subscription' || subscriptionOnly) {
    return <span className="text-muted" title={t('common.cost.subscriptionHint')}>{t('common.cost.subscription')}</span>;
  }
  if (usd === null) return <span className="text-muted" title={t('timeline.list.unknownCost')}>{t('usage.record.sections.tokensUnknown')}</span>;
  const excluded = excludedCalls > 0 ? ` (+${excludedCalls} ${t('usage.record.sections.tokensUnknown')})` : '';
  if (subscriptionCalls > 0) {
    return <>
      <span title={t('common.cost.subscriptionCalls', { count: subscriptionCalls })}>{format(usd)} {t('common.cost.plusSubscription')}</span>{excluded}
    </>;
  }
  return <>{format(usd)}{excluded}</>;
}
