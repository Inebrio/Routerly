import React, { useEffect, useState } from 'react';
import { ArrowUp, ArrowDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { TFunction } from 'i18next';
import {
  CALL_SETTINGS, CALL_TIERS, CALL_POLICY_TYPES, CALL_POLICY_DEFAULT_TIMEOUT_MS, effectiveCallPolicies, CALL_MAX_OUTPUT_TOKENS_MIN, CALL_MAX_OUTPUT_TOKENS_MAX, CALL_DEFAULT_THRESHOLDS, validateCallConfig, callConfigWarnings, callTierFor, effectiveCallThresholds, callValueRanges,
  type CallConfig, type CallPolicyMode, type CallConfigIssueCode, type CallPolicy, type CallLevel, type CallSettingId, type CallSettings, type CallSettingSkip, type CallTier,
} from '@routerly/shared';
import { SearchableSelect } from './SearchableSelect';
import { Toggle } from './Toggle';
import { getModels, type Model } from '../api';
import { modelOptions } from '../utils/models';

const LEVELS: CallLevel[] = ['low', 'medium', 'high'];

/** The stored list, completed with the types not listed yet (switched off, after the others) so all three are always visible and orderable. */
function allPolicies(cfg: CallConfig): CallPolicy[] {
  const list = effectiveCallPolicies(cfg);
  return [...list, ...CALL_POLICY_TYPES.filter(ty => !list.some(p => p.type === ty)).map((type): CallPolicy => ({ type, enabled: false }))];
}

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

/** Translated, non-blocking advice for a valid but suspicious configuration. */
export function callWarnings(t: TFunction, v: CallConfig | undefined): string[] {
  return callConfigWarnings(v).map(w => t(`callConfig.warning.${w.code}`, 'setting' in w
    ? { setting: t(`callConfig.setting.${w.setting}`), lower: t(`callConfig.tier.${w.lower}`), higher: t(`callConfig.tier.${w.higher}`) }
    : { policy: t(`callConfig.policies.type.${w.policy}`), value: 'value' in w ? w.value : '' }));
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
  /** Usage page filtered on the router that owns this configuration: the evidence that it works. */
  usageHref?: string;
}

export function CallConfigEditor({ value, onChange, readOnly = false, source = 'router', profileHref, usageHref }: Props) {
  const { t } = useTranslation();
  const cfg: CallConfig = value ?? { enabled: false, tiers: {} };
  const errMsg = callConfigErrorMessage(t, value);
  const off = !cfg.enabled;
  const inherited = readOnly && source === 'profile';
  const th = effectiveCallThresholds(cfg);
  const warnings = off ? [] : callWarnings(t, cfg);
  const [previewTokens, setPreviewTokens] = useState('1000');
  const [previewTools, setPreviewTools] = useState(false);
  const [previewOutput, setPreviewOutput] = useState('');
  const ranges = callValueRanges(cfg);
  const outputSet = cfg.thresholds?.mediumFromOutputTokens !== undefined || cfg.thresholds?.highFromOutputTokens !== undefined;
  const [models, setModels] = useState<Model[]>([]);
  useEffect(() => { getModels().then(setModels).catch(() => setModels([])); }, []);
  const policies = allPolicies(cfg);
  function setPolicies(next: CallPolicy[]) { onChange({ ...cfg, policies: next }); }
  function patchPolicy(i: number, patch: { enabled?: boolean; model?: string; timeoutMs?: number | undefined; mode?: CallPolicyMode }) {
    const cur = policies[i]!;
    const model = 'model' in patch ? patch.model : cur.config?.model;
    const timeoutMs = 'timeoutMs' in patch ? patch.timeoutMs : cur.config?.timeoutMs;
    // `tier` is the default and is stored as absence, like the other defaults of this editor.
    const mode = ('mode' in patch ? patch.mode : cur.config?.mode) === 'values' ? 'values' : undefined;
    const next: CallPolicy = { type: cur.type, enabled: patch.enabled ?? cur.enabled };
    if (model || timeoutMs !== undefined || mode) next.config = { ...(model ? { model } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(mode ? { mode } : {}) };
    setPolicies(policies.map((p, j) => (j === i ? next : p)));
  }
  function move(i: number, d: -1 | 1) {
    const next = [...policies];
    [next[i], next[i + d]] = [next[i + d]!, next[i]!];
    setPolicies(next);
  }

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
  function setThreshold(key: 'mediumFromTokens' | 'highFromTokens' | 'mediumFromOutputTokens' | 'highFromOutputTokens', v: string) {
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
      {inherited
        ? <p className="call-config-note">{t('callConfig.fromProfileHint')}</p>
        : (
          <div className="call-config-intro" data-testid="call-config-intro">
            <p>{t('callConfig.intro.what')}</p>
            <p>{t('callConfig.intro.notPolicy')}</p>
            <p>{t('callConfig.intro.when')}</p>
          </div>
        )}

      <Toggle checked={cfg.enabled} disabled={readOnly} label={t('callConfig.enable')} onChange={enabled => onChange({ ...cfg, enabled })} />

      {off && <div className="call-config-off">{t('callConfig.disabled')}</div>}

      {!off && (
        <div className="call-config-panel">
          <div data-testid="call-config-policies">
            <div className="form-label">{t('callConfig.policies.title')}</div>
            <p className="call-config-note">{t('callConfig.policies.intro')}</p>
            {policies.map((p, i) => (
              <div key={p.type} className="call-config-policy" data-testid={`call-config-policy-${p.type}`}>
                <div className="call-config-policy-head">
                  <Toggle checked={p.enabled} disabled={readOnly} label={t(`callConfig.policies.type.${p.type}`)} onChange={enabled => patchPolicy(i, { enabled })} />
                  {!readOnly && (
                    <span className="call-config-policy-order">
                      <button type="button" className="btn btn-ghost btn-icon" aria-label={t('callConfig.policies.moveUp', { name: t(`callConfig.policies.type.${p.type}`) })} disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={14} /></button>
                      <button type="button" className="btn btn-ghost btn-icon" aria-label={t('callConfig.policies.moveDown', { name: t(`callConfig.policies.type.${p.type}`) })} disabled={i === policies.length - 1} onClick={() => move(i, 1)}><ArrowDown size={14} /></button>
                    </span>
                  )}
                </div>
                <p className="call-config-note">{t(`callConfig.policies.hint.${p.type}`)}</p>
                {p.type !== 'tokens' && p.enabled && (
                  <div className="call-config-policy-config">
                    <div className="call-config-field">
                      <span className="form-label">{t('callConfig.policies.model')}</span>
                      <SearchableSelect
                        ariaLabel={`${t(`callConfig.policies.type.${p.type}`)} ${t('callConfig.policies.model')}`}
                        value={p.config?.model ?? ''}
                        disabled={readOnly}
                        placeholder={t('callConfig.policies.modelPlaceholder')}
                        onChange={model => patchPolicy(i, { model })}
                        options={modelOptions(models, p.type === 'decision' ? 'decision' : 'chat')}
                      />
                    </div>
                    <div className="call-config-field">
                      <label className="form-label" htmlFor={`cc-policy-${p.type}-timeout`}>{t('callConfig.policies.timeout')}</label>
                      <input
                        id={`cc-policy-${p.type}-timeout`}
                        className="form-input"
                        type="number"
                        min={500}
                        max={60000}
                        step={100}
                        placeholder={String(CALL_POLICY_DEFAULT_TIMEOUT_MS)}
                        value={p.config?.timeoutMs ?? ''}
                        disabled={readOnly}
                        onChange={e => patchPolicy(i, { timeoutMs: e.target.value === '' ? undefined : Number(e.target.value) })}
                      />
                    </div>
                    <div className="call-config-policy-mode" data-testid={`call-config-policy-mode-${p.type}`}>
                      <Toggle
                        checked={p.config?.mode === 'values'}
                        disabled={readOnly}
                        label={t('callConfig.policies.mode')}
                        onChange={on => patchPolicy(i, { mode: on ? 'values' : 'tier' })}
                      />
                      <p className="call-config-note">
                        {p.config?.mode === 'values'
                          ? <>{t('callConfig.policies.modeHint.values')}{ranges.maxOutputTokens ? ` ${t('callConfig.policies.modeRange', { min: ranges.maxOutputTokens[0], max: ranges.maxOutputTokens[1] })}` : ''}</>
                          : t('callConfig.policies.modeHint.tier')}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            ))}
            <p className="call-config-note">{t('callConfig.policies.combine')}</p>
          </div>

          <p className="call-config-note" data-testid="call-config-howtier">{t('callConfig.howTier', th)}</p>
          {outputSet && (
            <p className="call-config-note" data-testid="call-config-howtier-output">
              {t('callConfig.howTierOutput', {
                rules: (['medium', 'high'] as const)
                  .flatMap(tier => { const n = cfg.thresholds?.[`${tier}FromOutputTokens`]; return n === undefined ? [] : [`${t(`callConfig.tier.${tier}`)} ≥ ${n}`]; })
                  .join(', '),
              })}
            </p>
          )}
          <div className="call-config-tiers">
            {CALL_TIERS.map(tier => (
              <div key={tier} className="call-config-tier" data-testid={`call-config-tier-${tier}`}>
                <div className="call-config-tier-title">{t(`callConfig.tier.${tier}`)}</div>
                <div className="call-config-note">{t(`callConfig.tierRange.${tier}`, th)}</div>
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
            <p className="call-config-note">{t('callConfig.clientPolicyExample')}</p>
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

          <div>
            <div className="call-config-thresholds" data-testid="call-config-output-thresholds">
              {(['mediumFromOutputTokens', 'highFromOutputTokens'] as const).map(k => (
                <div key={k}>
                  <label className="form-label" htmlFor={`cc-${k}`}>{t(`callConfig.${k}`)}</label>
                  <input
                    id={`cc-${k}`}
                    className="form-input"
                    type="number"
                    min={1}
                    step={1}
                    placeholder={t('callConfig.outputThresholdUnused')}
                    value={cfg.thresholds?.[k] ?? ''}
                    disabled={readOnly}
                    aria-invalid={validateCallConfig(value).some(x => x.path === `thresholds.${k}`)}
                    onChange={e => setThreshold(k, e.target.value)}
                  />
                </div>
              ))}
            </div>
            <p className="call-config-note">{t('callConfig.outputThresholdsHint')}</p>
          </div>

          <div data-testid="call-config-preview">
            <div className="form-label">{t('callConfig.preview.title')}</div>
            <div className="call-config-preview-inputs">
              <input
                className="form-input"
                type="number"
                min={0}
                step={1}
                aria-label={t('callConfig.preview.tokens')}
                value={previewTokens}
                onChange={e => setPreviewTokens(e.target.value)}
              />
              <span className="call-config-note">{t('callConfig.preview.tokensUnit')}</span>
              <Toggle checked={previewTools} label={t('callConfig.preview.tools')} onChange={setPreviewTools} />
            </div>
            {outputSet && (
              <div className="call-config-preview-inputs">
                <input
                  className="form-input"
                  type="number"
                  min={1}
                  step={1}
                  aria-label={t('callConfig.preview.outputTokens')}
                  placeholder={t('callConfig.preview.outputTokensPlaceholder')}
                  value={previewOutput}
                  onChange={e => setPreviewOutput(e.target.value)}
                />
                <span className="call-config-note">{t('callConfig.preview.outputTokensUnit')}</span>
              </div>
            )}
            <PreviewResult cfg={cfg} tokens={previewTokens} hasTools={previewTools} output={outputSet ? previewOutput : ''} />
            {policies.some(p => p.enabled && p.type !== 'tokens') && <p className="call-config-note" data-testid="call-config-preview-mechanical">{t('callConfig.preview.mechanicalOnly')}</p>}
          </div>

          {warnings.map(w => <div key={w} className="call-config-warning" role="note" data-testid="call-config-incoherent">{w}</div>)}

          {errMsg && <div className="form-error" role="alert">{errMsg}</div>}

          <div className="call-config-warning" role="note">{t('callConfig.hardCapWarning')}</div>

          <p className="call-config-note" data-testid="call-config-evidence">
            {t('callConfig.evidence')}{' '}
            {usageHref && <Link to={usageHref}>{t('callConfig.evidenceLink')}</Link>}
          </p>
        </div>
      )}
    </div>
  );
}

/** "A request of N tokens would be called like this", with the same tier rule the service uses. */
function PreviewResult({ cfg, tokens, hasTools, output }: { cfg: CallConfig; tokens: string; hasTools: boolean; output: string }) {
  const { t } = useTranslation();
  const n = Number(tokens);
  if (tokens.trim() === '' || !Number.isFinite(n) || n < 0) return <p className="call-config-note">{t('callConfig.preview.invalid')}</p>;
  const out = output.trim() === '' ? undefined : Number(output);
  const tier = callTierFor(n, hasTools, cfg, out !== undefined && Number.isFinite(out) && out > 0 ? out : undefined);
  const settings = cfg.tiers[tier] ?? {};
  return (
    <p className="call-config-note" data-testid="call-config-preview-result">
      {t('callConfig.preview.result', { tokens: n, tier: t(`callConfig.tier.${tier}`) })}{' '}
      <CallSettingsText settings={settings} />
    </p>
  );
}
