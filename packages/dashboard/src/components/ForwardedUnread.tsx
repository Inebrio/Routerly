import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

/** Why something left unread, in words. A reason written by a newer service has none: its code is shown. */
export function forwardedUnreadReason(t: TFunction, reason: string): string {
  return t(`common.forwardedUnread.reason.${reason}`, { defaultValue: reason });
}

/** Marks a call that went out without the security checks reading all of it (RLY-703). */
export function ForwardedUnreadBadge() {
  const { t } = useTranslation();
  return <span className="badge badge-warning" data-testid="forwarded-unread-badge">{t('common.forwardedUnread.badge')}</span>;
}
