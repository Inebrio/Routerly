import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

/** `label` is the tooltip; `name` the accessible name when the row needs to be named ("Test gpt-4o"). */
interface Common { icon: ReactNode; label: string; name?: string | undefined; danger?: boolean }

/** Icon-only row action: tooltip and accessible name come from `label`. A link when `to` is given, else a button. */
export function RowAction(props: Common & ({ to: string } | { onClick: () => void; disabled?: boolean | undefined })) {
  const cls = `btn-icon${props.danger ? ' danger' : ''}`;
  if ('to' in props) return <Link to={props.to} className={cls} title={props.label} aria-label={props.name ?? props.label}>{props.icon}</Link>;
  return <button type="button" className={cls} disabled={props.disabled} onClick={props.onClick} title={props.label} aria-label={props.name ?? props.label}>{props.icon}</button>;
}
