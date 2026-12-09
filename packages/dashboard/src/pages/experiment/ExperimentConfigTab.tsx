import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Plus, Copy, Check } from 'lucide-react';
import {
  createExperiment, updateExperiment, getRouters,
  type CreateExperimentBody, type ExperimentRotation, type ExperimentStickyKey,
  type ExperimentVariant, type Router,
} from '../../api';
import { modelOptions } from '../../utils/models';
import { useModelList } from '../../hooks/useModelList';
import { ModelListNotice } from '../../components/BlockedModelNotice';
import {
  EXPERIMENT_ROTATIONS, ROTATION_CATALOG, STICKY_KEYS, STICKY_KEY_CATALOG,
  DEFAULT_MIN_SAMPLES_PER_VARIANT, variantShares,
} from '@routerly/shared';
import { SearchableSelect } from '../../components/SearchableSelect';
import { FormField } from '../../components/FormField';
import { Toggle } from '../../components/Toggle';
import { RowGrid } from '../../components/RowGrid';
import { writeToClipboard } from '../../utils/clipboard';
import { useAuth } from '../../AuthContext';
import { useExperiment } from './ExperimentLayout';

/** Local row: the weight stays a string so the field can be emptied while typing. */
interface VariantRow {
  id?: string;
  routerId: string;
  name: string;
  weight: string;
}

/** `cloned` drops the variant ids: a copy gets its own variants on save. */
function toRow(v: ExperimentVariant, cloned = false): VariantRow {
  return { ...(v.id && !cloned ? { id: v.id } : {}), routerId: v.routerId, name: v.name ?? '', weight: v.weight !== undefined ? String(v.weight) : '' };
}

const EMPTY_ROW: VariantRow = { routerId: '', name: '', weight: '' };

export function ExperimentConfigTab() {
  const { t } = useTranslation();
  const { experiment, setExperiment, cloneFrom } = useExperiment();
  // A new experiment is either blank or a copy of cloneFrom; an existing one edits `experiment`.
  const seed = experiment ?? cloneFrom;
  const navigate = useNavigate();
  const { can } = useAuth();
  const canManage = can('experiments:manage');
  const isNew = !experiment;

  // A copy needs its own name: the API rejects a duplicate one with 409.
  const [name, setName] = useState(
    experiment?.name ?? (cloneFrom ? t('profiles.form.copySuffix', { label: cloneFrom.name }) : ''),
  );
  const [description, setDescription] = useState(seed?.description ?? '');
  const [rotation, setRotation] = useState<ExperimentRotation>(seed?.rotation ?? 'sticky');
  const [stickyKey, setStickyKey] = useState<ExperimentStickyKey>(seed?.stickyKey ?? 'auto');
  const [variants, setVariants] = useState<VariantRow[]>(
    seed ? seed.variants.map(v => toRow(v, !experiment)) : [{ ...EMPTY_ROW }, { ...EMPTY_ROW }],
  );
  const [minSamples, setMinSamples] = useState(
    seed?.minSamplesPerVariant !== undefined ? String(seed.minSamplesPerVariant) : '',
  );
  const [judgeEnabled, setJudgeEnabled] = useState(seed?.judge?.enabled ?? false);
  const [judgeModelId, setJudgeModelId] = useState(seed?.judge?.modelId ?? '');
  const [judgeCriteria, setJudgeCriteria] = useState((seed?.judge?.criteria ?? []).join('\n'));
  const [judgeSampleRate, setJudgeSampleRate] = useState(
    seed?.judge ? String(Math.round(seed.judge.sampleRate * 100)) : '100',
  );

  const [routers, setRouters] = useState<Router[]>([]);
  const { models, state: modelsState } = useModelList();
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  // Creation result kept locally: the raw token comes back once, and the Done
  // link needs the new id before the layout has reloaded the experiment.
  const [created, setCreated] = useState<{ id: string; token: string } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    getRouters()
      .then(setRouters)
      .catch(e => setErr(e instanceof Error ? e.message : t('experiments.config.errors.loadRoutersFailed')));
  }, []);

  function setVariant(index: number, patch: Partial<VariantRow>) {
    setVariants(rows => rows.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  }

  function buildBody(): CreateExperimentBody {
    const criteria = judgeCriteria.split('\n').map(c => c.trim()).filter(Boolean);
    const rate = Number(judgeSampleRate);
    return {
      name: name.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      rotation,
      ...(rotation === 'sticky' ? { stickyKey } : {}),
      variants: variants
        .filter(v => v.routerId)
        .map(v => ({
          ...(v.id ? { id: v.id } : {}),
          routerId: v.routerId,
          ...(v.name.trim() ? { name: v.name.trim() } : {}),
          ...(rotation === 'weighted' && v.weight.trim() ? { weight: Number(v.weight) } : {}),
        })),
      ...(judgeEnabled && judgeModelId
        ? { judge: { enabled: true, modelId: judgeModelId, criteria, sampleRate: Number.isFinite(rate) ? rate / 100 : 1 } }
        : {}),
      ...(minSamples.trim() ? { minSamplesPerVariant: Number(minSamples) } : {}),
    };
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr(''); setSaved(false); setSaving(true);
    try {
      if (isNew) {
        const { token, ...masked } = await createExperiment(buildBody());
        setExperiment(masked);
        setCreated({ id: masked.id, token });
      } else {
        setExperiment(await updateExperiment(experiment.id, buildBody()));
        setSaved(true);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('experiments.config.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  async function copyToken(token: string) {
    try {
      await writeToClipboard(token);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setErr(t('experiments.config.errors.copyFailed'));
    }
  }

  if (created) {
    return (
      <div>
        <div className="notice-info" style={{ marginBottom: 24 }}>
          <p style={{ fontSize: '0.8rem', marginBottom: 10 }}>
            {t('experiments.config.created')}
          </p>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div className="token-box" dir="ltr" style={{ flex: 1, margin: 0, wordBreak: 'break-all', fontSize: '0.82rem' }}>{created.token}</div>
            <button className="btn btn-secondary" onClick={() => copyToken(created.token)} style={{ flexShrink: 0 }}>
              {copied ? <Check size={15} /> : <Copy size={15} />} {copied ? t('experiments.config.copied') : t('experiments.config.copy')}
            </button>
          </div>
        </div>
        <button className="btn btn-primary" onClick={() => navigate(`/dashboard/routers/experiments/${created.id}/config`)}>{t('experiments.config.done')}</button>
      </div>
    );
  }

  const shares = rotation === 'weighted'
    ? variantShares(variants.map(v => ({ id: '', routerId: v.routerId, ...(v.weight.trim() ? { weight: Number(v.weight) } : {}) })))
    : [];
  const routerOptions = routers.map(p => ({ value: p.id, label: p.name }));
  const readOnly = !canManage;

  return (
    <form onSubmit={handleSubmit}>
      {readOnly && <div className="form-note" role="note">{t('common.readOnlyNotice', { permission: 'experiments:manage' })}</div>}
      {err && <div className="form-error" role="alert">{err}</div>}
      {saved && (
        <div role="status" style={{ fontSize: '0.85rem', color: 'var(--success)' }}>{t('experiments.config.saved')}</div>
      )}

      <div className="form-section field-max">
        <FormField label={t('experiments.config.fields.name')}>
          <input className="form-input" value={name} disabled={readOnly}
            onChange={e => setName(e.target.value)} placeholder={t('experiments.config.fields.namePlaceholder')} required />
        </FormField>
        {/* A textarea: the list shows this in full, so it must be readable while typing it. */}
        <FormField label={<>{t('experiments.config.fields.description')} <span className="text-muted">{t('experiments.config.fields.optional')}</span></>}>
          <textarea className="form-input" rows={2} value={description} disabled={readOnly}
            style={{ resize: 'vertical' }}
            onChange={e => setDescription(e.target.value)} placeholder={t('experiments.config.fields.descriptionPlaceholder')} />
        </FormField>
        <FormField label={t('experiments.config.fields.minSamples')} hint={t('experiments.config.fields.minSamplesHint')}>
          <input className="form-input" type="number" min={1} value={minSamples} disabled={readOnly}
            onChange={e => setMinSamples(e.target.value)} placeholder={String(DEFAULT_MIN_SAMPLES_PER_VARIANT)} />
        </FormField>
      </div>

      <div className="form-section field-max">
        <div className="section-title">{t('experiments.config.trafficSplit')}</div>
        <FormField label={t('experiments.config.fields.rotation')} hint={ROTATION_CATALOG[rotation].description}>
          <SearchableSelect
            value={rotation}
            disabled={readOnly}
            onChange={v => setRotation(v as ExperimentRotation)}
            options={EXPERIMENT_ROTATIONS.map(r => ({
              value: r, label: ROTATION_CATALOG[r].label, description: ROTATION_CATALOG[r].description,
            }))}
          />
        </FormField>

        {rotation === 'sticky' && (
          <FormField label={t('experiments.config.fields.stickyOn')} hint={STICKY_KEY_CATALOG[stickyKey].description}>
            <SearchableSelect
              value={stickyKey}
              disabled={readOnly}
              onChange={v => setStickyKey(v as ExperimentStickyKey)}
              options={STICKY_KEYS.map(k => ({
                value: k, label: STICKY_KEY_CATALOG[k].label, description: STICKY_KEY_CATALOG[k].description,
              }))}
            />
          </FormField>
        )}
      </div>

      <div className="form-section">
        <div className="section-title">{t('experiments.config.variants.title')}</div>
        <p className="section-desc">
          {t('experiments.config.variants.desc')}
        </p>
        <RowGrid
          columns={[
            { label: t('experiments.config.variants.columns.router'), width: 'minmax(180px, 2fr)' },
            { label: t('experiments.config.variants.columns.label'), width: 'minmax(120px, 1fr)' },
            ...(rotation === 'weighted' ? [{ label: t('experiments.config.variants.columns.weight'), width: 'minmax(130px, 150px)' }] : []),
          ]}
          emptyTitle={t('experiments.config.variants.empty')}
          removeLabel={t('experiments.config.variants.remove')}
          rows={variants.map((v, i) => ({
            key: i,
            ...(readOnly ? {} : { onRemove: () => setVariants(rows => rows.filter((_, j) => j !== i)) }),
            cells: [
              <SearchableSelect
                ariaLabel={t('experiments.config.variants.routerAriaLabel', { index: i + 1 })}
                placeholder={t('experiments.config.variants.routerPlaceholder')}
                value={v.routerId}
                disabled={readOnly}
                onChange={val => setVariant(i, { routerId: val })}
                options={routerOptions}
              />,
              <input
                className="form-input" value={v.name} disabled={readOnly}
                aria-label={t('experiments.config.variants.labelAriaLabel', { index: i + 1 })} placeholder={t('experiments.config.variants.labelPlaceholder')}
                onChange={e => setVariant(i, { name: e.target.value })}
              />,
              ...(rotation === 'weighted' ? [(
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <input
                    className="form-input" type="number" min={0} step="any" value={v.weight} disabled={readOnly}
                    aria-label={t('experiments.config.variants.weightAriaLabel', { index: i + 1 })} placeholder={t('experiments.config.variants.weightPlaceholder')}
                    onChange={e => setVariant(i, { weight: e.target.value })}
                  />
                  <span className="form-hint" style={{ margin: 0, minWidth: '4ch', textAlign: 'end' }}>
                    {shares[i] !== undefined ? `${Math.round(shares[i]! * 100)}%` : ''}
                  </span>
                </div>
              )] : []),
            ],
          }))}
        />
        {!readOnly && (
          <button type="button" className="btn btn-secondary" style={{ marginTop: 8 }} onClick={() => setVariants(rows => [...rows, { ...EMPTY_ROW }])}>
            <Plus size={15} /> {t('experiments.config.variants.add')}
          </button>
        )}
      </div>

      <div className="form-section">
        <div className="section-title">{t('experiments.config.judge.title')}</div>
        <p className="section-desc">
          {t('experiments.config.judge.desc')}
        </p>
        <Toggle checked={judgeEnabled} disabled={readOnly} onChange={setJudgeEnabled} label={t('experiments.config.judge.enable')} />
        {judgeEnabled && (
          <div className="field-max" style={{ marginTop: 16 }}>
            <FormField label={t('experiments.config.judge.model')}>
              <SearchableSelect
                placeholder={t('experiments.config.judge.modelPlaceholder')}
                value={judgeModelId}
                disabled={readOnly}
                onChange={setJudgeModelId}
                options={modelOptions(models, 'chat', [judgeModelId])}
              />
            </FormField>
            <ModelListNotice state={modelsState} empty={modelOptions(models, 'chat').every(o => o.blocked)} />
            <FormField label={t('experiments.config.judge.criteria')}>
              <textarea className="form-input" rows={4} value={judgeCriteria} disabled={readOnly}
                onChange={e => setJudgeCriteria(e.target.value)}
                placeholder={t('experiments.config.judge.criteriaPlaceholder')} />
            </FormField>
            <FormField label={t('experiments.config.judge.sampleRate')}>
              <input className="form-input" type="number" min={0} max={100} value={judgeSampleRate}
                disabled={readOnly} onChange={e => setJudgeSampleRate(e.target.value)} />
            </FormField>
          </div>
        )}
      </div>

      {canManage && (
        <div style={{ display: 'flex', gap: 10, marginTop: 24 }}>
          <button className="btn btn-primary" type="submit" disabled={saving || !name.trim()}>
            {saving ? t('experiments.config.saving') : isNew ? t('experiments.config.create') : t('experiments.config.save')}
          </button>
          <button className="btn btn-secondary" type="button" onClick={() => navigate('/dashboard/routers/experiments')}>{t('experiments.config.cancel')}</button>
        </div>
      )}
    </form>
  );
}
