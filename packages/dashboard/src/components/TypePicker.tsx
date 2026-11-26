import type { ReactNode } from 'react';

export interface TypeOption {
  key: string;
  label: string;
  description: string;
  /** Set when the type cannot be picked: the reason (and the way out) is shown in its place. */
  unavailable?: ReactNode;
}

/** The first step of a create page: pick what to create (notification channels, integrations). */
export function TypePicker({ options, onPick }: { options: TypeOption[]; onPick: (key: string) => void }) {
  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden', maxWidth: 500 }}>
      {options.map((o, i) => {
        const text = (
          <>
            <span style={{ fontSize: '0.875rem', fontWeight: 500, color: 'var(--text-primary)' }}>{o.label}</span>
            <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{o.description}</span>
          </>
        );
        const style: React.CSSProperties = {
          display: 'flex', flexDirection: 'column', width: '100%', padding: '12px 16px', background: 'none', border: 'none',
          textAlign: 'start', borderBottom: i < options.length - 1 ? '1px solid var(--border)' : 'none',
        };
        return o.unavailable
          ? <div key={o.key} style={style} aria-disabled="true">{text}<span className="badge-note">{o.unavailable}</span></div>
          : <button key={o.key} type="button" onClick={() => onPick(o.key)} style={{ ...style, cursor: 'pointer' }}>{text}</button>;
      })}
    </div>
  );
}
