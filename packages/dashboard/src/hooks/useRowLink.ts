import type { KeyboardEvent, MouseEvent } from 'react';
import { useNavigate } from 'react-router-dom';

/** Props for a clickable table row: click and Enter open `href`; the row's own links, buttons and inputs keep their action. */
export function useRowLink() {
  const navigate = useNavigate();
  const own = (e: { target: EventTarget }) => !!(e.target as HTMLElement).closest('a,button,input,label,select,textarea');
  return (href: string | undefined) => (href ? {
    className: 'row-link', tabIndex: 0,
    onClick: (e: MouseEvent) => { if (!own(e)) navigate(href); },
    onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter' && e.target === e.currentTarget) navigate(href); },
  } : {});
}
