import type { ReactNode } from 'react';

/** label + value pairs on one flowing line (events of a trace, origin of a command line sign-in). */
export function Facts({ items }: { items: Array<[string, ReactNode]> }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px' }}>
      {items.map(([label, value]) => (
        <span key={label} style={{ fontSize: '0.78rem', color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>
          {label} <span style={{ color: 'var(--text-primary)', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{value}</span>
        </span>
      ))}
    </div>
  );
}
