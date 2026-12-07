import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { TFunction } from 'i18next';
import {
  CALL_SETTINGS, CALL_TIERS, CALL_POLICY_TYPES, CALL_POLICY_DEFAULT_TIMEOUT_MS, effectiveCallPolicies, callConfigInactiveReason, CALL_MAX_OUTPUT_TOKENS_MIN, CALL_MAX_OUTPUT_TOKENS_MAX, CALL_DEFAULT_THRESHOLDS, validateCallConfig, callConfigWarnings, callTierFor, callValueRanges, callSettingsFromSimple, simpleFromCallSettings, customCallSettings,
  type CallConfig, type CallSimple, type CallPolicyMode, type CallConfigIssueCode, type CallPolicy, type CallSettingId, type CallSettings, type CallSettingSkip,
} from '@routerly/shared';
import { SortableList } from './SortableList';
import { ModelFallbackList } from './ModelFallbackList';
import { AdvancedSettings } from './AdvancedSettings';
import { SearchableSelect } from './SearchableSelect';
import { Toggle } from './Toggle';
import { FeatureSwitch } from './FeatureSwitch';
import { useModelList } from '../hooks/useModelList';
import { ModelListNotice } from './BlockedModelNotice';
import { DecisionEgressNoticeFor } from './DecisionEgressNotice';
import { modelOptions } from '../utils/models';
import { DOCS_BASE } from '../pages/connectShared';

const FIXED_EFFORT_DOCS = `${DOCS_BASE}concepts/call-configuration#fixed-effort-per-task`;
/** Lines under the fixed-effort switch start where its label starts: track (34px) plus the toggle gap (10px). */
const FIXED_EFFORT_NOTE: React.CSSProperties = { marginInlineStart: 44, marginBottom: 0 };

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
  return callConfigWarnings(v).flatMap(w => (w.code === 'values_nothing_to_propose' || w.code === 'values_single_cap'
    ? [t(`callConfig.warning.${w.code}`, { policy: t(`callConfig.policies.type.${w.policy}`), value: 'value' in w ? w.value : '' })]
    : []));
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
  /** The router keeps the model in tool loops: the fixed-effort switch says pinned rounds already keep their effort. */
  keepModelInToolLoop?: boolean;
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

export function CallConfigEditor({ value, onChange: onChangeProp, readOnly = false, source = 'router', profileHref, usageHref, keepModelInToolLoop = false }: Props) {
  const { t } = useTranslation();
  const cfg: CallConfig = value ?? { enabled: false, tiers: {} };
  const errMsg = callConfigErrorMessage(t, value);
  const off = !cfg.enabled;
  const inherited = readOnly && source === 'profile';
  const warnings = off ? [] : callWarnings(t, cfg);
  const [previewTokens, setPreviewTokens] = useState('1000');
  const [previewTools, setPreviewTools] = useState(false);
  const [previewOutput, setPreviewOutput] = useState('');
  const ranges = callValueRanges(cfg);
  const outputSet = cfg.thresholds?.mediumFromOutputTokens !== undefined || cfg.thresholds?.highFromOutputTokens !== undefined;
  const { models, state: modelsState } = useModelList();
  const policies = allPolicies(cfg);
  const simple = simpleFromCallSettings(cfg.tiers);
  const custom = simple === 'custom' ? customCallSettings(cfg.tiers) : [];
  const issues = validateCallConfig(value);
  // An enabled configuration always carries its policies (the API refuses it otherwise: no default policy): a file
  // edited by hand without them is saved with the three listed, all off (same meaning), as soon as anything changes.
  function onChange(next: CallConfig) {
    onChangeProp(next.enabled && next.policies === undefined ? { ...next, policies: allPolicies(next) } : next);
  }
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

  // Absence is off (L12): only a configuration the operator creates now starts with it on, and only Save stores it.
  function setEnabled(enabled: boolean) {
    onChange(value === undefined && enabled ? { ...cfg, enabled, fixedEffortPerTask: true } : { ...cfg, enabled });
  }
  function setFixedEffort(on: boolean) {
    const { fixedEffortPerTask: _drop, ...rest } = cfg;
    onChange(on ? { ...cfg, fixedEffortPerTask: true } : rest);
  }
  const effortManaged = CALL_TIERS.some(tier => cfg.tiers[tier]?.effort !== undefined) || cfg.clientValues?.effort === 'override';
  function setSimple(next: CallSimple) { onChange({ ...cfg, tiers: callSettingsFromSimple(next) }); }
  // Keeping the client's value is the default and is stored as absence.
  function setOverride(s: CallSettingId, override: boolean) {
    const next = { ...cfg.clientValues };
    if (override) next[s] = 'override'; else delete next[s];
    onChange({ ...cfg, clientValues: next });
  }
  type ThresholdKey = 'mediumFromTokens' | 'highFromTokens' | 'mediumFromOutputTokens' | 'highFromOutputTokens';
  function setThreshold(key: ThresholdKey, v: string) {
    const next = { ...cfg.thresholds };
    if (v === '') delete next[key]; else next[key] = Number(v);
    onChange({ ...cfg, thresholds: next });
  }
  const thresholdInput = (k: ThresholdKey, placeholder: string) => (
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
  const tokensOn = policies.some(p => p.type === 'tokens' && p.enabled);
  const modelPolicies = policies.filter(p => p.type !== 'tokens' && p.enabled);
  const noPolicy = !policies.some(p => p.enabled);
  // Advanced settings open by themselves when something inside is wrong: nothing hidden that needs attention.
  const advancedNeedsAttention = issues.some(x => /timeoutMs|\.mode$|OutputTokens|thresholds|fallback/.test(x.path));

  const capOn = simple !== 'custom' && simple.maxOutputTokens !== null;
  const cap = simple !== 'custom' ? simple.maxOutputTokens : null;
  const applyToggle = (setting: CallSettingId, on: boolean, toggle: (v: boolean) => void) => (
    <div data-testid={`call-config-apply-${setting}`} style={{ marginBottom: 12 }}>
      <Toggle
        checked={on}
        disabled={readOnly || simple === 'custom'}
        label={t('callConfig.apply.setting', { setting: t(`callConfig.setting.${setting}`) })}
        hint={t(`callConfig.apply.hint.${setting}`)}
        onChange={toggle}
      />
    </div>
  );
  const subtitle = (key: string) => <div className="form-label" style={{ marginTop: 16 }}>{t(key)}</div>;

  return (
    <div data-testid="call-config-editor">
      <FeatureSwitch
        heading={(
          <div className="call-config-heading">
            <label className="form-label">{t('callConfig.title')}</label>
            {inherited && <span className="badge badge-neutral">{t('callConfig.fromProfile')}</span>}
            {inherited && profileHref && <Link to={profileHref}>{t('callConfig.editProfile')}</Link>}
          </div>
        )}
        description={<p className="call-config-note" data-testid="call-config-intro">{inherited ? t('callConfig.fromProfileHint') : t('callConfig.intro.what')}</p>}
        label={t('callConfig.enable')}
        checked={cfg.enabled}
        disabled={readOnly}
        onChange={setEnabled}
        offNote={t('callConfig.disabled')}
      />

      {!off && (
        <>
          <div className="form-group" data-testid="call-config-policies">
            <label className="form-label">{t('callConfig.policies.title')}</label>
            <p className="call-config-note">{t('callConfig.policies.intro')}</p>
            <SortableList
              items={policies}
              getKey={p => p.type}
              onChange={setPolicies}
              disabled={readOnly}
              ariaLabel={t('callConfig.policies.title')}
              renderItem={(p, i) => (
                <div data-testid={`call-config-policy-${p.type}`}>
                  <Toggle
                    checked={p.enabled}
                    disabled={readOnly}
                    label={t(`callConfig.policies.type.${p.type}`)}
                    hint={t(`callConfig.policies.hint.${p.type}`)}
                    onChange={enabled => patchPolicy(i, { enabled })}
                  />
                  {p.type !== 'tokens' && p.enabled && (
                    <div style={{ marginTop: 8, maxWidth: 360 }} data-testid={`call-config-model-${p.type}`}>
                      <SearchableSelect
                        ariaLabel={`${t(`callConfig.policies.type.${p.type}`)} ${t('callConfig.policies.model')}`}
                        value={p.config?.model ?? ''}
                        onChange={id => patchPolicy(i, { ids: [id, ...policyModelIds(p).slice(1)] })}
                        clearable
                        placeholder={t('common.routingPolicies.selectModel')}
                        disabled={readOnly}
                        options={modelOptions(models, p.type === 'decision' ? 'decision' : 'chat', policyModelIds(p).slice(0, 1))}
                      />
                      <ModelListNotice state={modelsState} empty={modelOptions(models, p.type === 'decision' ? 'decision' : 'chat').every(o => o.blocked)} />
                      {!p.config?.model && <div className="form-error" role="alert">{t('callConfig.error.policy_model_required')}</div>}
                      {p.type === 'decision' && !readOnly && <div style={{ marginTop: 8 }}><DecisionEgressNoticeFor models={models} ids={policyModelIds(p)} /></div>}
                    </div>
                  )}
                </div>
              )}
            />
            {noPolicy && <div className="call-config-warning" style={{ marginTop: 8 }} role="note" data-testid="call-config-no-policy">{t('callConfig.warning.no_policy_enabled')}</div>}
          </div>

          <div className="form-group" data-testid="call-config-apply">
            <label className="form-label">{t('callConfig.apply.title')}</label>
            <p className="call-config-note">{t('callConfig.apply.intro')}</p>
            {simple === 'custom' && (
              <div className="call-config-warning" role="note" data-testid="call-config-custom">
                <p>{t('callConfig.apply.custom', { list: custom.map(s => t(`callConfig.setting.${s}`)).join(', ') })}</p>
                {!readOnly && <button type="button" className="btn btn-secondary" onClick={() => setSimple(autoSimple(cfg.tiers))}>{t('callConfig.apply.makeAuto')}</button>}
              </div>
            )}
            {applyToggle('effort', simple !== 'custom' && simple.effort, on => simple !== 'custom' && setSimple({ ...simple, effort: on }))}
            <div data-testid="call-config-fixed-effort" style={{ marginBottom: 12 }}>
              <Toggle
                checked={cfg.fixedEffortPerTask === true}
                disabled={readOnly}
                label={t('callConfig.fixedEffort.label')}
                hint={<>{t('callConfig.fixedEffort.hint')}{' '}<a href={FIXED_EFFORT_DOCS} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)', textDecoration: 'none' }}>{t('help.docs.openLink')}</a></>}
                onChange={setFixedEffort}
              />
              {!effortManaged && <p className="call-config-note" style={FIXED_EFFORT_NOTE} data-testid="call-config-fixed-effort-unused">{t('callConfig.fixedEffort.unused')}</p>}
              {keepModelInToolLoop && <p className="call-config-note" style={FIXED_EFFORT_NOTE} data-testid="call-config-fixed-effort-pinned">{t('callConfig.fixedEffort.pinned', { option: t('routers.general.form.keepModelInToolLoop') })}</p>}
            </div>
            {applyToggle('maxOutputTokens', capOn, on => simple !== 'custom' && setSimple({ ...simple, maxOutputTokens: on ? DEFAULT_CAP : null }))}
            {capOn && <div className="call-config-warning" style={{ margin: '4px 0 12px' }} role="note" data-testid="call-config-hardcap">{t('callConfig.hardCapWarning')}</div>}
            {applyToggle('verbosity', simple !== 'custom' && simple.verbosity, on => simple !== 'custom' && setSimple({ ...simple, verbosity: on }))}
          </div>

          <div className="form-group" data-testid="call-config-preview">
            <label className="form-label">{t('callConfig.preview.title')}</label>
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
              {outputSet && (
                <>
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
                </>
              )}
            </div>
            <PreviewResult cfg={cfg} tokens={previewTokens} hasTools={previewTools} output={outputSet ? previewOutput : ''} />
            {policies.some(p => p.enabled && p.type !== 'tokens') && <p className="call-config-note" data-testid="call-config-preview-mechanical">{t('callConfig.preview.mechanicalOnly')}</p>}
          </div>

          {warnings.map(w => <div key={w} className="call-config-warning" role="note" data-testid="call-config-incoherent">{w}</div>)}

          {errMsg && callConfigError(value) !== 'policy_model_required' && <div className="form-error" role="alert">{errMsg}</div>}

          {usageHref && (
            <p className="call-config-note" data-testid="call-config-evidence">
              {t('callConfig.evidence')}{' '}
              <Link to={usageHref}>{t('callConfig.evidenceLink')}</Link>
            </p>
          )}

          <AdvancedSettings forceOpen={advancedNeedsAttention} testId="call-config-advanced">
            {tokensOn && (
              <div data-testid="call-config-advanced-tokens">
                {subtitle('callConfig.advanced.thresholds')}
                <div className="call-config-thresholds">
                  {(['mediumFromTokens', 'highFromTokens'] as const).map(k => thresholdInput(k, String(CALL_DEFAULT_THRESHOLDS[k])))}
                  {(['mediumFromOutputTokens', 'highFromOutputTokens'] as const).map(k => thresholdInput(k, t('callConfig.outputThresholdUnused')))}
                </div>
                <p className="call-config-note" data-testid="call-config-output-thresholds">{t('callConfig.thresholdsHint')}</p>
              </div>
            )}
            {modelPolicies.map(p => {
              const i = policies.indexOf(p);
              return (
                <div key={p.type} data-testid={`call-config-advanced-${p.type}`}>
                  {subtitle(`callConfig.policies.type.${p.type}`)}
                  <label className="form-label" htmlFor={`cc-policy-${p.type}-timeout`}>{t('callConfig.policies.timeout')}</label>
                  <input
                    id={`cc-policy-${p.type}-timeout`}
                    className="form-input"
                    style={{ maxWidth: 170 }}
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
                  <span className="form-label">{t('callConfig.policies.reserves')}</span>
                  <ModelFallbackList
                    ids={policyModelIds(p).slice(1)}
                    onChange={ids => patchPolicy(i, { ids: [p.config?.model ?? '', ...ids] })}
                    options={modelOptions(models, p.type === 'decision' ? 'decision' : 'chat', policyModelIds(p).slice(1))}
                    taken={policyModelIds(p).slice(0, 1)}
                    modelsState={modelsState}
                    ariaLabel={`${t(`callConfig.policies.type.${p.type}`)} ${t('callConfig.policies.reserves')}`}
                    disabled={readOnly}
                    keepOne={false}
                    reservesOnly
                    testId={`call-config-fallback-${p.type}`}
                  />
                  <div data-testid={`call-config-policy-mode-${p.type}`} style={{ marginTop: 12 }}>
                    <Toggle
                      checked={p.config?.mode === 'values'}
                      disabled={readOnly}
                      label={t('callConfig.policies.mode')}
                      hint={p.config?.mode === 'values'
                        ? `${t('callConfig.policies.modeHint.values')}${ranges.maxOutputTokens ? ` ${t('callConfig.policies.modeRange', { min: ranges.maxOutputTokens[0], max: ranges.maxOutputTokens[1] })}` : ''}`
                        : t('callConfig.policies.modeHint.tier')}
                      onChange={on => patchPolicy(i, { mode: on ? 'values' : 'tier' })}
                    />
                  </div>
                </div>
              );
            })}
            {capOn && (
              <div data-testid="call-config-cap-range">
                {subtitle('callConfig.advanced.output')}
                <div className="call-config-thresholds">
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
              </div>
            )}
            <div data-testid="call-config-client-values">
              {subtitle('callConfig.advanced.client')}
              {CALL_SETTINGS.map(setting => (
                <div key={setting} data-testid={`call-config-override-${setting}`}>
                  <Toggle
                    checked={cfg.clientValues?.[setting] === 'override'}
                    disabled={readOnly}
                    label={`${t(`callConfig.setting.${setting}`)}: ${t('callConfig.apply.override')}`}
                    onChange={v => setOverride(setting, v)}
                  />
                </div>
              ))}
            </div>
          </AdvancedSettings>
        </>
      )}
    </div>
  );
}

/** "A request of N tokens would be called like this", with the same tier rule the service uses. */
function PreviewResult({ cfg, tokens, hasTools, output }: { cfg: CallConfig; tokens: string; hasTools: boolean; output: string }) {
  const { t } = useTranslation();
  if (callConfigInactiveReason(cfg) === 'no_policy') return <p className="call-config-note" data-testid="call-config-preview-result">{t('callConfig.warning.no_policy_enabled')}</p>;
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
