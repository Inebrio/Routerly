import { Outlet } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../AuthContext';
import { SectionTabs } from '../components/SectionTabs';

/**
 * "Provider" section: the Connections and Models tabs. The tab IS the URL
 * (/dashboard/connections, /dashboard/models), so links, reloads and the
 * query strings of both pages keep working. Same tabs as the Router section.
 */
export function ProvidersLayout() {
  const { t } = useTranslation();
  const { can } = useAuth();
  return (
    <>
      <div className="page-header" style={{ paddingBottom: 0 }}>
        <h1>{t('app.nav.providers')}</h1>
        <SectionTabs
          label={t('app.nav.providers')}
          tabs={[
            ...(can('connections:read') ? [{ to: '/dashboard/connections', end: true, label: t('app.nav.connections') }] : []),
            { to: '/dashboard/models', end: true, label: t('app.nav.models') },
          ]}
        />
      </div>
      <Outlet />
    </>
  );
}
