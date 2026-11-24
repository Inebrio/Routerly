import { useEffect, useRef, type ReactNode } from 'react';
import { NavLink, useLocation } from 'react-router-dom';

export interface SectionTab { to: string; label: string; end?: boolean; icon?: ReactNode; disabled?: boolean | undefined; hint?: string; active?: boolean }

/**
 * Main tabs of a page (level 2 of the hierarchy: page title > tabs > sub-tabs).
 * Each tab is a URL, so links and reloads keep it. Used by the Router and Provider
 * sections and by the router detail. Strong style (`.section-tabs`, index.css);
 * the row scrolls sideways when the tabs do not fit, never clips.
 * `active` overrides NavLink matching (e.g. the bare router URL lands on Dashboard).
 */
export function SectionTabs({ tabs, label }: { tabs: SectionTab[]; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const { pathname } = useLocation();
  // The scrollbar is hidden: bring the active tab into view when the row overflows.
  useEffect(() => { ref.current?.querySelector('.section-tab.active')?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' }); }, [pathname]);
  return (
    <div className="section-tabs" role="tablist" aria-label={label} ref={ref}>
      {tabs.map(tab => tab.disabled ? (
        <span key={tab.to + tab.label} className="section-tab disabled" role="tab" aria-disabled="true" title={tab.hint}>
          {tab.icon}{tab.label}
        </span>
      ) : (
        <NavLink
          key={tab.to + tab.label}
          to={tab.to}
          end={tab.end ?? false}
          role="tab"
          className={({ isActive }) => `section-tab${(tab.active ?? isActive) ? ' active' : ''}`}
        >
          {tab.icon}{tab.label}
        </NavLink>
      ))}
    </div>
  );
}
