import { useTranslation } from 'react-i18next';
import { useAuth } from '../AuthContext';
import { SectionTabs } from './SectionTabs';

export const ROUTERS_URL = '/dashboard/routers';
export const PROFILES_URL = '/dashboard/routers/profiles';

/** Top-level tabs of the Router section: the routers themselves and the profiles they use. */
export function RouterSectionTabs() {
  const { t } = useTranslation();
  const { can } = useAuth();
  return (
    <SectionTabs
      label={t('app.nav.routers')}
      tabs={[
        { to: ROUTERS_URL, end: true, label: t('app.nav.routers') },
        ...(can('profiles:read') ? [{ to: PROFILES_URL, label: t('app.nav.profiles') }] : []),
      ]}
    />
  );
}
