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
      <div className={wide ? 'drawer drawer-wide' : 'drawer'} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} ref={panel}>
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
