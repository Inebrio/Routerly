import { useTranslation } from 'react-i18next';
import type { RouterEffectiveRouting, RoutingPolicy } from '@routerly/shared';

/** Settings of a policy as `key: value` pairs; objects are shown compact. Free-form on purpose: the shape depends on the policy type. */
function settings(config: unknown): string {
  if (!config || typeof config !== 'object') return '';
  return Object.entries(config as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' · ');
}

/**
 * The routing policies in force, with translated names. `compact` is a wrapping row of chips
 * (lists); otherwise one line per policy with its settings (router pages). Disabled policies say
 * so in words, not only in style (DESIGN 10). One component for every surface (ROUT-685).
 */
export function EffectivePolicies({ policies, compact = false, testId }: { policies: RoutingPolicy[]; compact?: boolean; testId?: string }) {
  const { t } = useTranslation();
  const name = (p: RoutingPolicy) => t(`common.routingPolicies.labels.${p.type}`, { defaultValue: p.type });
  if (policies.length === 0) return <span className="text-muted">{t('routers.effective.noPolicies')}</span>;
  if (compact) {
    return (
      <div className="effective-policies effective-policies--compact" data-testid={testId}>
        {policies.map((p, i) => (
          <span key={`${p.type}-${i}`} className={`badge effective-policy${p.enabled ? '' : ' effective-policy--off'}`}>
            {name(p)}{p.enabled ? '' : ` · ${t('common.routingPolicies.disabledBadge')}`}
          </span>
        ))}
      </div>
    );
  }
  return (
    <ul className="effective-policies" data-testid={testId}>
      {policies.map((p, i) => (
        <li key={`${p.type}-${i}`} className={p.enabled ? undefined : 'effective-policy--off'}>
          <strong>{name(p)}</strong>{p.enabled ? '' : ` · ${t('common.routingPolicies.disabledBadge')}`}
          {settings(p.config) && <span className="effective-policy__settings">{settings(p.config)}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Which routing and optimizer profile a router uses, and a notice when a bound profile no longer exists. */
export function EffectiveProfiles({ eff, className }: { eff: RouterEffectiveRouting; className?: string }) {
  const { t } = useTranslation();
  const ref = (r: NonNullable<RouterEffectiveRouting['routingProfile']>) => `${r.label} (v${r.version})`;
  const rows: { key: string; label: string; value: string; warn?: boolean }[] = [];
  if (eff.routingProfile) rows.push({ key: 'r', label: t('routers.effective.routingProfile'), value: ref(eff.routingProfile) });
  else if (eff.unresolvedProfileId) rows.push({ key: 'ru', label: t('routers.effective.routingProfile'), value: t('routers.effective.unresolved', { id: eff.unresolvedProfileId }), warn: true });
  if (eff.optimizerProfile) rows.push({ key: 'o', label: t('routers.effective.optimizerProfile'), value: ref(eff.optimizerProfile) });
  else if (eff.unresolvedOptimizerProfileId) rows.push({ key: 'ou', label: t('routers.effective.optimizerProfile'), value: t('routers.effective.unresolved', { id: eff.unresolvedOptimizerProfileId }), warn: true });
  if (rows.length === 0) return null;
  return (
    <div className={`effective-profiles ${className ?? ''}`.trim()} data-testid="effective-profiles">
      {rows.map(r => (
        <span key={r.key}><span className="text-muted">{r.label}: </span><span className={r.warn ? 'effective-policy--warn' : undefined}>{r.value}</span></span>
      ))}
    </div>
  );
}
