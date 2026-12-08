import { useTranslation } from 'react-i18next';
import { useAuth } from '../AuthContext';
import { SectionTabs } from './SectionTabs';
import { useExperimentsEnabled } from '../hooks/useExperimentsEnabled';

export const ROUTERS_URL = '/dashboard/routers';
export const PROFILES_URL = '/dashboard/routers/profiles';
export const EXPERIMENTS_URL = '/dashboard/routers/experiments';

/**
 * Top-level tabs of the Router section: the routers themselves, the profiles they
 * use, and the experiments that split traffic between them (ROUT-1024).
 */
export function RouterSectionTabs() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const experimentsEnabled = useExperimentsEnabled();
  return (
    <SectionTabs
      label={t('app.nav.routers')}
      tabs={[
        { to: ROUTERS_URL, end: true, label: t('app.nav.routers') },
        ...(can('profiles:read') ? [{ to: PROFILES_URL, label: t('app.nav.profiles') }] : []),
        // Hidden while the module is off (403) or unresolved, as the menu entry was.
        ...(experimentsEnabled ? [{ to: EXPERIMENTS_URL, label: t('app.nav.experiments') }] : []),
      ]}
    />
  );
}
