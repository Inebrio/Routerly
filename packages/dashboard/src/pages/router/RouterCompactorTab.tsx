import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, Check, ShieldOff, X } from 'lucide-react';
import {
  COMPACTOR_CATALOG,
  COMPACTOR_POLICY_IDS,
  type CompactorConfig,
  type CompactorMode,
  type CompactorPolicyId,
  type CompactorPolicyStep,
  type OptimizerClass,
} from '@routerly/shared';
import { updateRouter, getModels, type Model } from '../../api';
import { modelsOfKind } from '../../utils/models';
import { useRouter } from './RouterLayout';
import { useAuth } from '../../AuthContext';
import { SearchableSelect } from '../../components/SearchableSelect';

const MODES: CompactorMode[] = ['never', 'if-needed', 'over-threshold', 'always'];
const CLASSES: OptimizerClass[] = ['lossless', 'recoverable', 'lossy'];
const DEFAULT_CLASSES: OptimizerClass[] = ['lossless', 'recoverable'];

/** Reversibility, same colours as the optimizer pipeline. */
const KLASS_COLOR: Record<OptimizerClass, string> = {
  lossless: 'var(--success)',
  recoverable: 'var(--primary)',
  lossy: 'var(--warning)',
};

/** What "Enable" starts from: every policy listed, least to most destructive, the lossy ones off. */
const STARTER_POLICIES: CompactorPolicyStep[] = COMPACTOR_POLICY_IDS.map(id => ({
  id,
  enabled: COMPACTOR_CATALOG[id].klass !== 'lossy',
}));

const fieldLabel = { fontSize: '0.75rem', color: 'var(--text-secondary)', marginBottom: 4, display: 'block' } as const;
const hint = { fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4, lineHeight: 1.45 } as const;
const card = {
  border: '1px solid var(--border)', borderRadius: 8, padding: 16, marginBottom: 16, background: 'var(--surface)',
} as const;

export function RouterCompactorTab() {
  const { t } = useTranslation();
  const { router, setRouter } = useRouter();
  const { can } = useAuth();
  const canRead = can('optimizers:read');
  // A compactor write is a router update that carries `compactor`: it needs both permissions.
  const canManage = can('optimizers:manage') && can('router:write');

  const stored = router?.compactor ?? null;
  const [enabled, setEnabled] = useState(stored !== null);
  const [contextCheck, setContextCheck] = useState(true);
  const [mode, setMode] = useState<CompactorMode>('if-needed');
  const [target, setTarget] = useState('80');
  const [classes, setClasses] = useState<OptimizerClass[]>(DEFAULT_CLASSES);
  const [summaryModelId, setSummaryModelId] = useState('');
  const [policies, setPolicies] = useState<CompactorPolicyStep[]>([]);
  const [models, setModels] = useState<Model[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!canRead) { setLoading(false); return; }
    getModels()
      .then(ms => setModels(modelsOfKind(ms, 'chat')))
      .catch(e => setErr(e instanceof Error ? e.message : t('routers.compactor.errors.loadFailed')))
      .finally(() => setLoading(false));
  }, [canRead]);

  // Reload the form whenever the stored config changes (first load, after a save).
  useEffect(() => {
    /* v8 ignore next */
    if (!router) return;
    const c = router.compactor;
    setEnabled(!!c);
    setContextCheck(c?.contextCheck ?? true);
    setMode(c?.mode ?? 'if-needed');
    setTarget(String(c?.targetPercent ?? 80));
    setClasses(c?.allowedClasses ?? DEFAULT_CLASSES);
    setSummaryModelId(c?.summaryModelId ?? '');
    setPolicies(c?.policies ?? STARTER_POLICIES);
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
  const missing = COMPACTOR_POLICY_IDS.filter(id => !policies.some(p => p.id === id));
  const disabled = !canManage;

  const patchPolicy = (idx: number, patch: Partial<CompactorPolicyStep>) =>
    setPolicies(prev => prev.map((p, i) => (i === idx ? { ...p, ...patch } : p)));
  const setKeep = (idx: number, value: string) =>
    setPolicies(prev => prev.map((p, i) => {
      if (i !== idx) return p;
      const { keep: _keep, ...rest } = p;
      return value === '' ? rest : { ...rest, keep: Number(value) };
    }));
  const move = (idx: number, by: number) =>
    setPolicies(prev => {
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(idx + by, 0, item!);
      return copy;
    });
  const toggleClass = (k: OptimizerClass) =>
    setClasses(prev => (prev.includes(k) ? prev.filter(c => c !== k) : [...prev, k]));

  async function save() {
    /* v8 ignore next */
    if (!router) return;
    setErr('');
    if (enabled && !targetValid) { setErr(t('routers.compactor.errors.targetRange')); return; }
    if (enabled && summaryMissing) { setErr(t('routers.compactor.errors.summaryModelRequired')); return; }
    const compactor: CompactorConfig | null = enabled
      ? {
          contextCheck,
          mode,
          targetPercent: targetNum,
          allowedClasses: classes,
          ...(summaryModelId ? { summaryModelId } : {}),
          policies,
        }
      : null;
    setSaving(true);
    try {
      const updated = await updateRouter(router.id, { name: router.name, models: router.models, compactor });
      setRouter(updated);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('routers.compactor.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  const modeOptions = MODES.map(m => ({ value: m, label: t(`routers.compactor.modes.${m}`) }));
  const summaryOptions = models.map(m => ({ value: m.id, label: m.id }));

  return (
    <form onSubmit={e => { e.preventDefault(); void save(); }} style={{ maxWidth: 800 }}>
      {err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}

      <div style={card}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 4 }}>
          <span style={{ fontSize: '0.95rem', fontWeight: 600 }}>{t('routers.compactor.title')}</span>
          {canManage && enabled && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEnabled(false)}>
              {t('routers.compactor.turnOff')}
            </button>
          )}
        </div>
        <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '0 0 14px', lineHeight: 1.45 }}>
          {t('routers.compactor.description')}
        </p>

        {!enabled ? (
          <div className="empty-state" style={{ padding: '20px 0' }}>
            <p>{t('routers.compactor.off')}</p>
            <p style={hint}>{t('routers.compactor.offHint')}</p>
            {canManage && (
              <button type="button" className="btn btn-primary btn-sm" style={{ marginTop: 12 }} onClick={() => setEnabled(true)}>
                {t('routers.compactor.enable')}
              </button>
            )}
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16 }}>
            <div>
              <span style={fieldLabel}>{t('routers.compactor.contextCheck.label')}</span>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.8rem', cursor: disabled ? 'default' : 'pointer' }}>
                <input
                  type="checkbox"
                  checked={contextCheck}
                  disabled={disabled}
                  onChange={e => setContextCheck(e.target.checked)}
                  style={{ width: 15, height: 15, accentColor: 'var(--primary)' }}
                />
                {t('routers.compactor.contextCheck.hint')}
              </label>
            </div>
            <div>
              <span style={fieldLabel}>{t('routers.compactor.mode')}</span>
              <SearchableSelect
                ariaLabel={t('routers.compactor.mode')}
                value={mode}
                onChange={v => setMode(v as CompactorMode)}
                disabled={disabled}
                options={modeOptions}
              />
            </div>
            <div>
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
              {!targetValid && <div style={{ ...hint, color: 'var(--danger)' }}>{t('routers.compactor.errors.targetRange')}</div>}
            </div>
            <div>
              <span style={fieldLabel}>{t('routers.compactor.summaryModel')}</span>
              <SearchableSelect
                ariaLabel={t('routers.compactor.summaryModel')}
                value={summaryModelId}
                onChange={setSummaryModelId}
                disabled={disabled || !summaryOn}
                options={[{ value: '', label: t('routers.compactor.noSummaryModel') }, ...summaryOptions]}
              />
              {summaryMissing && <div style={{ ...hint, color: 'var(--danger)' }}>{t('routers.compactor.errors.summaryModelRequired')}</div>}
            </div>
            <div style={{ gridColumn: '1 / -1' }}>
              <span style={fieldLabel}>{t('routers.compactor.classes')}</span>
              <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
                {CLASSES.map(k => (
                  <label key={k} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.85rem', cursor: disabled ? 'default' : 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={classes.includes(k)}
                      disabled={disabled}
                      onChange={() => toggleClass(k)}
                      style={{ width: 15, height: 15, accentColor: 'var(--primary)' }}
                    />
                    {t(`routers.compactor.class.${k}`)}
                  </label>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {enabled && (
        <div style={card}>
          <div style={{ fontSize: '0.95rem', fontWeight: 600, marginBottom: 12 }}>
            {t('routers.compactor.policies.title')}{' '}
            <span style={{ fontSize: '0.75rem', fontWeight: 500, color: 'var(--text-secondary)' }}>{t('routers.compactor.policies.subtitle')}</span>
          </div>
          {policies.length === 0 && (
            <div className="empty-state" style={{ padding: '12px 0' }}><p>{t('routers.compactor.policies.empty')}</p></div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {policies.map((p, idx) => {
              const meta = COMPACTOR_CATALOG[p.id];
              return (
                <div
                  key={p.id}
                  data-testid={`compactor-policy-${p.id}`}
                  style={{
                    display: 'flex', alignItems: 'flex-start', gap: 12, padding: 12, borderRadius: 8,
                    background: 'var(--surface-active)', border: '1px solid var(--border)',
                  }}
                >
                  <span style={{ width: 16, color: 'var(--text-muted)', fontSize: '0.8rem', paddingTop: 1 }}>{idx + 1}</span>
                  <input
                    type="checkbox"
                    aria-label={t('routers.compactor.policies.enableAria', { label: meta.label })}
                    checked={p.enabled}
                    disabled={disabled}
                    onChange={() => patchPolicy(idx, { enabled: !p.enabled })}
                    style={{ width: 15, height: 15, marginTop: 2, accentColor: 'var(--primary)' }}
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '0.9rem', fontWeight: 600 }}>{meta.label}</span>
                      <span style={{
                        fontSize: '0.62rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: KLASS_COLOR[meta.klass],
                      }}>{meta.klass}</span>
                    </div>
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 2, lineHeight: 1.45 }}>{meta.description}</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
                      <label htmlFor={`compactor-keep-${p.id}`} style={{ fontSize: '0.68rem', color: 'var(--text-secondary)' }}>
                        {t('routers.compactor.policies.keep')}
                      </label>
                      <input
                        id={`compactor-keep-${p.id}`}
                        type="number"
                        min={0}
                        step={1}
                        className="form-input"
                        placeholder={t('routers.compactor.policies.keepAuto')}
                        disabled={disabled}
                        style={{ width: 84, padding: '4px 8px', fontSize: '0.8rem' }}
                        value={p.keep ?? ''}
                        onChange={e => setKeep(idx, e.target.value)}
                      />
                    </div>
                  </div>
                  {!disabled && (
                    <div style={{ display: 'flex', gap: 2 }}>
                      <button type="button" className="btn-icon" aria-label={t('routers.compactor.policies.moveUp')} disabled={idx === 0} onClick={() => move(idx, -1)}><ArrowUp size={15} /></button>
                      <button type="button" className="btn-icon" aria-label={t('routers.compactor.policies.moveDown')} disabled={idx === policies.length - 1} onClick={() => move(idx, 1)}><ArrowDown size={15} /></button>
                      <button type="button" className="btn-icon" aria-label={t('routers.compactor.policies.remove', { label: meta.label })} onClick={() => setPolicies(prev => prev.filter((_, i) => i !== idx))}><X size={15} /></button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {!disabled && missing.length > 0 && (
            <div style={{ marginTop: 12, maxWidth: 280 }}>
              <SearchableSelect
                ariaLabel={t('routers.compactor.policies.add')}
                value=""
                placeholder={t('routers.compactor.policies.add')}
                onChange={id => id && setPolicies(prev => [...prev, { id: id as CompactorPolicyId, enabled: false }])}
                options={missing.map(id => ({ value: id, label: COMPACTOR_CATALOG[id].label }))}
              />
            </div>
          )}
        </div>
      )}

      {canManage && (enabled || stored) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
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
