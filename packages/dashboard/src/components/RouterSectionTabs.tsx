import { useTranslation } from 'react-i18next';
import { NavLink } from 'react-router-dom';
import { useAuth } from '../AuthContext';

export const ROUTERS_URL = '/dashboard/routers';
export const PROFILES_URL = '/dashboard/routers/profiles';

/** Top-level tabs of the Router section: the routers themselves and the profiles they use. */
export function RouterSectionTabs() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const tabs = [
    { to: ROUTERS_URL, end: true, label: t('app.nav.routers') },
    ...(can('profiles:read') ? [{ to: PROFILES_URL, end: false, label: t('app.nav.profiles') }] : []),
  ];
  return (
    <div style={{ display: 'flex', gap: 24, borderBottom: '1px solid var(--border)', marginTop: 12 }} role="tablist" aria-label={t('app.nav.routers')}>
      {tabs.map(tab => (
        <NavLink
          key={tab.to}
          to={tab.to}
          end={tab.end}
          role="tab"
          style={({ isActive }) => ({
            padding: '0 4px 12px', fontSize: '1rem', fontWeight: 600, textDecoration: 'none', marginBottom: -1,
            color: isActive ? 'var(--primary)' : 'var(--text-secondary)',
            borderBottom: isActive ? '2px solid var(--primary)' : '2px solid transparent',
          })}
        >
          {tab.label}
        </NavLink>
      ))}
    </div>
  );
}
