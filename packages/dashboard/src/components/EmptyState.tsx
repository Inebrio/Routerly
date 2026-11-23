import type { ReactNode } from 'react';

/**
 * A designed empty state (ROUT-863): what this place shows, why it is empty and the
 * next step as a direct action. Actions are visible buttons or links (`btn`), the
 * primary one first. Built on the shared `.empty-state` surface.
 */
export function EmptyState({ icon, title, description, actions }: {
  icon: ReactNode;
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="empty-state" data-testid="empty-state">
      {icon}
      <h3 className="empty-state-title">{title}</h3>
      {description && <p className="empty-state-desc">{description}</p>}
      {actions && <div className="empty-state-actions">{actions}</div>}
    </div>
  );
}
