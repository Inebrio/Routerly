import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { TFunction } from 'i18next';
import {
  CALL_SETTINGS, CALL_TIERS, CALL_POLICY_TYPES, CALL_POLICY_DEFAULT_TIMEOUT_MS, effectiveCallPolicies, CALL_MAX_OUTPUT_TOKENS_MIN, CALL_MAX_OUTPUT_TOKENS_MAX, CALL_DEFAULT_THRESHOLDS, validateCallConfig, callConfigWarnings, callTierFor, effectiveCallThresholds, callValueRanges, callSettingsFromSimple, simpleFromCallSettings, customCallSettings,
  type CallConfig, type CallSimple, type CallPolicyMode, type CallConfigIssueCode, type CallPolicy, type CallLevel, type CallSettingId, type CallSettings, type CallSettingSkip, type CallTier,
} from '@routerly/shared';
import { SortableList } from './SortableList';
import { ModelFallbackList } from './ModelFallbackList';
import { AdvancedSettings } from './AdvancedSettings';
import { Toggle } from './Toggle';
import { getModels, type Model } from '../api';
import { modelOptions } from '../utils/models';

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
  return callConfigWarnings(v).filter(w => w.code.startsWith('values_')).map(w => t(`callConfig.warning.${w.code}`, 'setting' in w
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

const DEFAULT_CAP = { min: 256, max: 4096 };
/** Best simple form of a stored per-level configuration ("Rendi automatico"): a setting set on any level is applied. */
function autoSimple(tiers: CallConfig['tiers']): CallSimple {
  const caps = CALL_TIERS.map(t => tiers[t]?.maxOutputTokens).filter((x): x is number => x !== undefined);
  return {
    effort: CALL_TIERS.some(t => tiers[t]?.effort !== undefined),
    verbosity: CALL_TIERS.some(t => tiers[t]?.verbosity !== undefined),
    maxOutputTokens: caps.length ? { min: Math.min(...caps), max: Math.max(...caps) } : null,
  };
}

/** The model(s) a policy asks, main first: the shape ModelFallbackList edits. */
function policyModelIds(p: CallPolicy): string[] {
  return [p.config?.model ?? '', ...(p.config?.fallbackModelIds ?? [])];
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
  const simple = simpleFromCallSettings(cfg.tiers);
  const custom = simple === 'custom' ? customCallSettings(cfg.tiers) : [];
  const issues = validateCallConfig(value);
  function setPolicies(next: CallPolicy[]) { onChange({ ...cfg, policies: next }); }
  function patchPolicy(i: number, patch: { enabled?: boolean; ids?: string[]; timeoutMs?: number | undefined; mode?: CallPolicyMode }) {
    const cur = policies[i]!;
    const ids = patch.ids ?? policyModelIds(cur);
    const model = ids[0] || undefined;
    const fallbackModelIds = ids.slice(1);
    const timeoutMs = 'timeoutMs' in patch ? patch.timeoutMs : cur.config?.timeoutMs;
    // `tier` is the default and is stored as absence, like the other defaults of this editor.
    const mode = ('mode' in patch ? patch.mode : cur.config?.mode) === 'values' ? 'values' : undefined;
    const next: CallPolicy = { type: cur.type, enabled: patch.enabled ?? cur.enabled };
    if (model || fallbackModelIds.length || timeoutMs !== undefined || mode) {
      next.config = { ...(model ? { model } : {}), ...(fallbackModelIds.length ? { fallbackModelIds } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(mode ? { mode } : {}) };
    }
    setPolicies(policies.map((p, j) => (j === i ? next : p)));
  }

  function setSimple(next: CallSimple) { onChange({ ...cfg, tiers: callSettingsFromSimple(next) }); }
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
  const thresholdInput = (k: 'mediumFromTokens' | 'highFromTokens' | 'mediumFromOutputTokens' | 'highFromOutputTokens', placeholder: string) => (
    <div key={k}>
      <label className="form-label" htmlFor={`cc-${k}`}>{t(`callConfig.${k}`)}</label>
      <input
        id={`cc-${k}`}
        className="form-input"
        type="number"
        min={1}
        step={1}
        placeholder={placeholder}
        value={cfg.thresholds?.[k] ?? ''}
        disabled={readOnly}
        aria-invalid={issues.some(x => x.path === `thresholds.${k}`)}
        onChange={e => setThreshold(k, e.target.value)}
      />
    </div>
  );
  const modelPolicies = policies.filter(p => p.type !== 'tokens' && p.enabled);
  // Advanced settings open by themselves when something inside is wrong: nothing hidden that needs attention.
  const advancedNeedsAttention = issues.some(x => /timeoutMs|\.mode$|OutputTokens/.test(x.path));

  const capOn = simple !== 'custom' && simple.maxOutputTokens !== null;
  const cap = simple !== 'custom' ? simple.maxOutputTokens : null;
  const applyRow = (setting: CallSettingId, body: React.ReactNode, on: boolean, toggle: (v: boolean) => void) => (
    <div key={setting} className="call-config-policy" data-testid={`call-config-apply-${setting}`}>
      <div className="call-config-policy-head">
        <Toggle checked={on} disabled={readOnly || simple === 'custom'} label={t('callConfig.apply.setting', { setting: t(`callConfig.setting.${setting}`) })} onChange={toggle} />
      </div>
      <p className="call-config-note">{t(`callConfig.apply.hint.${setting}`)}</p>
      {on && body}
      {on && (
        <Toggle
          checked={cfg.clientValues?.[setting] === 'override'}
          disabled={readOnly}
          label={t('callConfig.apply.override')}
          onChange={v => setOverride(setting, v)}
        />
      )}
    </div>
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
            <SortableList
              items={policies}
              getKey={p => p.type}
              onChange={setPolicies}
              disabled={readOnly}
              ariaLabel={t('callConfig.policies.title')}
              renderItem={(p, i) => (
                <div className="call-config-policy" data-testid={`call-config-policy-${p.type}`}>
                  <div className="call-config-policy-head">
                    <Toggle checked={p.enabled} disabled={readOnly} label={t(`callConfig.policies.type.${p.type}`)} onChange={enabled => patchPolicy(i, { enabled })} />
                  </div>
                  <p className="call-config-note">{t(`callConfig.policies.hint.${p.type}`)}</p>
                  {p.type === 'tokens' && p.enabled && (
                    <div className="call-config-policy-config">
                      <p className="call-config-note" data-testid="call-config-howtier">{t('callConfig.howTier', th)}</p>
                      <div className="call-config-thresholds">
                        {(['mediumFromTokens', 'highFromTokens'] as const).map(k => thresholdInput(k, String(CALL_DEFAULT_THRESHOLDS[k])))}
                      </div>
                      <p className="call-config-note">{t('callConfig.thresholdsHint')}</p>
                    </div>
                  )}
                  {p.type !== 'tokens' && p.enabled && (
                    <div className="call-config-policy-config">
                      <div className="call-config-field">
                        <span className="form-label">{t('callConfig.policies.models')}</span>
                        <ModelFallbackList
                          ids={policyModelIds(p)}
                          onChange={ids => patchPolicy(i, { ids })}
                          options={modelOptions(models, p.type === 'decision' ? 'decision' : 'chat').map(o => o.value)}
                          ariaLabel={`${t(`callConfig.policies.type.${p.type}`)} ${t('callConfig.policies.models')}`}
                          disabled={readOnly}
                          testId={`call-config-fallback-${p.type}`}
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}
            />
            <p className="call-config-note">{t('callConfig.policies.combine')}</p>
          </div>

          <div data-testid="call-config-apply">
            <div className="form-label">{t('callConfig.apply.title')}</div>
            <p className="call-config-note">{t('callConfig.apply.intro')}</p>
            {simple === 'custom' && (
              <div className="call-config-warning" role="note" data-testid="call-config-custom">
                <p>{t('callConfig.apply.custom', { list: custom.map(s => t(`callConfig.setting.${s}`)).join(', ') })}</p>
                {!readOnly && <button type="button" className="btn btn-secondary" onClick={() => setSimple(autoSimple(cfg.tiers))}>{t('callConfig.apply.makeAuto')}</button>}
              </div>
            )}
            {applyRow('effort', null, simple !== 'custom' && simple.effort, on => simple !== 'custom' && setSimple({ ...simple, effort: on }))}
            {applyRow('maxOutputTokens', (
              <div className="call-config-thresholds" data-testid="call-config-cap-range">
                {(['min', 'max'] as const).map(k => (
                  <div key={k}>
                    <label className="form-label" htmlFor={`cc-cap-${k}`}>{t(`callConfig.apply.cap.${k}`)}</label>
                    <input
                      id={`cc-cap-${k}`}
                      className="form-input"
                      type="number"
                      min={CALL_MAX_OUTPUT_TOKENS_MIN}
                      max={CALL_MAX_OUTPUT_TOKENS_MAX}
                      step={1}
                      value={cap?.[k] ?? ''}
                      disabled={readOnly}
                      onChange={e => cap && setSimple({ ...(simple as CallSimple), maxOutputTokens: { ...cap, [k]: Number(e.target.value) } })}
                    />
                  </div>
                ))}
              </div>
            ), capOn, on => simple !== 'custom' && setSimple({ ...simple, maxOutputTokens: on ? DEFAULT_CAP : null }))}
            {applyRow('verbosity', null, simple !== 'custom' && simple.verbosity, on => simple !== 'custom' && setSimple({ ...simple, verbosity: on }))}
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

          <AdvancedSettings forceOpen={advancedNeedsAttention} testId="call-config-advanced">
            {modelPolicies.map(p => {
              const i = policies.indexOf(p);
              return (
                <div key={p.type} className="call-config-policy" data-testid={`call-config-advanced-${p.type}`}>
                  <div className="form-label">{t(`callConfig.policies.type.${p.type}`)}</div>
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
                      aria-invalid={issues.some(x => x.path === `policies.${i}.config.timeoutMs`)}
                      onChange={e => patchPolicy(i, { timeoutMs: e.target.value === '' ? undefined : Number(e.target.value) })}
                    />
                    <p className="call-config-note">{t('callConfig.policies.timeoutHint')}</p>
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
              );
            })}
            <div data-testid="call-config-output-thresholds">
              <div className="call-config-thresholds">
                {(['mediumFromOutputTokens', 'highFromOutputTokens'] as const).map(k => thresholdInput(k, t('callConfig.outputThresholdUnused')))}
              </div>
              <p className="call-config-note">{t('callConfig.outputThresholdsHint')}</p>
              {outputSet && (
                <p className="call-config-note" data-testid="call-config-howtier-output">
                  {t('callConfig.howTierOutput', {
                    rules: (['medium', 'high'] as const)
                      .flatMap(tier => { const n = cfg.thresholds?.[`${tier}FromOutputTokens`]; return n === undefined ? [] : [`${t(`callConfig.tier.${tier}`)} ≥ ${n}`]; })
                      .join(', '),
                  })}
                </p>
              )}
            </div>
          </AdvancedSettings>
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
