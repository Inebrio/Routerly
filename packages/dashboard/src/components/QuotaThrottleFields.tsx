import { useTranslation } from 'react-i18next';
import { QUOTA_THROTTLE_DEFAULTS, QUOTA_THROTTLE_RANGES, WINDOW_PACING_KINDS } from '@routerly/shared';
import { AdvancedSettings } from './AdvancedSettings';
import { FormField } from './FormField';
import { MultiSelect } from './MultiSelect';
import { SearchableSelect } from './SearchableSelect';
import { Toggle } from './Toggle';
import { quotaThrottleProblems } from './routingPolicyValidation';

const QT = 'common.routingPolicies.quotaThrottle';

type CapKey = 'dayCap' | 'nightCap' | 'weekendCap' | 'weeklyCap';
type NumKey = 'soft' | 'hard' | 'rmax' | 'floorMargin' | 'lookbackSession' | 'lookbackLong' | 'minSpan' | 'holdUp' | 'nightStart' | 'nightEnd';
const CAPS: readonly CapKey[] = ['dayCap', 'nightCap', 'weekendCap', 'weeklyCap'];
const STEP: Record<NumKey, number> = { soft: 0.05, hard: 0.05, rmax: 0.1, floorMargin: 1, lookbackSession: 0.05, lookbackLong: 0.5, minSpan: 0.05, holdUp: 30, nightStart: 1, nightEnd: 1 };

/** Zones the browser knows, plus UTC and the saved one (an alias the list lacks stays visible and is never lost on save). */
function timezoneOptions(saved: string | undefined): { value: string; label: string }[] {
  const known = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  const names = new Set<string>(['UTC', ...known]);
  if (saved) names.add(saved);
  return [...names].map(v => ({ value: v, label: v }));
}

interface QuotaThrottleFieldsProps {
  /** The policy config as stored: every key optional, an absent one means the default. */
  config: Record<string, unknown>;
  /** Writes the keys given; a key set to undefined is left out of the saved config. */
  onChange: (patch: Record<string, unknown>) => void;
  idx: number;
  readOnly: boolean;
}

/**
 * Form of the `quota-throttle` routing policy (ROUT-1374). In view: the four caps (all of them, because night and
 * weekend stay at 100 when only the day is set) and what they mean in words. Everything else sits in the closed
 * Advanced settings (L13), which open by themselves with a saved custom value or an error.
 */
export function QuotaThrottleFields({ config, onChange, idx, readOnly }: QuotaThrottleFieldsProps) {
  const { t } = useTranslation();
  const problems = quotaThrottleProblems(config);
  const label = (f: string) => t(`${QT}.${f}`);
  const errorOf = (f: string) => problems.filter(p => p.path === f).map(p => t(p.key, { ...p.params, field: label(f), defaultValue: '' })).join(' ') || undefined;
  const numInput = (key: CapKey | NumKey, step: number) => {
    const { min, max } = QUOTA_THROTTLE_RANGES[key];
    const value = config[key];
    return (
      <FormField label={label(key)} error={errorOf(key)}>
        <input
          type="number" min={min} max={max} step={step}
          className="form-input"
          placeholder={String(QUOTA_THROTTLE_DEFAULTS[key])}
          value={value === undefined ? '' : String(value)}
          disabled={readOnly}
          onChange={e => onChange({ [key]: e.target.value === '' ? undefined : Number(e.target.value) })}
          onMouseDown={e => e.stopPropagation()}
        />
      </FormField>
    );
  };
  const eff = (key: 'soft' | 'hard' | 'rmax'): number => (typeof config[key] === 'number' ? (config[key] as number) : QUOTA_THROTTLE_DEFAULTS[key]);
  const rateControl = typeof config.rateControl === 'boolean' ? config.rateControl : QUOTA_THROTTLE_DEFAULTS.rateControl;
  const rateFloor = typeof config.rateFloor === 'boolean' ? config.rateFloor : QUOTA_THROTTLE_DEFAULTS.rateFloor;
  const percent = (v: number) => Math.round(v * 1000) / 10;
  const kindsValue = Array.isArray(config.kinds) ? (config.kinds as string[]) : [];
  const timezone = typeof config.timezone === 'string' ? config.timezone : undefined;
  const advancedKeys = Object.keys(QUOTA_THROTTLE_DEFAULTS).filter(k => !(CAPS as readonly string[]).includes(k));
  const shown = new Set(Object.keys(QUOTA_THROTTLE_DEFAULTS));
  const customised = advancedKeys.some(k => config[k] !== undefined);

  return (
    <div className="stack" style={{ gap: 12 }} data-testid={`quota-throttle-fields-${idx}`}>
      <div className="form-row">
        {CAPS.map(key => <div key={key}>{numInput(key, 1)}</div>)}
      </div>
      <p className="form-hint" style={{ margin: 0 }} data-testid={`quota-throttle-summary-${idx}`}>
        {t(`${QT}.${rateControl ? 'summaryRate' : 'summary'}`, { soft: percent(eff('soft')), hard: percent(eff('hard')) })}
        {' '}{t(`${QT}.capsHint`)}
      </p>
      <AdvancedSettings testId={`quota-throttle-advanced-${idx}`} forceOpen={problems.length > 0 || customised}>
        <div className="stack" style={{ gap: 12 }} data-testid={`quota-throttle-params-${idx}`}>
          <div className="form-row">
            <div>{numInput('soft', STEP.soft)}</div>
            <div>{numInput('hard', STEP.hard)}</div>
          </div>
          <Toggle
            label={label('rateControl')}
            checked={rateControl}
            disabled={readOnly}
            testId={`quota-throttle-rateControl-${idx}`}
            onChange={v => onChange({ rateControl: v === QUOTA_THROTTLE_DEFAULTS.rateControl ? undefined : v })}
          />
          <div className="field-max">{numInput('rmax', STEP.rmax)}</div>
          <Toggle
            label={label('rateFloor')}
            checked={rateFloor}
            disabled={readOnly}
            testId={`quota-throttle-rateFloor-${idx}`}
            onChange={v => onChange({ rateFloor: v === QUOTA_THROTTLE_DEFAULTS.rateFloor ? undefined : v })}
          />
          <div className="field-max">{numInput('floorMargin', STEP.floorMargin)}</div>
          <div className="form-row">
            <div>{numInput('lookbackSession', STEP.lookbackSession)}</div>
            <div>{numInput('lookbackLong', STEP.lookbackLong)}</div>
          </div>
          <div className="field-max">{numInput('minSpan', STEP.minSpan)}</div>
          <div className="field-max">{numInput('holdUp', STEP.holdUp)}</div>
          <div className="form-row">
            <div>{numInput('nightStart', STEP.nightStart)}</div>
            <div>{numInput('nightEnd', STEP.nightEnd)}</div>
          </div>
          <div className="field-max">
            <FormField label={label('timezone')} error={errorOf('timezone')}>
              <SearchableSelect
                value={timezone ?? ''}
                onChange={v => onChange({ timezone: v === '' ? undefined : v })}
                options={timezoneOptions(timezone)}
                placeholder={QUOTA_THROTTLE_DEFAULTS.timezone}
                disabled={readOnly}
              />
            </FormField>
          </div>
          <div className="field-max">
            <FormField label={label('kinds')} error={errorOf('kinds')}>
              <MultiSelect
                options={WINDOW_PACING_KINDS.map(k => ({ value: k, label: t(`common.routingPolicies.windowPacing.kind.${k}`) }))}
                value={kindsValue}
                placeholder={label('kindsPlaceholder')}
                disabled={readOnly}
                onChange={v => onChange({ kinds: v.length === 0 ? undefined : v })}
              />
            </FormField>
          </div>
          {/* Problems the fields above do not show (a key the form has no field for, a non-object config) still block Save: say so. */}
          {problems.filter(p => !shown.has(p.path)).map((p, k) => (
            <p key={k} className="form-error" role="alert" style={{ margin: 0 }}>{t(p.key, p.params)}</p>
          ))}
        </div>
      </AdvancedSettings>
    </div>
  );
}
