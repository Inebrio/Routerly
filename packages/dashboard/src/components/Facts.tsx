import type { ReactNode } from 'react';
import { Info } from 'lucide-react';

/** One fact: label, value, an optional hint (how the figure is measured, never what it is) and an optional anchor the label links to. */
export type FactItem = [label: string, value: ReactNode, hint?: string | undefined, href?: string | undefined];

/** label + value pairs on one flowing line (events of a trace, origin of a command line sign-in, the sections of a call). */
export function Facts({ items }: { items: FactItem[] }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px' }}>
      {items.map(([label, value, hint, href]) => (
        <span key={label} data-fact style={{ fontSize: '0.78rem', color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>
          <span data-fact-label>{href ? <a href={href}>{label}</a> : label}</span>
          {hint && (
            <span tabIndex={0} role="img" title={hint} aria-label={hint} style={{ display: 'inline-flex', verticalAlign: 'middle', margin: '0 2px 0 4px' }}>
              <Info size={12} aria-hidden />
            </span>
          )}{' '}
          <span style={{ color: 'var(--text-primary)', fontWeight: 600, fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }}>{value}</span>
        </span>
      ))}
    </div>
  );
}
