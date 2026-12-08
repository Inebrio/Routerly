import { useTranslation } from 'react-i18next';
import type { AuxiliaryRequestsConfig, AuxiliaryServeWith } from '@routerly/shared';
import { Toggle } from '../../components/Toggle';
import { SegmentedChoice } from '../../components/SegmentedChoice';
import { SearchableSelect } from '../../components/SearchableSelect';
import { ModelFallbackList } from '../../components/ModelFallbackList';
import { ModelListNotice } from '../../components/BlockedModelNotice';
import { AdvancedSettings } from '../../components/AdvancedSettings';
import { ReadOnlyFieldset } from '../../components/ProfileDraftControls';
import { useModelList } from '../../hooks/useModelList';
import { modelOptions } from '../../utils/models';
import { DOCS_BASE } from '../connectShared';

const DOCS = `${DOCS_BASE}concepts/routing#accessory-requests-rule`;

/** Form state of the rule: the mode is '' until chosen (no preselection), `modelIds[0]` is the main model ('' while unset). */
export interface AuxiliaryForm { enabled: boolean; serveWith: AuxiliaryServeWith | ''; modelIds: string[] }

export const auxiliaryFormOf = (cfg: AuxiliaryRequestsConfig | undefined): AuxiliaryForm =>
  ({ enabled: cfg?.enabled === true, serveWith: cfg?.serveWith ?? '', modelIds: cfg?.modelIds ?? [] });

/** What the API stores for the form: off keeps the choice made, so turning it back on finds it. */
export function auxiliaryPayload(f: AuxiliaryForm): AuxiliaryRequestsConfig {
  const ids = f.modelIds.filter(Boolean);
  return {
    enabled: f.enabled,
    ...(f.serveWith ? { serveWith: f.serveWith } : {}),
    ...(f.serveWith === 'models' && ids.length ? { modelIds: ids } : {}),
  };
}

/** Why the form cannot be saved yet (translation key), or null. */
export function auxiliaryFormError(f: AuxiliaryForm): string | null {
  if (!f.enabled) return null;
  if (!f.serveWith) return 'routers.general.form.auxiliaryServeWithRequired';
  if (f.serveWith === 'models' && !f.modelIds[0]) return 'routers.general.form.auxiliaryModelRequired';
  return null;
}

interface Props {
  value: AuxiliaryForm;
  onChange: (next: AuxiliaryForm) => void;
  canWrite: boolean;
  /** Server `fields[]` of the last refused save, by path. */
  serverErrors: Record<string, string>;
}

/**
 * Accessory requests of a router (ROUT-1222): the rule that serves them without AI routing. Twins: the tool-loop
 * switch above it (label, hint with docs link, read-only fieldset) and CallConfigEditor (main model in view, reserves
 * in Advanced settings, opened by itself on a problem there).
 */
export function RouterAuxiliaryRequests({ value, onChange, canWrite, serverErrors }: Props) {
  const { t } = useTranslation();
  const { models, state } = useModelList(value.enabled && value.serveWith === 'models');
  const [main = '', ...reserves] = value.modelIds;
  const reserveOptions = modelOptions(models, 'chat', reserves);
  const errors = Object.entries(serverErrors).filter(([p]) => p === 'auxiliaryRequests' || p.startsWith('auxiliaryRequests.'));
  const isReserve = (p: string) => /modelIds\[[1-9]\d*\]/.test(p);
  const reservesNeedAttention = reserveOptions.some(o => o.blocked && reserves.includes(o.value)) || errors.some(([p]) => isReserve(p));
  const localError = auxiliaryFormError(value);
  const set = (patch: Partial<AuxiliaryForm>) => onChange({ ...value, ...patch });
  const errorLines = (list: [string, string][]) => list.map(([p, m]) => <div key={p} className="form-error" role="alert">{m}</div>);

  return (
    <div className="form-group" data-testid="auxiliary-requests">
      <label className="form-label">{t('routers.general.form.auxiliaryRequests')}</label>
      {/* The docs link stays outside the read-only fieldset: a reader without router:write can still follow it. */}
      <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
        {t('routers.general.form.auxiliaryRequestsHint')}{' '}
        <a href={DOCS} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)', textDecoration: 'none' }}>
          {t('help.docs.openLink')}
        </a>
      </p>
      <ReadOnlyFieldset readOnly={!canWrite}>
        <Toggle
          checked={value.enabled}
          disabled={!canWrite}
          onChange={enabled => set({ enabled })}
          label={t('routers.general.form.auxiliaryRequestsToggle')}
        />
        {value.enabled && (
          <div style={{ marginTop: 12 }}>
            <span className="form-label">{t('routers.general.form.auxiliaryServeWith')}</span>
            <SegmentedChoice<AuxiliaryServeWith | ''>
              label={t('routers.general.form.auxiliaryServeWith')}
              value={value.serveWith}
              disabled={!canWrite}
              onChange={serveWith => set({ serveWith })}
              options={[
                { key: 'client-model', label: t('routers.general.form.auxiliaryServeWithClient') },
                { key: 'models', label: t('routers.general.form.auxiliaryServeWithModels') },
              ]}
            />
            <p className="form-hint">{t('routers.general.form.auxiliaryClassifierHint')}</p>
            {value.serveWith === 'models' && (
              <div style={{ marginTop: 12, maxWidth: 420 }}>
                <label className="form-label">{t('common.routingPolicies.settings.model')}</label>
                <SearchableSelect
                  ariaLabel={t('common.routingPolicies.settings.model')}
                  placeholder={t('common.routingPolicies.selectModel')}
                  value={main}
                  clearable
                  disabled={!canWrite}
                  onChange={id => set({ modelIds: [id, ...reserves] })}
                  options={modelOptions(models, 'chat', main ? [main] : []).filter(o => !reserves.includes(o.value))}
                />
                <ModelListNotice state={state} empty={modelOptions(models, 'chat').every(o => o.blocked)} />
                <AdvancedSettings forceOpen={reservesNeedAttention} testId="auxiliary-advanced">
                  <div data-testid="auxiliary-reserves" style={{ marginTop: 8 }}>
                    <span className="form-label">{t('callConfig.policies.reserves')}</span>
                    <ModelFallbackList
                      ids={reserves}
                      onChange={ids => set({ modelIds: [main, ...ids] })}
                      options={reserveOptions}
                      taken={main ? [main] : []}
                      modelsState={state}
                      ariaLabel={`${t('routers.general.form.auxiliaryRequests')} ${t('callConfig.policies.reserves')}`}
                      disabled={!canWrite}
                      keepOne={false}
                      reservesOnly
                      testId="auxiliary-fallback"
                    />
                    {errorLines(errors.filter(([p]) => isReserve(p)))}
                  </div>
                </AdvancedSettings>
              </div>
            )}
            {localError && <div className="form-error" role="alert">{t(localError)}</div>}
          </div>
        )}
        {errorLines(errors.filter(([p]) => !isReserve(p)))}
      </ReadOnlyFieldset>
    </div>
  );
}
