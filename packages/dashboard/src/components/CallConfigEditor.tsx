import React from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { TFunction } from 'i18next';
import {
  CALL_SETTINGS, CALL_TIERS, CALL_MAX_OUTPUT_TOKENS_MIN, CALL_MAX_OUTPUT_TOKENS_MAX, CALL_DEFAULT_THRESHOLDS, validateCallConfig,
  type CallConfig, type CallConfigIssueCode, type CallLevel, type CallSettingId, type CallSettings, type CallSettingSkip, type CallTier,
} from '@routerly/shared';
import { SearchableSelect } from './SearchableSelect';
import { Toggle } from './Toggle';

const LEVELS: CallLevel[] = ['low', 'medium', 'high'];

/** Code of the first rule the server would reject (shared validation), or null. Parents use it to block save. */
export function callConfigError(v: CallConfig | undefined): CallConfigIssueCode | null {
  return validateCallConfig(v)[0]?.code ?? null;
}

/** Translated message for `callConfigError`, or null. */
export function callConfigErrorMessage(t: TFunction, v: CallConfig | undefined): string | null {
  const code = callConfigError(v);
  return code ? t(`callConfig.error.${code}`, { min: CALL_MAX_OUTPUT_TOKENS_MIN, max: CALL_MAX_OUTPUT_TOKENS_MAX }) : null;
}

/** One line "effort high · max 4096 · verbosity low", shared by the trace and the usage record page. */
export function CallSettingsText({ settings }: { settings: CallSettings }) {
  const { t } = useTranslation();
  const parts = [
    settings.effort && `${t('callConfig.setting.effort')} ${settings.effort}`,
    settings.maxOutputTokens !== undefined && `${t('callConfig.setting.maxOutputTokens')} ${settings.maxOutputTokens}`,
    settings.verbosity && `${t('callConfig.setting.verbosity')} ${settings.verbosity}`,
  ].filter(Boolean);
  return <span>{parts.length ? parts.join(' · ') : t('callConfig.trace.none')}</span>;
}

/** Skipped settings with the reason, e.g. "effort: unsupported". Renders nothing when empty. */
export function CallSkippedText({ skipped }: { skipped?: CallSettingSkip[] | undefined }) {
  const { t } = useTranslation();
  if (!skipped || skipped.length === 0) return null;
  return (
    <span className="text-muted">
      {t('callConfig.trace.skipped')}: {skipped.map(s => `${t(`callConfig.setting.${s.setting}`)} (${t(`callConfig.reason.${s.reason}`)})`).join(', ')}
    </span>
  );
}

interface Props {
  /** undefined until the operator touches the editor. */
  value: CallConfig | undefined;
  onChange: (v: CallConfig) => void;
  readOnly?: boolean;
  /** 'profile' shows the "from profile" label (config comes from the bound profile). */
  source?: 'router' | 'profile';
  /** With source 'profile': where the profile that owns this configuration is edited. */
  profileHref?: string;
}

export function CallConfigEditor({ value, onChange, readOnly = false, source = 'router', profileHref }: Props) {
  const { t } = useTranslation();
  const cfg: CallConfig = value ?? { enabled: false, tiers: {} };
  const errMsg = callConfigErrorMessage(t, value);
  const off = !cfg.enabled;
  const inherited = readOnly && source === 'profile';

  function setTier(tier: CallTier, key: keyof CallSettings, v: string) {
    const next: CallSettings = { ...(cfg.tiers[tier] ?? {}) };
    if (v === '') delete next[key];
    else if (key === 'maxOutputTokens') next.maxOutputTokens = Number(v);
    else next[key] = v as CallLevel;
    onChange({ ...cfg, tiers: { ...cfg.tiers, [tier]: next } });
  }
  // Keeping the client's value is the default and is stored as absence.
  function setOverride(s: CallSettingId, override: boolean) {
    const next = { ...cfg.clientValues };
    if (override) next[s] = 'override'; else delete next[s];
    onChange({ ...cfg, clientValues: next });
  }
  function setThreshold(key: 'mediumFromTokens' | 'highFromTokens', v: string) {
    const next = { ...cfg.thresholds };
    if (v === '') delete next[key]; else next[key] = Number(v);
    onChange({ ...cfg, thresholds: next });
  }

  const levelSelect = (tier: CallTier, key: 'effort' | 'verbosity') => (
    <SearchableSelect
      clearable
      ariaLabel={`${t(`callConfig.tier.${tier}`)} ${t(`callConfig.setting.${key}`)}`}
      value={cfg.tiers[tier]?.[key] ?? ''}
      disabled={readOnly}
      placeholder={t('callConfig.unset')}
      onChange={v => setTier(tier, key, v)}
      options={LEVELS.map(l => ({ value: l, label: t(`callConfig.tier.${l}`) }))}
    />
  );

  return (
    <div className="form-group" data-testid="call-config-editor">
      <div className="call-config-heading">
        <label className="form-label">{t('callConfig.title')}</label>
        {inherited && <span className="badge badge-neutral">{t('callConfig.fromProfile')}</span>}
        {inherited && profileHref && <Link to={profileHref}>{t('callConfig.editProfile')}</Link>}
      </div>
      <p className="call-config-note">{t(inherited ? 'callConfig.fromProfileHint' : 'callConfig.hint')}</p>

      <Toggle checked={cfg.enabled} disabled={readOnly} label={t('callConfig.enable')} onChange={enabled => onChange({ ...cfg, enabled })} />

      {off && <div className="call-config-off">{t('callConfig.disabled')}</div>}

      {!off && (
        <div className="call-config-panel">
          <div className="call-config-tiers">
            {CALL_TIERS.map(tier => (
              <div key={tier} className="call-config-tier" data-testid={`call-config-tier-${tier}`}>
                <div className="call-config-tier-title">{t(`callConfig.tier.${tier}`)}</div>
                <div className="call-config-field">
                  <span className="form-label">{t('callConfig.setting.effort')}</span>
                  {levelSelect(tier, 'effort')}
                </div>
                <div className="call-config-field">
                  <label className="form-label" htmlFor={`cc-${tier}-max`}>{t('callConfig.setting.maxOutputTokens')}</label>
                  <input
                    id={`cc-${tier}-max`}
                    className="form-input"
                    type="number"
                    min={CALL_MAX_OUTPUT_TOKENS_MIN}
                    max={CALL_MAX_OUTPUT_TOKENS_MAX}
                    step={1}
                    placeholder={t('callConfig.unset')}
                    aria-label={`${t(`callConfig.tier.${tier}`)} ${t('callConfig.setting.maxOutputTokens')}`}
                    value={cfg.tiers[tier]?.maxOutputTokens ?? ''}
                    disabled={readOnly}
                    onChange={e => setTier(tier, 'maxOutputTokens', e.target.value)}
                  />
                </div>
                <div className="call-config-field">
                  <span className="form-label">{t('callConfig.setting.verbosity')}</span>
                  {levelSelect(tier, 'verbosity')}
                </div>
              </div>
            ))}
          </div>

          <div>
            <div className="form-label">{t('callConfig.clientPolicy')}</div>
            <div className="call-config-policies">
              {CALL_SETTINGS.map(s => (
                <Toggle
                  key={s}
                  checked={cfg.clientValues?.[s] === 'override'}
                  disabled={readOnly}
                  label={t(`callConfig.setting.${s}`)}
                  onChange={v => setOverride(s, v)}
                />
              ))}
            </div>
            <p className="call-config-note">{t('callConfig.clientPolicyHint')}</p>
          </div>

          <div>
            <div className="call-config-thresholds">
              {(['mediumFromTokens', 'highFromTokens'] as const).map(k => (
                <div key={k}>
                  <label className="form-label" htmlFor={`cc-${k}`}>{t(`callConfig.${k}`)}</label>
                  <input
                    id={`cc-${k}`}
                    className="form-input"
                    type="number"
                    min={1}
                    step={1}
                    placeholder={String(CALL_DEFAULT_THRESHOLDS[k])}
                    value={cfg.thresholds?.[k] ?? ''}
                    disabled={readOnly}
                    onChange={e => setThreshold(k, e.target.value)}
                  />
                </div>
              ))}
            </div>
            <p className="call-config-note">{t('callConfig.thresholdsHint')}</p>
          </div>

          {errMsg && <div className="form-error" role="alert">{errMsg}</div>}

          <div className="call-config-warning" role="note">{t('callConfig.hardCapWarning')}</div>
        </div>
      )}
    </div>
  );
}
