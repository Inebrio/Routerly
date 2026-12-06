import { useTranslation } from 'react-i18next';
import type { AuxiliaryKind } from '@routerly/shared';

/** Marks an accessory request (ROUT-1110): its kind, with the meaning of "accessory" as the tooltip. */
export function AuxiliaryBadge({ kind }: { kind: AuxiliaryKind }) {
  const { t } = useTranslation();
  return (
    <span className="badge badge-neutral" data-testid="auxiliary-badge" title={t('usage.auxiliary.badgeHint')}>
      {t('usage.auxiliary.badge', { kind: t(`usage.auxiliary.kinds.${kind}`) })}
    </span>
  );
}
