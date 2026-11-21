import type { ReactNode } from 'react';

/** One policy of a router tab: state checkbox, title, one line on what it does, own settings below. Shared by Compactor and Rewrite. */
export function PolicyRow({ testId, ariaLabel, enabled, onToggle, disabled, title, badge, description, children }: {
  testId?: string;
  ariaLabel: string;
  enabled: boolean;
  onToggle: () => void;
  disabled?: boolean;
  title: string;
  badge?: ReactNode;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div data-testid={testId} style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
      <input
        type="checkbox"
        aria-label={ariaLabel}
        checked={enabled}
        disabled={disabled}
        onChange={onToggle}
        style={{ width: 15, height: 15, marginTop: 2, accentColor: 'var(--primary)' }}
      />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: '0.9rem', fontWeight: 600 }}>{title}</span>
          {badge}
        </div>
        <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 2, lineHeight: 1.45 }}>{description}</div>
        {children}
      </div>
    </div>
  );
}
