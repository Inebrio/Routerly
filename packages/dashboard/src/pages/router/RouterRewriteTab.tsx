import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ShieldOff } from 'lucide-react';
import { REWRITE_DEFAULTS, REWRITE_INTENSITIES, type RewriteConfig, type RewriteIntensity } from '@routerly/shared';
import { updateRouter, getModels, type Model } from '../../api';
import { modelsOfKind } from '../../utils/models';
import { useRouter } from './RouterLayout';
import { useAuth } from '../../AuthContext';
import { SearchableSelect } from '../../components/SearchableSelect';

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

/** Same job as the compactor tab (a per-router optional stage), same layout, permissions and save flow. */
export function RouterRewriteTab() {
  const { t } = useTranslation();
  const { router, setRouter } = useRouter();
  const { can } = useAuth();
  const canRead = can('optimizers:read');
  // A rewrite write is a router update that carries `rewrite`: it needs both permissions.
  const canManage = can('optimizers:manage') && can('router:write');

  const stored = router?.rewrite ?? null;
  const [enabled, setEnabled] = useState(stored?.enabled === true);
  const [modelId, setModelId] = useState('');
  const [intensity, setIntensity] = useState<RewriteIntensity>(REWRITE_DEFAULTS.intensity);
  const [nums, setNums] = useState<Record<NumKey, string>>({ timeoutMs: '', maxInputChars: '', maxOutputChars: '', streamBufferMaxChars: '', streamBufferTimeoutMs: '' });
  const [maxCost, setMaxCost] = useState('');
  const [models, setModels] = useState<Model[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!canRead) { setLoading(false); return; }
    getModels()
      .then(ms => setModels(modelsOfKind(ms, 'chat')))
      .catch(e => setErr(e instanceof Error ? e.message : t('routers.rewrite.errors.loadFailed')))
      .finally(() => setLoading(false));
  }, [canRead]);

  // Reload the form whenever the stored config changes (first load, after a save).
  useEffect(() => {
    /* v8 ignore next */
    if (!router) return;
    const c = router.rewrite;
    setEnabled(c?.enabled === true);
    setModelId(c?.modelId ?? '');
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

  async function save() {
    /* v8 ignore next */
    if (!router) return;
    setErr('');
    if (modelMissing) { setErr(t('routers.rewrite.errors.modelRequired')); return; }
    if (!numsValid) { setErr(t('routers.rewrite.errors.invalidNumber')); return; }
    const cfg: RewriteConfig = { enabled, intensity, ...(modelId ? { modelId } : {}) };
    for (const f of NUM_FIELDS) if (nums[f.key] !== '') cfg[f.key] = Number(nums[f.key]);
    if (maxCost !== '') cfg.maxExtraCostUsd = Number(maxCost);
    setSaving(true);
    try {
      const updated = await updateRouter(router.id, { name: router.name, models: router.models, rewrite: cfg });
      setRouter(updated);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('routers.rewrite.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  const intensityOptions = REWRITE_INTENSITIES.map(i => ({ value: i, label: t(`routers.rewrite.intensities.${i}`) }));
  const modelOptions = models.map(m => ({ value: m.id, label: m.id }));
  const defaultOf: Record<NumKey, number> = {
    timeoutMs: REWRITE_DEFAULTS.timeoutMs, maxInputChars: REWRITE_DEFAULTS.maxInputChars, maxOutputChars: REWRITE_DEFAULTS.maxOutputChars,
    streamBufferMaxChars: REWRITE_DEFAULTS.streamBufferMaxChars, streamBufferTimeoutMs: REWRITE_DEFAULTS.streamBufferTimeoutMs,
  };

  return (
    <form noValidate onSubmit={e => { e.preventDefault(); void save(); }} style={{ maxWidth: 800 }}>
      {err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}

      <div className="form-group">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <label className="form-label">{t('routers.rewrite.title')}</label>
          {canManage && enabled && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEnabled(false)}>
              {t('routers.rewrite.turnOff')}
            </button>
          )}
        </div>
        <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 12 }}>
          {t('routers.rewrite.description')}
        </p>

        {!enabled ? (
          <div className="empty-state" style={{ padding: '20px 0' }}>
            <p>{t('routers.rewrite.off')}</p>
            <p style={hint}>{t('routers.rewrite.offHint')}</p>
            {canManage && (
              <button type="button" className="btn btn-primary btn-sm" style={{ marginTop: 12 }} onClick={() => setEnabled(true)}>
                {t('routers.rewrite.enable')}
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="notice-info" style={{ marginBottom: 16 }}>{t('routers.rewrite.privacy')}</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16 }}>
              <div>
                <span style={fieldLabel}>{t('routers.rewrite.model')}</span>
                <SearchableSelect
                  ariaLabel={t('routers.rewrite.model')}
                  value={modelId}
                  onChange={setModelId}
                  clearable
                  placeholder={t('routers.rewrite.noModel')}
                  disabled={disabled}
                  options={modelOptions}
                />
                {modelMissing
                  ? <div style={{ ...hint, color: 'var(--danger)' }}>{t('routers.rewrite.errors.modelRequired')}</div>
                  : <div style={hint}>{t('routers.rewrite.modelHint')}</div>}
              </div>
              <div>
                <span style={fieldLabel}>{t('routers.rewrite.intensity')}</span>
                <SearchableSelect
                  ariaLabel={t('routers.rewrite.intensity')}
                  value={intensity}
                  onChange={v => setIntensity(v as RewriteIntensity)}
                  disabled={disabled}
                  options={intensityOptions}
                />
              </div>
              {NUM_FIELDS.map(f => (
                <div key={f.key}>
                  <label htmlFor={`rewrite-${f.key}`} style={fieldLabel}>{t(`routers.rewrite.${f.label}`)}</label>
                  <input
                    id={`rewrite-${f.key}`}
                    type="number"
                    min={1}
                    step={1}
                    className="form-input"
                    style={{ width: '100%', boxSizing: 'border-box' }}
                    placeholder={String(defaultOf[f.key])}
                    value={nums[f.key]}
                    disabled={disabled}
                    onChange={e => setNums(prev => ({ ...prev, [f.key]: e.target.value }))}
                  />
                </div>
              ))}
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
            <p style={{ ...hint, marginTop: 16 }}>{t('routers.rewrite.streamHint')}</p>
            <p style={hint}>{t('routers.rewrite.excluded')}</p>
          </>
        )}
      </div>

      {canManage && (enabled || stored) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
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
