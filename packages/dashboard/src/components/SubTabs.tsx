import { useRef } from 'react';
import { useTabRowScroll } from '../hooks/useTabRowScroll';

export interface SubTab<K extends string> { key: K; label: string; count?: number | undefined }

/**
 * Sub-tabs of a tab (level 3: a segmented control, smaller and quieter than
 * `SectionTabs`). State lives in the caller (query string); `count` is a discreet badge.
 */
export function SubTabs<K extends string>({ tabs, value, onChange, label }: { tabs: SubTab<K>[]; value: K; onChange: (key: K) => void; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useTabRowScroll(ref, value);
  return (
    <div className="sub-tabs" role="tablist" aria-label={label} ref={ref}>
      {tabs.map(tab => (
        <button key={tab.key} type="button" role="tab" aria-selected={value === tab.key}
          className={`sub-tab${value === tab.key ? ' active' : ''}`} onClick={() => onChange(tab.key)}>
          {tab.label}
          {tab.count !== undefined && <span className="tab-badge">{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}
