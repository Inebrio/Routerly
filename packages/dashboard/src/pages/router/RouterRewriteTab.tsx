import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ShieldOff } from 'lucide-react';
import { REWRITE_DEFAULTS, REWRITE_INTENSITIES, type RewriteConfig, type RewriteIntensity } from '@routerly/shared';
import { updateRouter } from '../../api';
import { RevisionConflictNotice, isRevisionConflict } from '../../components/RevisionConflictNotice';
import { useModelList } from '../../hooks/useModelList';
import { modelOptions } from '../../utils/models';
import { useRouter } from './RouterLayout';
import { useAuth } from '../../AuthContext';
import { FeatureSwitch } from '../../components/FeatureSwitch';
import { SearchableSelect } from '../../components/SearchableSelect';
import { ModelFallbackList } from '../../components/ModelFallbackList';
import { AdvancedSettings } from '../../components/AdvancedSettings';

const fieldLabel = { fontSize: '0.75rem', color: 'var(--text-secondary)', marginBottom: 4, display: 'block' } as const;
const hint = { fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4, lineHeight: 1.45 } as const;

type NumKey = 'timeoutMs' | 'maxInputChars' | 'maxOutputChars' | 'streamBufferMaxChars' | 'streamBufferTimeoutMs';
const NUM_FIELDS: { key: NumKey; label: string }[] = [
  { key: 'timeoutMs', label: 'timeout' },
  { key: 'maxInputChars', label: 'maxInput' },
  { key: 'maxOutputChars', label: 'maxOutput' },
  { key: 'streamBufferMaxChars', label: 'streamMaxChars' },
  { key: 'streamBufferTimeoutMs', label: 'streamTimeout' },
];
// Settings grouped by purpose; each one has a line on what it does and its default.
const GROUPS: { id: 'limits' | 'streaming'; keys: NumKey[] }[] = [
  { id: 'limits', keys: ['timeoutMs', 'maxInputChars', 'maxOutputChars'] },
  { id: 'streaming', keys: ['streamBufferMaxChars', 'streamBufferTimeoutMs'] },
];
const labelOf = (k: NumKey) => NUM_FIELDS.find(f => f.key === k)!.label;

/** Same job as the compactor tab (a per-router optional stage), same layout, permissions and save flow. */
export function RouterRewriteTab() {
  const { t } = useTranslation();
  const { router, setRouter, reloadRouter } = useRouter();
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const { can } = useAuth();
  const canRead = can('optimizers:read');
  // A rewrite write is a router update that carries `rewrite`: it needs both permissions.
  const canManage = can('optimizers:manage') && can('router:write');

  const [enabled, setEnabled] = useState(router?.rewrite?.enabled === true);
  const [modelId, setModelId] = useState('');
  const [fallbackIds, setFallbackIds] = useState<string[]>([]);
  const [intensity, setIntensity] = useState<RewriteIntensity>(REWRITE_DEFAULTS.intensity);
  const [nums, setNums] = useState<Record<NumKey, string>>({ timeoutMs: '', maxInputChars: '', maxOutputChars: '', streamBufferMaxChars: '', streamBufferTimeoutMs: '' });
  const [maxCost, setMaxCost] = useState('');
  const canReadModels = canRead && can('model:read');
  const { models, state: modelsState } = useModelList(canReadModels);
  const loading = canReadModels && modelsState === 'loading';
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (modelsState === 'error') setErr(t('routers.rewrite.errors.loadFailed'));
  }, [modelsState]);

  // Reload the form whenever the stored config changes (first load, after a save).
  useEffect(() => {
    /* v8 ignore next */
    if (!router) return;
    const c = router.rewrite;
    setEnabled(c?.enabled === true);
    setModelId(c?.modelId ?? '');
    setFallbackIds(c?.fallbackModelIds ?? []);
    setIntensity(c?.intensity ?? REWRITE_DEFAULTS.intensity);
    setNums({
      timeoutMs: c?.timeoutMs?.toString() ?? '',
      maxInputChars: c?.maxInputChars?.toString() ?? '',
      maxOutputChars: c?.maxOutputChars?.toString() ?? '',
      streamBufferMaxChars: c?.streamBufferMaxChars?.toString() ?? '',
      streamBufferTimeoutMs: c?.streamBufferTimeoutMs?.toString() ?? '',
    });
    setMaxCost(c?.maxExtraCostUsd?.toString() ?? '');
  }, [router?.rewrite]);

  if (!canRead) {
    return (
      <div className="empty-state" style={{ maxWidth: 800 }}>
        <ShieldOff size={40} />
        <p>{t('routers.rewrite.noPermission')}</p>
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

  const disabled = !canManage;
  const positive = (v: string) => v === '' || (Number.isFinite(Number(v)) && Number(v) > 0);
  const numsValid = NUM_FIELDS.every(f => positive(nums[f.key])) && positive(maxCost);
  const modelMissing = enabled && modelId === '';
  const modelIds = modelId ? [modelId, ...fallbackIds] : [];

  async function save() {
    /* v8 ignore next */
    if (!router) return;
    setErr('');
    if (modelMissing) { setErr(t('routers.rewrite.errors.modelRequired')); return; }
    if (!numsValid) { setErr(t('routers.rewrite.errors.invalidNumber')); return; }
    const cfg: RewriteConfig = { enabled, intensity, ...(modelId ? { modelId } : {}), ...(modelId && fallbackIds.length ? { fallbackModelIds: fallbackIds } : {}) };
    for (const f of NUM_FIELDS) if (nums[f.key] !== '') cfg[f.key] = Number(nums[f.key]);
    if (maxCost !== '') cfg.maxExtraCostUsd = Number(maxCost);
    setSaving(true);
    try {
      const updated = await updateRouter(router.id, { revision: router.revision, name: router.name, models: router.models, rewrite: cfg });
      setRouter(updated);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (e) {
      // The form stays as typed; the notice offers the reload (remounts this tab from the stored router).
      if (isRevisionConflict(e)) { setConflict(true); return; }
      setErr(e instanceof Error ? e.message : t('routers.rewrite.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  const intensityOptions = REWRITE_INTENSITIES.map(i => ({ value: i, label: t(`routers.rewrite.intensities.${i}`) }));
  const defaultOf: Record<NumKey, number> = {
    timeoutMs: REWRITE_DEFAULTS.timeoutMs, maxInputChars: REWRITE_DEFAULTS.maxInputChars, maxOutputChars: REWRITE_DEFAULTS.maxOutputChars,
    streamBufferMaxChars: REWRITE_DEFAULTS.streamBufferMaxChars, streamBufferTimeoutMs: REWRITE_DEFAULTS.streamBufferTimeoutMs,
  };

  const numField = (k: NumKey) => (
    <div key={k}>
      <label htmlFor={`rewrite-${k}`} style={fieldLabel}>{t(`routers.rewrite.${labelOf(k)}`)}</label>
      <input
        id={`rewrite-${k}`}
        type="number"
        min={1}
        step={1}
        className="form-input"
        style={{ width: '100%', boxSizing: 'border-box' }}
        placeholder={String(defaultOf[k])}
        value={nums[k]}
        disabled={disabled}
        onChange={e => setNums(prev => ({ ...prev, [k]: e.target.value }))}
      />
      <div style={hint}>{t(`routers.rewrite.${labelOf(k)}Hint`)} {t('routers.rewrite.defaultValue', { value: defaultOf[k] })}</div>
    </div>
  );
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16, marginTop: 12 } as const;

  return (
    <form noValidate onSubmit={e => { e.preventDefault(); void save(); }} style={{ maxWidth: 800 }}>
      {conflict
        ? <RevisionConflictNotice reloading={reloading} onReload={() => { setReloading(true); void reloadRouter().finally(() => setReloading(false)); }} />
        : err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}

      <FeatureSwitch
        testId="rewrite-master"
        heading={<label className="form-label">{t('routers.rewrite.title')}</label>}
        description={<p className="call-config-note">{t('routers.rewrite.description')}</p>}
        label={t('routers.rewrite.policies.answer.title')}
        checked={enabled}
        disabled={disabled}
        onChange={setEnabled}
        offNote={t('routers.rewrite.policies.answer.description')}
      />

      {enabled && (
        <>
          <div className="form-group" data-testid="rewrite-section-model">
            <label className="form-label">{t('routers.rewrite.model')}</label>
            <ModelFallbackList
              ids={modelIds}
              onChange={ids => { setModelId(ids[0] ?? ''); setFallbackIds(ids.slice(1)); }}
              options={modelOptions(models, 'chat', modelIds)}
              modelsState={modelsState}
              ariaLabel={t('routers.rewrite.model')}
              disabled={disabled}
              keepOne={false}
              testId="rewrite-fallback"
            />
            {modelMissing
              ? <div style={{ ...hint, color: 'var(--danger)' }}>{t('routers.rewrite.errors.modelRequired')}</div>
              : <div style={hint}>{t('routers.rewrite.modelHint')}</div>}
          </div>

          <div className="form-group" data-testid="rewrite-section-intensity">
            <label className="form-label">{t('routers.rewrite.intensity')}</label>
            <div style={{ maxWidth: 420 }}>
              <SearchableSelect
                ariaLabel={t('routers.rewrite.intensity')}
                value={intensity}
                onChange={v => setIntensity(v as RewriteIntensity)}
                disabled={disabled}
                options={intensityOptions}
              />
              <div style={hint}>{t('routers.rewrite.intensityHint')} {t('routers.rewrite.defaultValue', { value: t(`routers.rewrite.intensities.${REWRITE_DEFAULTS.intensity}`) })}</div>
            </div>
          </div>

          <div className="notice-info" style={{ marginBottom: 16 }}>{t('routers.rewrite.privacy')}</div>

          <AdvancedSettings forceOpen={!numsValid} testId="rewrite-advanced">
            {GROUPS.map(g => (
              <div style={{ marginBottom: 16 }} key={g.id} data-testid={`rewrite-group-${g.id}`}>
                <span className="form-label">{t(`routers.rewrite.groups.${g.id}.title`)}</span>
                <div style={grid}>{g.keys.map(numField)}</div>
              </div>
            ))}
            <div style={{ marginBottom: 16 }} data-testid="rewrite-group-cost">
              <span className="form-label">{t('routers.rewrite.groups.cost.title')}</span>
              <div style={grid}>
                <div>
                  <label htmlFor="rewrite-maxCost" style={fieldLabel}>{t('routers.rewrite.maxCost')}</label>
                  <input
                    id="rewrite-maxCost"
                    type="number"
                    min={0}
                    step="any"
                    className="form-input"
                    style={{ width: '100%', boxSizing: 'border-box' }}
                    value={maxCost}
                    disabled={disabled}
                    onChange={e => setMaxCost(e.target.value)}
                  />
                  <div style={hint}>{t('routers.rewrite.maxCostHint')}</div>
                </div>
              </div>
            </div>
            <p style={hint}>{t('routers.rewrite.streamHint')}</p>
            <p style={hint}>{t('routers.rewrite.excluded')}</p>
          </AdvancedSettings>
        </>
      )}

      {canManage && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 24 }}>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? t('routers.rewrite.saving') : t('routers.rewrite.save')}
          </button>
          {saved && (
            <span style={{ display: 'flex', alignItems: 'center', gap: 4, color: 'var(--success)', fontSize: '0.85rem' }}>
              <Check size={16} /> {t('routers.rewrite.saved')}
            </span>
          )}
        </div>
      )}
    </form>
  );
}
