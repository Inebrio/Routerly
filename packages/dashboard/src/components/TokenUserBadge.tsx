import { UserRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** The user a token is assigned to, next to its snippet in the token lists; nothing for an unassigned token. */
export function TokenUserBadge({ userId, names }: { userId?: string | undefined; names: Record<string, string> }) {
  const { t } = useTranslation();
  if (!userId) return null;
  return (
    <span title={t('tokenUser.label')} style={{
      display: 'flex', alignItems: 'center', gap: 4, background: 'var(--surface-active)', border: '1px solid var(--border)',
      padding: '2px 10px', borderRadius: 12, fontSize: '0.75rem', color: 'var(--text-secondary)',
    }}>
      <UserRound size={12} /> {names[userId] ?? userId.slice(0, 8)}
    </span>
  );
}
