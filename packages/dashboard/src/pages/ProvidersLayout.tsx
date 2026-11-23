import { NavLink, Outlet } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../AuthContext';

/**
 * "Provider" section: the Connections and Models tabs. The tab IS the URL
 * (/dashboard/connections, /dashboard/models), so links, reloads and the
 * query strings of both pages keep working. Same look as SettingsPage tabs.
 */
export function ProvidersLayout() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const tabs = [
    ...(can('connections:read') ? [{ to: '/dashboard/connections', label: t('app.nav.connections') }] : []),
    { to: '/dashboard/models', label: t('app.nav.models') },
  ];
  return (
    <>
      <div className="page-header" style={{ paddingBottom: 0 }}>
        <h1>{t('app.nav.providers')}</h1>
        <div role="tablist" style={{ display: 'flex', gap: 24, borderBottom: '1px solid var(--border)', marginTop: 16 }}>
          {tabs.map(tab => (
            <NavLink
              key={tab.to}
              to={tab.to}
              role="tab"
              style={({ isActive }) => ({
                padding: '0 4px 12px', display: 'flex', alignItems: 'center', fontSize: '0.9rem', fontWeight: 500,
                color: isActive ? 'var(--accent)' : 'var(--text-secondary)',
                borderBottom: isActive ? '2px solid var(--accent)' : '2px solid transparent',
                textDecoration: 'none', transition: 'all 0.2s', marginBottom: -1,
              })}
            >
              {tab.label}
            </NavLink>
          ))}
        </div>
      </div>
      <Outlet />
    </>
  );
}
