import { useTranslation } from 'react-i18next';
import type { ProviderReadStatus, QuotaWindowStatus } from '@routerly/shared';
import { QuotaWindowBars } from './QuotaWindowBars';

type OwnQuota = { windows?: QuotaWindowStatus[] | undefined; providerRead?: ProviderReadStatus | undefined };

/** A connection with something to show as quota: a window that is not a per-minute rate limit, or the provider read on. */
export const hasQuota = ({ windows, providerRead }: OwnQuota): boolean =>
  !!windows?.some(w => w.kind !== 'rolling') || ['ok', 'stale', 'unavailable'].includes(providerRead?.state ?? '');

/** Quota windows of a connection in one block, with the state of the provider read when it is not simply fine. */
export function ConnectionQuotaSummary({ windows = [], providerRead: read, href }: OwnQuota & { href: string }) {
  const { t } = useTranslation();
  // A provider with no reader has nothing to turn on; «off» and «no endpoint» only matter when there is nothing to show.
  const state = read && (read.state === 'disabled' && !read.supported ? 'unsupported' : read.state);
  const note = state && state !== 'ok' && (windows.length === 0 || state === 'stale' || state === 'unavailable') ? state : null;
  const error = read && state !== 'disabled' && state !== 'unsupported' ? read.errorCategory : null;
  const words = [
    windows.length === 0 ? t('connections.quota.noReading') : null,
    note ? t(`connections.quota.short.${note}`) : null,
    error ? t(`connections.quota.read.error.${error}`) : null,
  ].filter(Boolean).join(' · ');
  return (
    <>
      <QuotaWindowBars compact windows={windows} moreHref={href} />
      {words && <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{words}</div>}
    </>
  );
}
