import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { CACHE_PRICE_ANCHOR } from './RouterCacheLimits';

/** One line about what the cache protection of a router holds back, with the link to the setting (ROUT-1071). */
export function CacheProtectionNotice({ routerId, testId, children }: { routerId: string; testId: string; children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <p className="notice-info" role="note" data-testid={testId}>
      {children}{' '}
      <Link to={`/dashboard/routers/${routerId}/general#${CACHE_PRICE_ANCHOR}`}>{t('common.cacheProtection.settingsLink')}</Link>
    </p>
  );
}
