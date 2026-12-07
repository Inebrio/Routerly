import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { CALL_POLICY_DEFAULT_TIMEOUT_MS, DECISION_POLICY_MIN_CONFIDENCE, DECISION_POLICY_MODES, type DecisionPolicyConfig, type DecisionPolicyMode } from '@routerly/shared';
import type { Model } from '../api';
import type { ModelsState } from '../hooks/useModelList';
import { modelOptions, modelsOfKind } from '../utils/models';
import { SearchableSelect } from './SearchableSelect';
import { ModelFallbackList } from './ModelFallbackList';
import { ModelListNotice } from './BlockedModelNotice';
import { AdvancedSettings } from './AdvancedSettings';
import { DecisionEgressNoticeFor } from './DecisionEgressNotice';
import { EmptyState } from './EmptyState';
import { FormField } from './FormField';
import { IntentsEditor, type IntentsMap } from './IntentsEditor';
import { decisionPolicyProblems } from './routingPolicyValidation';

const MODE_LABEL_KEY: Record<DecisionPolicyMode, string> = {
  models: 'common.routingPolicies.settings.modeModels',
  intents: 'common.routingPolicies.settings.modeIntents',
};

interface DecisionPolicyFieldsProps {
  /** The policy config as stored (every key optional until the operator sets it). */
  config: Partial<DecisionPolicyConfig>;
  /** Writes the keys given; a key set to undefined is left out of the saved config. */
  onChange: (patch: Record<string, unknown>) => void;
  models: Model[] | undefined;
  modelsState: ModelsState;
  idx: number;
  /** Profiles: the intents pick their candidate models here. */
  pickIntentModels?: boolean;
}

/**
 * Form of the `decision` routing policy (ROUT-896). In view: the decision model, the way it judges (Models / Intents
 * segmented control) and what that way needs. Reserves, confidence threshold and wait time sit in Advanced settings
 * (L13). The per-model guidance is set on the target models of the router's Routing tab and is read in mode models.
 */
export function DecisionPolicyFields({ config, onChange, models, modelsState, idx, pickIntentModels = false }: DecisionPolicyFieldsProps) {
  const { t } = useTranslation();
  const mode = config.mode;
  const reserves = config.fallbackModelIds ?? [];
  const hasDecisionModels = modelsOfKind(models ?? [], 'decision').length > 0;
  const modelOpts = modelOptions(models, 'decision', [config.model ?? '', ...reserves].filter(Boolean));
  const customised = config.timeoutMs !== undefined || config.minConfidence !== undefined || reserves.length > 0;
  const problems = decisionPolicyProblems(config);
  const errorOf = (field: string) => problems.filter(p => p.field === field).map(p => <div key={field} className="form-error" role="alert">{t(p.key, p.params)}</div>);
  const intentErrors: Record<string, string> = {};
  for (const p of problems) if (p.intent !== undefined) intentErrors[p.intent] = [intentErrors[p.intent], t(p.key, p.params)].filter(Boolean).join(' ');
  const percent = Math.round((config.minConfidence ?? DECISION_POLICY_MIN_CONFIDENCE) * 100);

  return (
    <>
      <div data-testid={`decision-model-${idx}`}>
        <label className="form-label">{t('common.routingPolicies.settings.model')}</label>
        {modelsState === 'loaded' && !hasDecisionModels ? (
          <EmptyState
            compact
            title={t('common.rankingAlgorithm.noDecisionModel')}
            actions={<Link to="/dashboard/models/new" className="btn btn-secondary btn-sm">{t('common.routingPolicies.decision.addModel')}</Link>}
          />
        ) : (
          <>
            <SearchableSelect
              style={{ maxWidth: 420 }}
              ariaLabel={t('common.routingPolicies.settings.model')}
              placeholder={t('common.routingPolicies.selectModel')}
              value={config.model ?? ''}
              clearable
              onChange={id => onChange({ model: id || undefined })}
              options={modelOpts.filter(o => !reserves.includes(o.value))}
            />
            <ModelListNotice state={modelsState} empty={modelOpts.every(o => o.blocked)} />
            {errorOf('model')}
            <div style={{ marginTop: 8 }}><DecisionEgressNoticeFor models={models} ids={[config.model ?? '', ...reserves].filter(Boolean)} /></div>
          </>
        )}
      </div>

      <div>
        <label className="form-label" id={`decision-mode-label-${idx}`}>{t('common.routingPolicies.settings.mode')}</label>
        <div className="segmented" role="group" aria-labelledby={`decision-mode-label-${idx}`} data-testid={`decision-mode-${idx}`}>
          {DECISION_POLICY_MODES.map(m => (
            <button
              key={m}
              type="button"
              className={`segmented-item${mode === m ? ' is-active' : ''}`}
              aria-pressed={mode === m}
              onClick={() => onChange({ mode: m })}
            >
              {t(MODE_LABEL_KEY[m])}
            </button>
          ))}
        </div>
        <p className="form-hint">
          {mode === 'intents' ? t('common.routingPolicies.decision.intentsModeHint') : mode === 'models' ? t('common.routingPolicies.decision.modelsHint') : t('common.routingPolicies.decision.modePick')}
        </p>
        {mode === 'models' && <p className="form-hint">{t('common.routingPolicies.decision.guidanceHint')}</p>}
        {errorOf('mode')}
      </div>

      {mode === 'intents' && (
        <div>
          <IntentsEditor
            testId={`decision-intents-${idx}`}
            intents={(config.intents ?? {}) as IntentsMap}
            onChange={intents => onChange({ intents })}
            hint={t(pickIntentModels ? 'common.routingPolicies.decision.intentsProfileHint' : 'common.routingPolicies.decision.intentsHint')}
            errors={intentErrors}
            {...(pickIntentModels && { modelPool: models })}
          />
          {errorOf('intents')}
        </div>
      )}

      <AdvancedSettings testId={`decision-advanced-${idx}`} forceOpen={customised}>
        <div className="stack" style={{ gap: 16 }}>
          <div>
            <label className="form-label">{t('callConfig.policies.reserves')}</label>
            <ModelFallbackList
              ids={reserves}
              onChange={ids => onChange({ fallbackModelIds: ids.length ? ids : undefined })}
              options={modelOpts}
              taken={config.model ? [config.model] : []}
              modelsState={modelsState}
              ariaLabel={t('callConfig.policies.reserves')}
              keepOne={false}
              reservesOnly
              testId="decision-fallback"
            />
          </div>
          <FormField label={t('common.routingPolicies.settings.minConfidence')} suffix="%" hint={t('common.routingPolicies.decision.minConfidenceHint')}>
            <input
              type="number"
              className="form-input"
              min={0}
              max={100}
              step={5}
              style={{ maxWidth: 170 }}
              placeholder={String(Math.round(DECISION_POLICY_MIN_CONFIDENCE * 100))}
              value={config.minConfidence === undefined ? '' : percent}
              onChange={e => {
                const v = e.target.value === '' ? NaN : Number(e.target.value);
                onChange({ minConfidence: Number.isFinite(v) ? Math.min(100, Math.max(0, v)) / 100 : undefined });
              }}
              onMouseDown={e => e.stopPropagation()}
            />
          </FormField>
          <FormField label={t('common.routingPolicies.settings.timeoutMs')} hint={t('callConfig.policies.timeoutHint')}>
            <input
              type="number"
              className="form-input"
              min={500}
              max={120000}
              step={100}
              style={{ maxWidth: 170 }}
              placeholder={String(CALL_POLICY_DEFAULT_TIMEOUT_MS)}
              value={config.timeoutMs ?? ''}
              onChange={e => onChange({ timeoutMs: e.target.value === '' ? undefined : Number(e.target.value) })}
              onMouseDown={e => e.stopPropagation()}
            />
          </FormField>
        </div>
      </AdvancedSettings>
    </>
  );
}
