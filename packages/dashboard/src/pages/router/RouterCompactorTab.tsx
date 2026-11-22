import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ShieldOff, X } from 'lucide-react';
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
import { SortableList } from '../../components/SortableList';
import { Toggle } from '../../components/Toggle';

const MODES: CompactorMode[] = ['never', 'if-needed', 'over-threshold', 'always'];
const CLASSES: OptimizerClass[] = ['lossless', 'recoverable', 'lossy'];
const DEFAULT_CLASSES: OptimizerClass[] = ['lossless', 'recoverable'];

/** What "Enable" starts from: every policy listed, least to most destructive, the lossy ones off. */
const STARTER_POLICIES: CompactorPolicyStep[] = COMPACTOR_POLICY_IDS.map(id => ({
  id,
  enabled: COMPACTOR_CATALOG[id].klass !== 'lossy',
}));

const DEFAULT_TARGET = 80;
const fieldLabel = { fontSize: '0.75rem', color: 'var(--text-secondary)', marginBottom: 4, display: 'block' } as const;
const hint = { fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4, lineHeight: 1.45 } as const;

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

  const polName = (id: CompactorPolicyId) => t(`routers.compactor.policy.${id}.label`, { defaultValue: COMPACTOR_CATALOG[id].label });
  const polDesc = (id: CompactorPolicyId) => t(`routers.compactor.policy.${id}.description`, { defaultValue: COMPACTOR_CATALOG[id].description });
  const klassBadge = (k: OptimizerClass) => (
    <span className="badge badge-neutral">{t(`routers.compactor.class.${k}`)}</span>
  );

  return (
    <form onSubmit={e => { e.preventDefault(); void save(); }} style={{ maxWidth: 800 }}>
      {err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}

      <div className="form-group" data-testid="compactor-master">
        <label className="form-label">{t('routers.compactor.title')}</label>
        <p className="call-config-note">{t('routers.compactor.description')}</p>
        <Toggle checked={enabled} disabled={disabled} label={t('routers.compactor.enable')} onChange={setEnabled} />
        {!enabled && <div className="call-config-off">{t('routers.compactor.offHint')}</div>}
      </div>

      {enabled && (
        <>
          <div className="form-group" data-testid="compactor-section-check">
            <label className="form-label">{t('routers.compactor.sections.check.title')}</label>
            <p className="call-config-note">{t('routers.compactor.sections.check.note')}</p>
            <Toggle
              checked={contextCheck}
              disabled={disabled}
              label={t('routers.compactor.contextCheck.label')}
              hint={t('routers.compactor.contextCheck.hint')}
              onChange={setContextCheck}
            />
          </div>

          <div className="form-group" data-testid="compactor-section-when">
            <label className="form-label">{t('routers.compactor.sections.when.title')}</label>
            <p className="call-config-note">{t('routers.compactor.sections.when.note')}</p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16 }}>
              <div>
                <span style={fieldLabel}>{t('routers.compactor.mode')}</span>
                <SearchableSelect
                  ariaLabel={t('routers.compactor.mode')}
                  value={mode}
                  onChange={v => setMode(v as CompactorMode)}
                  disabled={disabled}
                  options={modeOptions}
                />
                <div style={hint}>{t(`routers.compactor.modeHints.${mode}`)} {t('routers.compactor.modeDefault')}</div>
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
                {targetValid
                  ? <div style={hint}>{t('routers.compactor.targetHint', { value: DEFAULT_TARGET })}</div>
                  : <div style={{ ...hint, color: 'var(--danger)' }}>{t('routers.compactor.errors.targetRange')}</div>}
              </div>
            </div>
          </div>

          <div className="form-group" data-testid="compactor-section-classes">
            <label className="form-label">{t('routers.compactor.classes')}</label>
            <p className="call-config-note">{t('routers.compactor.classesNote')}</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {CLASSES.map(k => (
                <Toggle
                  key={k}
                  checked={classes.includes(k)}
                  disabled={disabled}
                  label={t(`routers.compactor.class.${k}`)}
                  hint={t(`routers.compactor.classHints.${k}`)}
                  onChange={() => toggleClass(k)}
                />
              ))}
            </div>
          </div>

          <div className="form-group" data-testid="compactor-section-policies">
            <label className="form-label">{t('routers.compactor.policies.title')}</label>
            <p className="call-config-note">{t('routers.compactor.policies.subtitle')}</p>
            {policies.length === 0 && (
              <div className="empty-state" style={{ padding: '12px 0' }}><p>{t('routers.compactor.policies.empty')}</p></div>
            )}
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
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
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
                      <span style={{ fontSize: '0.68rem', color: 'var(--text-muted)' }}>{t('routers.compactor.policies.keepHint')}</span>
                    </div>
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
                        {summaryMissing && <div style={{ ...hint, color: 'var(--danger)' }}>{t('routers.compactor.errors.summaryModelRequired')}</div>}
                      </div>
                    )}
                  </div>
                );
              }}
              renderActions={(p, idx) => !disabled && (
                <button
                  type="button"
                  className="btn-icon"
                  aria-label={t('routers.compactor.policies.remove', { label: polName(p.id) })}
                  onClick={() => setPolicies(prev => prev.filter((_, i) => i !== idx))}
                ><X size={15} /></button>
              )}
            />
            {!disabled && missing.length > 0 && (
              <div style={{ marginTop: 12, maxWidth: 280 }}>
                <SearchableSelect
                  ariaLabel={t('routers.compactor.policies.add')}
                  value=""
                  placeholder={t('routers.compactor.policies.add')}
                  onChange={id => id && setPolicies(prev => [...prev, { id: id as CompactorPolicyId, enabled: false }])}
                  options={missing.map(id => ({ value: id, label: polName(id) }))}
                />
              </div>
            )}
          </div>
        </>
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
