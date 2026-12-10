import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { RouterEffectiveRouting, RoutingPolicy } from '@routerly/shared';
import { profileLabel } from '../utils/profiles';
import { policyLabel } from './RoutingPoliciesEditor';

/**
 * Label of each policy setting the service reads (`modules/routing/policies`), in the words of the
 * policies editor: the same i18n key where the editor already has one, `settings.*` otherwise.
 */
const SETTING_LABELS: Record<string, string> = {
  routingModelId: 'routingModels',
  fallbackModelIds: 'settings.fallbackModelIds',
  embedding_model: 'embeddingModels',
  embedding_provider: 'settings.embeddingProvider',
  autoRouting: 'autoRoutingLabel',
  additionalPromptInfo: 'additionalPromptInfoLabel',
  memory: 'settings.memory',
  memoryCount: 'previousMessages',
  thinking: 'settings.thinking',
  includeReason: 'settings.includeReason',
  maxCompletionTokens: 'maxCompletionTokens',
  maxUserMessageChars: 'maxPromptChars',
  intents: 'intents',
  absolute_threshold: 'confidenceThreshold',
  ambiguity_threshold: 'ambiguityMargin',
  allowCompaction: 'context.allowCompaction',
  feasibilityRatio: 'context.feasibilityRatio',
  compactScore: 'context.compactScore',
  maxCallsPerWindow: 'maxCallsPerWindow',
  kinds: 'windowPacing.kinds',
  gain: 'windowPacing.gain',
  nearReset: 'windowPacing.nearReset',
  nearResetBoost: 'windowPacing.nearResetBoost',
  minElapsed: 'windowPacing.minElapsed',
  windowMinutes: 'settings.windowMinutes',
  bonus: 'settings.bonus',
  reservePercent: 'settings.reservePercent',
  required: 'modelPreference.requiredSetting',
  circuitBreaker: 'settings.circuitBreaker',
  halfLifeMinutes: 'settings.halfLifeMinutes',
  minSamples: 'settings.minSamples',
  pseudoCounts: 'settings.pseudoCounts',
  // `quota-throttle` policy (ROUT-1374)
  dayCap: 'quotaThrottle.dayCap',
  nightCap: 'quotaThrottle.nightCap',
  weekendCap: 'quotaThrottle.weekendCap',
  weeklyCap: 'quotaThrottle.weeklyCap',
  soft: 'quotaThrottle.soft',
  hard: 'quotaThrottle.hard',
  rateControl: 'quotaThrottle.rateControl',
  rmax: 'quotaThrottle.rmax',
  rateFloor: 'quotaThrottle.rateFloor',
  floorMargin: 'quotaThrottle.floorMargin',
  lookbackSession: 'quotaThrottle.lookbackSession',
  lookbackLong: 'quotaThrottle.lookbackLong',
  minSpan: 'quotaThrottle.minSpan',
  holdUp: 'quotaThrottle.holdUp',
  nightStart: 'quotaThrottle.nightStart',
  nightEnd: 'quotaThrottle.nightEnd',
  timezone: 'quotaThrottle.timezone',
  // `decision` policy (ROUT-894)
  mode: 'settings.mode',
  model: 'settings.model',
  timeoutMs: 'settings.timeoutMs',
  minConfidence: 'settings.minConfidence',
};

const MAX_TEXT = 80;

/** Values of the decision policy `mode` (ROUT-894, ROUT-895): the editor's words for them. */
const MODE_LABELS: Record<string, string> = {
  models: 'settings.modeModels',
  intents: 'settings.modeIntents',
};

/** Settings whose values are product words, not names the operator typed: shown as the editor shows them. */
const VALUE_LABELS: Record<string, string> = {
  kinds: 'windowPacing.kind',
};

/**
 * Settings of a policy as `Label: value`. Booleans read yes/no, lists are joined, intents show their
 * names, long text is cut. A key the product does not know is shown as stored: hiding it would hide
 * configuration that exists (DESIGN 5).
 */
function settings(config: unknown, t: TFunction): string {
  if (!config || typeof config !== 'object') return '';
  const value = (k: string, v: unknown): string => {
    if (typeof v === 'boolean') return t(`common.routingPolicies.settings.${v ? 'yes' : 'no'}`);
    if (Array.isArray(v)) {
      const word = (x: unknown) => (VALUE_LABELS[k] ? t(`common.routingPolicies.${VALUE_LABELS[k]}.${String(x)}`, { defaultValue: String(x) }) : String(x));
      return v.map(word).join(', ');
    }
    if (typeof v === 'object') return Object.keys(v as object).join(', ');
    const s = String(v);
    return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s;
  };
  return Object.entries(config as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${SETTING_LABELS[k] ? t(`common.routingPolicies.${SETTING_LABELS[k]}`) : k}: ${k === 'mode' && MODE_LABELS[String(v)] ? t(`common.routingPolicies.${MODE_LABELS[String(v)]}`) : value(k, v)}`)
    .join(' · ');
}

/**
 * The routing policies in force, with translated names. `compact` is a wrapping row of chips
 * (lists); otherwise one line per policy with its settings (router pages). Disabled policies say
 * so in words, not only in style (DESIGN 10). One component for every surface (ROUT-685).
 */
export function EffectivePolicies({ policies, compact = false, testId }: { policies: RoutingPolicy[]; compact?: boolean; testId?: string }) {
  const { t } = useTranslation();
  const name = (p: RoutingPolicy) => policyLabel(t, p.type);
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
      {policies.map((p, i) => {
        const set = settings(p.config, t);
        return (
          <li key={`${p.type}-${i}`} className={p.enabled ? undefined : 'effective-policy--off'}>
            <strong>{name(p)}</strong>{p.enabled ? '' : ` · ${t('common.routingPolicies.disabledBadge')}`}
            {set && <span className="effective-policy__settings">{set}</span>}
          </li>
        );
      })}
    </ul>
  );
}

/** Which routing and optimizer profile a router uses, and a notice when a bound profile no longer exists. */
export function EffectiveProfiles({ eff, className }: { eff: RouterEffectiveRouting; className?: string }) {
  const { t } = useTranslation();
  const ref = (r: NonNullable<RouterEffectiveRouting['routingProfile']>) => `${profileLabel(t, r)} (v${r.version})`;
  const rows: { key: string; label: string; value: string; warn?: boolean }[] = [];
  if (eff.routingProfile) rows.push({ key: 'r', label: t('routers.effective.routingProfile'), value: ref(eff.routingProfile) });
  else if (eff.unresolvedProfileId) rows.push({ key: 'ru', label: t('routers.effective.routingProfile'), value: t('routers.effective.unresolved', { id: eff.unresolvedProfileId }), warn: true });
  if (eff.optimizerProfile) rows.push({ key: 'o', label: t('routers.effective.optimizerProfile'), value: ref(eff.optimizerProfile) });
  else if (eff.unresolvedOptimizerProfileId) rows.push({ key: 'ou', label: t('routers.effective.optimizerProfile'), value: t('routers.effective.unresolved', { id: eff.unresolvedOptimizerProfileId }), warn: true });
  // What the AI routing policy really asks, read from the service (ROUT-1118), never recomputed here (ROUT-1120).
  const llm = eff.llmRouting;
  if (llm) rows.push({ key: 'l', label: t('common.routingPolicies.labels.llm'), value: `${[llm.model, ...llm.fallbackModelIds].join(' → ')}${llm.timeoutMs !== undefined ? ` · ${t('common.routingPolicies.settings.timeoutMs')}: ${llm.timeoutMs}` : ''}` });
  if (rows.length === 0) return null;
  return (
    <div className={`effective-profiles ${className ?? ''}`.trim()} data-testid="effective-profiles">
      {rows.map(r => (
        <span key={r.key}><span className="text-muted">{r.label}: </span><span className={r.warn ? 'effective-policy--warn' : undefined}>{r.value}</span></span>
      ))}
    </div>
  );
}
