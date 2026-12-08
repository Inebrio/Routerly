import type { ReactNode } from 'react';

/**
 * A designed empty state (ROUT-863): what this place shows, why it is empty and the
 * next step as a direct action. Actions are visible buttons or links (`btn`), the
 * primary one first. Built on the shared `.empty-state` surface.
 */
export function EmptyState({ icon, title, description, note, actions, compact }: {
  icon?: ReactNode;
  title: string;
  description?: string;
  /** A secondary fact under the description, in the muted one-line note style. */
  note?: string | undefined;
  actions?: ReactNode;
  /** One-line variant inside a card or editor: no icon. */
  compact?: boolean;
}) {
  return (
    <div className={`empty-state${compact ? ' empty-state--compact' : ''}`} data-testid="empty-state">
      {!compact && icon}
      <h3 className="empty-state-title">{title}</h3>
      {description && <p className="empty-state-desc">{description}</p>}
      {note && <p className="empty-state-note">{note}</p>}
      {actions && <div className="empty-state-actions">{actions}</div>}
    </div>
  );
}
