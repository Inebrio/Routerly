import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

const FOCUSABLE = 'a[href],button:not(:disabled),input:not(:disabled):not([type="hidden"]),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])';

interface Props {
  title: string;
  /** Called for close button, Esc and click outside: the owner decides (e.g. unsaved-changes confirm). */
  onClose: () => void;
  children: React.ReactNode;
}

/** Side panel over the page: the page behind keeps its state (scroll, filters, expansion). */
export function Drawer({ title, onClose, children }: Props) {
  const { t } = useTranslation();
  const panel = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(document.activeElement);

  useEffect(() => {
    const back = opener.current as HTMLElement | null;
    panel.current?.focus();
    return () => { if (back?.isConnected) back.focus(); };
  }, []);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape') { e.stopPropagation(); onClose(); return; }
    if (e.key !== 'Tab') return;
    // Focus trap: Tab and Shift+Tab wrap inside the panel (aria-modal alone does not stop them).
    const items = [...(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) { e.preventDefault(); return; }
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panel.current)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
  }

  return (
    <div className="drawer-overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="drawer" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={panel}
        onKeyDown={onKeyDown}>
        <div className="drawer-header">
          <h2 className="drawer-title">{title}</h2>
          <button type="button" className="btn-icon" onClick={onClose} aria-label={t('connections.tree.closeDrawer')} title={t('connections.tree.closeDrawer')}><X size={16} /></button>
        </div>
        <div className="drawer-body">{children}</div>
      </div>
    </div>
  );
}
