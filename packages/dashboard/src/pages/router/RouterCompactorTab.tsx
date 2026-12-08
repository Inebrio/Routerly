import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ShieldOff } from 'lucide-react';
import {
  COMPACTOR_CACHE_TRIGGER_PERCENT,
  COMPACTOR_CATALOG,
  COMPACTOR_DEFAULT_TARGET_PERCENT,
  COMPACTOR_POLICY_IDS,
  type CompactorConfig,
  type CompactorMode,
  type CompactorPolicyId,
  type CompactorPolicyStep,
  type OptimizerClass,
} from '@routerly/shared';
import { updateRouter } from '../../api';
import { RevisionConflictNotice, isRevisionConflict } from '../../components/RevisionConflictNotice';
import { modelOptions } from '../../utils/models';
import { useModelList } from '../../hooks/useModelList';
import { ModelListNotice } from '../../components/BlockedModelNotice';
import { useRouter } from './RouterLayout';
import { useAuth } from '../../AuthContext';
import { SearchableSelect } from '../../components/SearchableSelect';
import { SortableList } from '../../components/SortableList';
import { AdvancedSettings } from '../../components/AdvancedSettings';
import { ModelFallbackList } from '../../components/ModelFallbackList';
import { Toggle } from '../../components/Toggle';
import { FeatureSwitch } from '../../components/FeatureSwitch';
import { CacheProtectionNotice } from '../../components/CacheProtectionNotice';
import { useRouterCacheSettings } from '../../hooks/useRouterCacheSettings';

const MODES: CompactorMode[] = ['never', 'if-needed', 'over-threshold', 'always'];

/** What "Enable" starts from: every policy listed, least to most destructive, the lossy ones off. */
const STARTER_POLICIES: CompactorPolicyStep[] = COMPACTOR_POLICY_IDS.map(id => ({
  id,
  enabled: COMPACTOR_CATALOG[id].klass !== 'lossy',
}));

/** The stored list completed with the policies not listed yet (off, after the others): all of them are always visible and orderable, like CallConfigEditor. */
const allPolicies = (list: CompactorPolicyStep[]): CompactorPolicyStep[] => [
  ...list,
  ...COMPACTOR_POLICY_IDS.filter(id => !list.some(p => p.id === id)).map((id): CompactorPolicyStep => ({ id, enabled: false })),
];

const fieldLabel = { fontSize: '0.75rem', color: 'var(--text-secondary)', marginBottom: 4, display: 'block' } as const;
const hint = { fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4, lineHeight: 1.45 } as const;

export function RouterCompactorTab() {
  const { t } = useTranslation();
  const { router, setRouter, reloadRouter } = useRouter();
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const { can } = useAuth();
  const canRead = can('optimizers:read');
  // A compactor write is a router update that carries `compactor`: it needs both permissions.
  const canManage = can('optimizers:manage') && can('router:write');
  const canReadModels = canRead && can('model:read');
  const { models, state: modelsState } = useModelList(canReadModels);
  const loading = canReadModels && modelsState === 'loading';
  const cache = useRouterCacheSettings(canRead ? router : null);

  const stored = router?.compactor ?? null;
  const [enabled, setEnabled] = useState(stored?.enabled === true);
  const [contextCheck, setContextCheck] = useState(true);
  const [mode, setMode] = useState<CompactorMode>('if-needed');
  const [target, setTarget] = useState(String(COMPACTOR_DEFAULT_TARGET_PERCENT));
  const [summaryModelId, setSummaryModelId] = useState('');
  const [summaryFallbackIds, setSummaryFallbackIds] = useState<string[]>([]);
  const [policies, setPolicies] = useState<CompactorPolicyStep[]>([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (modelsState === 'error') setErr(t('routers.compactor.errors.loadFailed'));
  }, [modelsState]);

  // Reload the form whenever the stored config changes (first load, after a save).
  useEffect(() => {
    /* v8 ignore next */
    if (!router) return;
    const c = router.compactor;
    setEnabled(c?.enabled === true);
    setContextCheck(c?.contextCheck ?? true);
    setMode(c?.mode ?? 'if-needed');
    setTarget(String(c?.targetPercent ?? COMPACTOR_DEFAULT_TARGET_PERCENT));
    setSummaryModelId(c?.summaryModelId ?? '');
    setSummaryFallbackIds(c?.summaryFallbackModelIds ?? []);
    setPolicies(allPolicies(c?.policies ?? STARTER_POLICIES));
  }, [router?.compactor]);

  if (!canRead) {
    return (
      <div className="empty-state" style={{ maxWidth: 800 }}>
        <ShieldOff size={40} />
        <p>{t('routers.compactor.noPermission')}</p>
      </div>
    );
  }

  if (loading) {
    return (
      <div style={{ maxWidth: 768, animation: 'fade-in 0.2s ease' }} className="loading-center">
        <div className="spinner" />
      </div>
    );
  }

  const summaryOn = policies.some(p => p.id === 'llm-summary' && p.enabled);
  const targetNum = Number(target);
  const targetValid = Number.isInteger(targetNum) && targetNum >= 10 && targetNum <= 100;
  const summaryMissing = summaryOn && summaryModelId === '';
  // ROUT-1069: on a router that inhibits cache rewrites these two modes wait for the context limit.
  // Said unless the service tells that no model of the router has prompt cache; a failed read keeps the (conditional) sentence.
  const cacheMayApply = cache.state === 'error' || cache.data?.models.some(m => m.hasPromptCache !== false) === true;
  const waitsForLimit = cacheMayApply && (mode === 'always' || mode === 'over-threshold');
  const cacheTriggerPercent = Math.max(targetValid ? targetNum : COMPACTOR_DEFAULT_TARGET_PERCENT, COMPACTOR_CACHE_TRIGGER_PERCENT);
  // A custom value must be visible: the advanced section opens by itself (no hidden state).
  const advancedNeedsAttention = !targetValid || !contextCheck || targetNum !== COMPACTOR_DEFAULT_TARGET_PERCENT || policies.some(p => p.keep !== undefined) || summaryFallbackIds.length > 0;
  const disabled = !canManage;

  const patchPolicy = (idx: number, patch: Partial<CompactorPolicyStep>) =>
    setPolicies(prev => prev.map((p, i) => (i === idx ? { ...p, ...patch } : p)));
  const setKeep = (idx: number, value: string) =>
    setPolicies(prev => prev.map((p, i) => {
      if (i !== idx) return p;
      const { keep: _keep, ...rest } = p;
      return value === '' ? rest : { ...rest, keep: Number(value) };
    }));

  async function save() {
    /* v8 ignore next */
    if (!router) return;
    setErr('');
    if (enabled && !targetValid) { setErr(t('routers.compactor.errors.targetRange')); return; }
    if (enabled && summaryMissing) { setErr(t('routers.compactor.errors.summaryModelRequired')); return; }
    // Off keeps the saved block: only its flag changes (ROUT-926). Unsaved edits to the body are dropped, like FeatureSwitch does.
    const compactor: CompactorConfig | null = enabled
      ? {
          enabled: true,
          contextCheck,
          mode,
          targetPercent: targetNum,
          ...(summaryModelId ? { summaryModelId } : {}),
          ...(summaryFallbackIds.length ? { summaryFallbackModelIds: summaryFallbackIds } : {}),
          policies,
        }
      : stored && { ...stored, enabled: false };
    setSaving(true);
    try {
      const updated = await updateRouter(router.id, { revision: router.revision, name: router.name, models: router.models, compactor });
      setRouter(updated);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (e) {
      // The form stays as typed; the notice offers the reload (remounts this tab from the stored router).
      if (isRevisionConflict(e)) { setConflict(true); return; }
      setErr(e instanceof Error ? e.message : t('routers.compactor.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  const modeOptions = MODES.map(m => ({ value: m, label: t(`routers.compactor.modes.${m}`) }));
  const summaryOptions = modelOptions(models, 'chat', [summaryModelId]);

  const polName = (id: CompactorPolicyId) => t(`routers.compactor.policy.${id}.label`, { defaultValue: COMPACTOR_CATALOG[id].label });
  const polDesc = (id: CompactorPolicyId) => t(`routers.compactor.policy.${id}.description`, { defaultValue: COMPACTOR_CATALOG[id].description });
  const klassBadge = (k: OptimizerClass) => (
    <span className="badge badge-neutral">{t(`routers.compactor.class.${k}`)}</span>
  );

  return (
    <form onSubmit={e => { e.preventDefault(); void save(); }} style={{ maxWidth: 800 }}>
      {conflict
        ? <RevisionConflictNotice reloading={reloading} onReload={() => { setReloading(true); void reloadRouter().finally(() => setReloading(false)); }} />
        : err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}

      <FeatureSwitch
        testId="compactor-master"
        heading={<label className="form-label">{t('routers.compactor.title')}</label>}
        description={<p className="call-config-note">{t('routers.compactor.description')}</p>}
        label={t('routers.compactor.enable')}
        checked={enabled}
        disabled={disabled}
        onChange={setEnabled}
        offNote={t('routers.compactor.offHint')}
      />

      {enabled && (
        <>
          <div className="form-group" data-testid="compactor-section-when">
            <label className="form-label">{t('routers.compactor.mode')}</label>
            <div style={{ maxWidth: 420 }}>
              <SearchableSelect
                ariaLabel={t('routers.compactor.mode')}
                value={mode}
                onChange={v => setMode(v as CompactorMode)}
                disabled={disabled}
                options={modeOptions}
              />
              <div style={hint}>{t(`routers.compactor.modeHints.${mode}`)} {t('routers.compactor.modeDefault')}</div>
              {waitsForLimit && router && (
                <div style={{ marginTop: 8 }}>
                  <CacheProtectionNotice routerId={router.id} testId="compactor-cache-hint">
                    {t('routers.compactor.cacheHint', { value: cacheTriggerPercent })}
                  </CacheProtectionNotice>
                </div>
              )}
            </div>
          </div>

          <div className="form-group" data-testid="compactor-section-policies">
            <label className="form-label">{t('routers.compactor.policies.title')}</label>
            <p className="call-config-note">{t('routers.compactor.policies.subtitle')}</p>
            <SortableList
              items={policies}
              getKey={p => p.id}
              onChange={setPolicies}
              disabled={disabled}
              ariaLabel={t('routers.compactor.policies.title')}
              renderItem={(p, idx) => {
                const meta = COMPACTOR_CATALOG[p.id];
                return (
                  <div data-testid={`compactor-policy-${p.id}`}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <Toggle
                        checked={p.enabled}
                        disabled={disabled}
                        label={polName(p.id)}
                        onChange={() => patchPolicy(idx, { enabled: !p.enabled })}
                      />
                      {klassBadge(meta.klass)}
                      <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                        {t(p.enabled ? 'routers.compactor.policies.on' : 'routers.compactor.policies.off')}
                      </span>
                    </div>
                    <div style={{ ...hint, marginTop: 2 }}>{polDesc(p.id)}</div>
                    {p.id === 'llm-summary' && (
                      <div style={{ marginTop: 8, maxWidth: 360 }}>
                        <span style={fieldLabel}>{t('routers.compactor.summaryModel')}</span>
                        <SearchableSelect
                          ariaLabel={t('routers.compactor.summaryModel')}
                          value={summaryModelId}
                          onChange={setSummaryModelId}
                          clearable
                          placeholder={t('routers.compactor.noSummaryModel')}
                          disabled={disabled || !p.enabled}
                          options={summaryOptions}
                        />
                        <ModelListNotice state={modelsState} empty={modelOptions(models, 'chat').every(o => o.blocked)} />
                        {summaryMissing && <div style={{ ...hint, color: 'var(--danger)' }}>{t('routers.compactor.errors.summaryModelRequired')}</div>}
                      </div>
                    )}
                  </div>
                );
              }}
            />
          </div>

          <AdvancedSettings forceOpen={advancedNeedsAttention} testId="compactor-advanced">
            <div data-testid="compactor-section-check" style={{ marginBottom: 16 }}>
              <Toggle
                checked={contextCheck}
                disabled={disabled}
                label={t('routers.compactor.contextCheck.label')}
                hint={t('routers.compactor.contextCheck.hint')}
                onChange={setContextCheck}
              />
            </div>
            <div style={{ marginBottom: 16, maxWidth: 280 }}>
              <label htmlFor="compactor-target" style={fieldLabel}>{t('routers.compactor.target')}</label>
              <input
                id="compactor-target"
                type="number"
                min={10}
                max={100}
                step={1}
                className="form-input"
                style={{ width: '100%', boxSizing: 'border-box' }}
                value={target}
                disabled={disabled}
                onChange={e => setTarget(e.target.value)}
              />
              {targetValid
                ? <div style={hint}>{t('routers.compactor.targetHint', { value: COMPACTOR_DEFAULT_TARGET_PERCENT })}</div>
                : <div style={{ ...hint, color: 'var(--danger)' }}>{t('routers.compactor.errors.targetRange')}</div>}
            </div>
            <div data-testid="compactor-keep">
              <span style={fieldLabel}>{t('routers.compactor.policies.keep')}</span>
              <div style={hint}>{t('routers.compactor.policies.keepHint')}</div>
              {policies.map((p, idx) => (
                <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                  <label htmlFor={`compactor-keep-${p.id}`} className="form-label" style={{ margin: 0, minWidth: 160 }}>{polName(p.id)}</label>
                  <input
                    id={`compactor-keep-${p.id}`}
                    type="number"
                    min={0}
                    step={1}
                    className="form-input"
                    placeholder={t('routers.compactor.policies.keepAuto')}
                    disabled={disabled}
                    style={{ width: 110 }}
                    value={p.keep ?? ''}
                    onChange={e => setKeep(idx, e.target.value)}
                  />
                </div>
              ))}
            </div>
            <div data-testid="compactor-summary-reserves" style={{ marginTop: 16, maxWidth: 420 }}>
              <span style={fieldLabel}>{t('routers.compactor.summaryFallbacks')}</span>
              <div style={hint}>{t('routers.compactor.summaryFallbacksHint')}</div>
              <ModelFallbackList
                ids={summaryFallbackIds}
                onChange={setSummaryFallbackIds}
                options={modelOptions(models, 'chat', summaryFallbackIds)}
                taken={summaryModelId ? [summaryModelId] : []}
                modelsState={modelsState}
                ariaLabel={t('routers.compactor.summaryFallbacks')}
                disabled={disabled || !summaryOn}
                keepOne={false}
                reservesOnly
                testId="compactor-summary-fallback"
              />
            </div>
          </AdvancedSettings>
        </>
      )}

      {canManage && (enabled || stored) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 24 }}>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? t('routers.compactor.saving') : t('routers.compactor.save')}
          </button>
          {saved && (
            <span style={{ display: 'flex', alignItems: 'center', gap: 4, color: 'var(--success)', fontSize: '0.85rem' }}>
              <Check size={16} /> {t('routers.compactor.saved')}
            </span>
          )}
        </div>
      )}
    </form>
  );
}
