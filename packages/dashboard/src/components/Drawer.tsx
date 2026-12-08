import { useEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

interface Props {
  /** Accessible name of the panel. */
  label: string;
  title: ReactNode;
  /** Close button, Escape and a click on the backdrop. */
  onClose: () => void;
  footer?: ReactNode;
  /** Wide panel for content that reads like a page (the call detail in Usage). */
  wide?: boolean;
  children: ReactNode;
}

/**
 * Side panel over the page (ROUT-991): the page behind stays mounted, so its scroll, filters and list page are
 * kept. Read-only detail only: editing never happens in a side panel (DESIGN.md, Structure).
 */
export function Drawer({ label, title, onClose, footer, wide, children }: Props) {
  const { t } = useTranslation();
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    // On the window, not the panel: Escape closes it even when focus went back to the page.
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) close.current(); };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  return (
    <div className="drawer-overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={wide ? 'drawer drawer-wide' : 'drawer'} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} ref={panel}
        onKeyDown={e => {
          // Keep Tab inside the panel: the page behind is covered.
          if (e.key !== 'Tab' || !panel.current) return;
          const items = panel.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
          const first = items[0], last = items[items.length - 1];
          if (!first || !last) return;
          const active = document.activeElement;
          if (e.shiftKey && (active === first || active === panel.current)) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
        }}>
        <div className="drawer-header">
          <div className="drawer-title">{title}</div>
          <button type="button" className="btn-icon" onClick={onClose} aria-label={t('common.closePanel')} title={t('common.closePanel')}><X size={16} /></button>
        </div>
        <div className="drawer-body">{children}</div>
        {footer && <div className="drawer-footer">{footer}</div>}
      </div>
    </div>
  );
}
