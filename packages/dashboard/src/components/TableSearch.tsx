import { Search, X } from 'lucide-react';

/** Filter field of a list toolbar (Connections, MCP Gateway). */
export function TableSearch({ value, onChange, label, clearLabel }: { value: string; onChange: (v: string) => void; label: string; clearLabel: string }) {
  return (
    <div style={{ position: 'relative' }}>
      <Search size={14} style={{ position: 'absolute', insetInlineStart: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', pointerEvents: 'none' }} />
      <input
        type="search"
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={label}
        aria-label={label}
        style={{ paddingInlineStart: 28, paddingInlineEnd: value ? 28 : 10, height: 32, fontSize: '0.85rem', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', width: '100%', maxWidth: 280, minWidth: 0 }}
      />
      {value && (
        <button type="button" className="btn-icon" onClick={() => onChange('')} aria-label={clearLabel} style={{ position: 'absolute', insetInlineEnd: 2, top: '50%', transform: 'translateY(-50%)' }}>
          <X size={13} />
        </button>
      )}
    </div>
  );
}
