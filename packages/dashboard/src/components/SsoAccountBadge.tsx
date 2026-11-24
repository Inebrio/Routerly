import { useTranslation } from 'react-i18next';
import { isSsoAccount, isSsoPlaceholderEmail, ssoProviderIdOf } from '@routerly/shared';
import type { SsoProviderView } from '@routerly/shared';
import type { User } from '../api';

/** "SSO" badge of an account: the name of its sign-in system, "(disattivato)" when switched off, a clear text when the system was deleted. Null for local accounts. */
export function SsoAccountBadge({ user, providers }: { user: Pick<User, 'source' | 'ssoProviderId'>; providers: SsoProviderView[] | null }) {
  const { t } = useTranslation();
  if (!isSsoAccount(user)) return null;
  const id = ssoProviderIdOf(user);
  const p = providers?.find(x => x.id === id);
  // `providers` is null when the viewer cannot read the settings: the id is all we know.
  const gone = providers !== null && !p;
  const name = p?.label ?? id ?? 'SSO';
  const text = gone ? t('users.ssoProviderDeleted') : p && !p.enabled ? `${name} ${t('users.ssoProviderOff')}` : name;
  return <span className={`badge ${gone ? 'badge-error' : 'badge-ollama'}`} style={{ marginLeft: 8 }} title={t('users.ssoBadgeHint')}>SSO · {text}</span>;
}

export const displayEmail = (email: string, t: (k: string) => string) => (isSsoPlaceholderEmail(email) ? t('users.noEmail') : email);
