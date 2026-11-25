import type { CSSProperties } from 'react';

export interface PageTab { id: string; label: string; count?: number }

/** Tabs under a page header (Profiles, MCP Gateway): one look, `aria-pressed` on the active one. */
export function PageTabs({ tabs, active, onChange }: { tabs: PageTab[]; active: string; onChange: (id: string) => void }) {
  const style = (id: string): CSSProperties => ({
    padding: '0 4px 12px',
    fontSize: '0.9rem', fontWeight: 500, background: 'none', border: 'none', cursor: 'pointer',
    color: active === id ? 'var(--primary)' : 'var(--text-secondary)',
    borderBottom: active === id ? '2px solid var(--primary)' : '2px solid transparent',
    transition: 'color 0.15s',
    marginBottom: -1,
  });
  return (
    <div style={{ display: 'flex', gap: 24, borderBottom: '1px solid var(--border)', marginTop: 12 }}>
      {tabs.map(tab => (
        <button key={tab.id} type="button" style={style(tab.id)} onClick={() => onChange(tab.id)} aria-pressed={active === tab.id}>
          {tab.label}
          {tab.count !== undefined && <span style={{ marginLeft: 6, color: 'var(--text-muted)', fontSize: '0.8rem' }}>{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}
