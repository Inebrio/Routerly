import { NavLink } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../AuthContext.js';

/** Usage and its request timeline are two views of the same calls: one menu entry, two tabs. */
export function UsageTabs() {
  const { t } = useTranslation();
  const { can } = useAuth();
  if (!can('report:read')) return null;
  const tabs = [
    { to: '/dashboard/usage', end: true, label: t('usage.tabs.usage') },
    { to: '/dashboard/usage/timeline', end: false, label: t('usage.tabs.timeline') },
  ];
  return (
    <nav aria-label={t('usage.tabs.label')} style={{ display: 'flex', gap: 20, borderBottom: '1px solid var(--border)', padding: '0 32px' }}>
      {tabs.map(tab => (
        <NavLink
          key={tab.to}
          to={tab.to}
          end={tab.end}
          style={({ isActive }) => ({
            padding: '10px 4px', fontSize: '0.9rem', textDecoration: 'none',
            color: isActive ? 'var(--accent)' : 'var(--text-secondary)',
            borderBottom: `2px solid ${isActive ? 'var(--accent)' : 'transparent'}`, marginBottom: -1,
          })}
        >
          {tab.label}
        </NavLink>
      ))}
    </nav>
  );
}
