import { useTranslation } from 'react-i18next';
import type { RouterRoutingWarning } from '@routerly/shared';
import { useProviderLabels } from '../hooks/useProviderLabels';

const TEXT: Record<string, (w: RouterRoutingWarning) => string> = {
  routing_model_shares_subscription: (w) => (w as { source?: string }).source === 'call-config' ? 'sharesCall' : 'sharesLlm',
  routing_model_no_reserve: (w) => (w as { reserves?: string }).reserves === 'same_connection' ? 'noReserveSame' : 'noReserveNone',
  targets_single_subscription: () => 'single',
  quota_throttle_no_effect: () => 'throttleLastResort',
};

function Ids({ label, ids }: { label: string; ids: string[] }) {
  if (!ids.length) return null;
  return <span style={{ overflowWrap: 'anywhere' }}>{label}: {ids.map((id, n) => <span key={id}>{n > 0 && ', '}<bdi>{id}</bdi></span>)}</span>;
}

/** Advice about the saved routing set-up, as the API derived it (ROUT-1112): shown, never recomputed or applied. */
export function RoutingWarnings({ warnings, profileAssigned }: { warnings?: RouterRoutingWarning[] | undefined; profileAssigned: boolean }) {
  const { t } = useTranslation();
  const providerLabel = useProviderLabels();
  if (!warnings?.length) return null;
  return (
    <div style={{ display: 'grid', gap: 8, marginBottom: 16 }} data-testid="routing-warnings">
      {warnings.map((w, i) => {
        const key = TEXT[w.code]?.(w);
        if (!key) return null; // a code from a newer service: say nothing rather than guess
        const ids = 'targetModelIds' in w ? w.targetModelIds : 'modelId' in w ? [w.modelId] : [];
        return (
          <div key={`${w.code}-${i}`} className="notice-warning" role="status" data-testid="routing-warning" style={{ flexDirection: 'column' }}>
            <strong>{t('routers.routing.warnings.title')}</strong>
            <span>{t(`routers.routing.warnings.${key}`, { provider: providerLabel(w.providerId), switch: t('routers.general.form.quotaLastResort') })}</span>
            <Ids label={t('routers.routing.warnings.models')} ids={ids} />
            <Ids label={t('routers.routing.warnings.suggested')} ids={w.suggestedModelIds ?? []} />
            {profileAssigned && w.code !== 'quota_throttle_no_effect' && <span>{t('routers.routing.warnings.profile')}</span>}
          </div>
        );
      })}
    </div>
  );
}
