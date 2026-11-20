import { useEffect, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';

export interface ActionMenuItem {
  key: string;
  label: string;
  onSelect: () => void;
  icon?: React.ReactNode;
  danger?: boolean;
  disabled?: boolean;
  /** Why the item is disabled (shown as tooltip). */
  title?: string | undefined;
}

/** Row menu (⋯): one button instead of a row of icons; keyboard: arrows, Home/End, Esc, Tab closes. */
export function ActionMenu({ items, ariaLabel }: { items: ActionMenuItem[]; ariaLabel: string }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', away);
    root.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); button.current?.focus(); return; }
    if (e.key === 'Tab') { setOpen(false); return; }
    const els = [...(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    const i = els.indexOf(document.activeElement as HTMLElement);
    const to = e.key === 'ArrowDown' ? (i + 1) % els.length : e.key === 'ArrowUp' ? (i - 1 + els.length) % els.length
      : e.key === 'Home' ? 0 : e.key === 'End' ? els.length - 1 : -1;
    if (to >= 0 && els.length) { e.preventDefault(); els[to]?.focus(); }
  }

  if (items.length === 0) return null;
  return (
    <span className="action-menu" ref={root} onClick={e => e.stopPropagation()} onKeyDown={onKeyDown}>
      <button ref={button} type="button" className="btn-icon" aria-haspopup="menu" aria-expanded={open}
        aria-label={ariaLabel} title={ariaLabel} onClick={() => setOpen(o => !o)}>
        <MoreHorizontal size={16} />
      </button>
      {open && (
        <div className="action-menu-list" role="menu" aria-label={ariaLabel}>
          {items.map(it => (
            <button key={it.key} type="button" role="menuitem" disabled={it.disabled} title={it.title}
              className={`action-menu-item${it.danger ? ' danger' : ''}`}
              onClick={() => { setOpen(false); button.current?.focus(); it.onSelect(); }}>
              {it.icon}{it.label}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
