import { NavLink } from 'react-router-dom';

export interface SectionTab { to: string; label: string; end?: boolean }

/** Top-level tabs of a sidebar section (Router, Provider): each tab is a URL, so links and reloads keep it. */
export function SectionTabs({ tabs, label }: { tabs: SectionTab[]; label: string }) {
  return (
    <div style={{ display: 'flex', gap: 24, borderBottom: '1px solid var(--border)', marginTop: 12 }} role="tablist" aria-label={label}>
      {tabs.map(tab => (
        <NavLink
          key={tab.to}
          to={tab.to}
          end={tab.end ?? false}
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
