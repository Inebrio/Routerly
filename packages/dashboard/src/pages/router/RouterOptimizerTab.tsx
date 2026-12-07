import { RevisionConflictNotice, isRevisionConflict } from '../../components/RevisionConflictNotice';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, ChevronRight, ShieldOff } from 'lucide-react';
import type { Message } from '@routerly/shared';
import { OPTIMIZER_FIXTURES, optimizerFixture, optimizerLabel } from '@routerly/shared';
import {
  updateRouter,
  getInstalledOptimizers,
  getProfiles,
  assignRouterProfiles,
  previewOptimizers,
  type InstalledOptimizer,
  type OptimizerProfile,
  type OptimizerPreviewResult,
} from '../../api';
import { modelOptions as chatModelOptions, routerModelOptions } from '../../utils/models';
import { useModelList } from '../../hooks/useModelList';
import { ModelListNotice } from '../../components/BlockedModelNotice';
import { useRouter } from './RouterLayout';
import { useAuth } from '../../AuthContext';
import { SearchableSelect } from '../../components/SearchableSelect';
import { PendingProfileNotice, StartFromProfile } from '../../components/ProfileDraftControls';
import { useProfileDraft } from '../../hooks/useProfileDraft';
import { useUnsavedChanges, UnsavedChangesModal } from '../../hooks/useUnsavedChanges';
import { FeatureSwitch } from '../../components/FeatureSwitch';
import { CacheProtectionNotice } from '../../components/CacheProtectionNotice';
import { useRouterCacheSettings } from '../../hooks/useRouterCacheSettings';
import { TextDiff, promptText } from '../../components/TextDiff';
import {
  OptimizerStepsEditor,
  buildOptimizerSteps,
  mergeOptimizerRows,
  type OptimizerRow,
} from '../../components/OptimizerStepsEditor';
import { profileLabel } from '../../utils/profiles';

export function RouterOptimizerTab() {
  const { t } = useTranslation();
  const { router, setRouter, reloadRouter } = useRouter();
  const { can } = useAuth();
  const canRead = can('optimizers:read');
  // Saving the pipeline or a profile assignment is a router update: it also needs router:write.
  const canManage = can('optimizers:manage') && can('router:write');

  const [installed, setInstalled] = useState<InstalledOptimizer[]>([]);
  const [rows, setRows] = useState<OptimizerRow[]>([]);
  const [profiles, setProfiles] = useState<OptimizerProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState('');
  const [conflict, setConflict] = useState<{ partial: boolean } | null>(null);
  const [reloading, setReloading] = useState(false);

  // Preview panel state
  const [sample, setSample] = useState('');
  const [previewing, setPreviewing] = useState(false);
  const [previewErr, setPreviewErr] = useState('');
  const [preview, setPreview] = useState<OptimizerPreviewResult | null>(null);
  // Name of a not yet saved profile the preview ran (the service only sees its steps).
  const [previewProfileName, setPreviewProfileName] = useState<string | null>(null);
  // Sample conversations shipped with Routerly, offered as an alternative to
  // typing one. Routerly never records real prompts, so there is nothing else.
  const [pickedFixture, setPickedFixture] = useState('');
  // Model the sample is addressed to. Steps that size themselves on a context
  // window read it, so without one they have nothing to fit the prompt into.
  const [previewModel, setPreviewModel] = useState('');
  const { models, state: modelsState } = useModelList(canRead);
  // The prompt the last preview actually ran on, so step 1 has something to diff against.
  const [previewInput, setPreviewInput] = useState<Message[]>([]);
  const [openStep, setOpenStep] = useState<number | null>(null);

  // Profile/custom choice, local until saved. The custom rows below always show
  // what is stored, whichever mode is selected.
  const draft = useProfileDraft(router?.optimizerProfileId);
  // ROUT-1071: reflects the saved configuration, read again after a save.
  const cache = useRouterCacheSettings(canRead ? router : null);
  const skippedForCache = cache.data?.optimizers?.steps.filter(s => s.skipped).length ?? 0;
  // The optimizers switch (ROUT-923), local until saved with the rest of the tab.
  const savedOn = router?.optimizersEnabled === true;
  const [enabled, setEnabled] = useState(savedOn);
  useEffect(() => { setEnabled(savedOn); }, [savedOn]);
  const flagChanged = enabled !== savedOn;
  // A changed switch or a pending profile is unsaved work: leaving the page asks first.
  const { isBlocked, proceed, reset } = useUnsavedChanges(flagChanged || draft.isPending);

  useEffect(() => {
    if (!canRead) { setLoading(false); return; }
    getInstalledOptimizers()
      .then(setInstalled)
      .catch(() => setInstalled([]))
      .finally(() => setLoading(false));
    getProfiles('optimizer')
      .then(list => setProfiles(list.filter((p): p is OptimizerProfile => p.kind === 'optimizer')))
      .catch(() => setProfiles([]));
  }, [canRead]);

  // Merge the router's configured steps (in order) with any installed
  // optimizer not yet configured (appended, disabled).
  useEffect(() => {
    /* v8 ignore next */
    if (!router) return;
    setRows(mergeOptimizerRows(router.optimizers?.steps ?? [], installed));
  }, [router, installed]);

  async function doSave() {
    /* v8 ignore next */
    if (!router) return;
    setErr('');
    setConflict(null);
    setSaving(true);
    // Each step sends the revision the previous one returned (the page's own would be a false conflict).
    let latest = router;
    try {
      if (!enabled) {
        // Off: only the switch is sent; the stored configuration is not rewritten, a pending profile change is dropped.
        latest = await updateRouter(router.id, { revision: latest.revision, name: router.name, models: router.models, optimizersEnabled: false });
        draft.discard();
      } else {
        // Switch first when it changed, so the configuration below is saved as the one the router runs.
        if (flagChanged) latest = await updateRouter(router.id, { revision: latest.revision, name: router.name, models: router.models, optimizersEnabled: true });
        if (draft.isCustom) {
          const payload: Parameters<typeof updateRouter>[1] = {
            revision: latest.revision,
            name: router.name,
            models: router.models,
            optimizers: { steps: buildOptimizerSteps(rows) },
          };
          latest = await updateRouter(router.id, payload);
          if (draft.isPending) latest = await assignRouterProfiles(router.id, { revision: latest.revision, optimizer: { mode: 'custom' } });
        } else {
          // null = profile mode with no profile; the saved custom steps stay stored but unused.
          latest = await assignRouterProfiles(router.id, { revision: latest.revision, optimizer: draft.selected ?? null });
        }
      }
      setRouter(latest);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (e) {
      // Stop at the failed write: show the last saved state (and its revision) as Security does.
      if (latest !== router) setRouter(latest);
      if (isRevisionConflict(e)) setConflict({ partial: latest !== router });
      else setErr(e instanceof Error ? e.message : t('routers.optimizer.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    void doSave();
  }

  // A shipped conversation, when one is picked; otherwise the text typed below.
  const chosenFixture = pickedFixture === '' ? undefined : optimizerFixture(pickedFixture);
  const previewMessages: Message[] = chosenFixture
    ? chosenFixture.messages
    : [{ role: 'user', content: sample }];

  // A result belongs to the pipeline that produced it: drop it when the mode or profile changes,
  // saved or not.
  useEffect(() => { setPreview(null); setOpenStep(null); }, [draft.selected]);

  function pendingSteps() {
    return draft.isCustom ? buildOptimizerSteps(rows) : (assignedProfile?.optimizers.steps ?? []); // none: no profile, no steps
  }

  async function runPreview() {
    /* v8 ignore next */
    if (!router) return;
    setPreviewErr('');
    setPreview(null);
    setOpenStep(null);
    setPreviewing(true);
    try {
      const result = await previewOptimizers({
        routerId: router.id,
        sampleMessages: previewMessages,
        // Saved profile shown: no steps, the service resolves it exactly as live traffic does.
        // Otherwise the pipeline on screen: the custom rows, or the steps of a not yet saved profile,
        // and every pipeline shown while the switch is on but not yet saved.
        ...(!draft.isPending && !draft.isCustom && savedOn ? {} : { steps: pendingSteps() }),
        ...(previewModel ? { model: previewModel } : {}),
      });
      setPreviewInput(previewMessages);
      setPreviewProfileName(!draft.isCustom && (draft.isPending || !savedOn) ? (draft.isNone ? t('routers.optimizer.profileSelect.none') : nameOfProfile(assignedProfileId)) : null);
      setPreview(result);
    } catch (e) {
      setPreviewErr(e instanceof Error ? e.message : t('routers.optimizer.errors.previewFailed'));
    } finally {
      setPreviewing(false);
    }
  }

  if (!canRead) {
    return (
      <div className="empty-state" style={{ maxWidth: 800 }}>
        <ShieldOff size={40} />
        <p>{t('routers.optimizer.noPermission')}</p>
      </div>
    );
  }

  if (loading) return (
    <div style={{ maxWidth: 768, animation: 'fade-in 0.2s ease' }} className="loading-center">
      <div className="spinner" />
    </div>
  );

  const savedDelta = preview ? preview.estimatedTokensBefore - preview.estimatedTokensAfter : 0;

  // The routable chat models this router can be addressed with (every one when it has no targets).
  // The context window is what makes the choice matter, so it is on the label.
  const targetIds = router?.models.map(m => m.modelId) ?? [];
  const pool = targetIds.length
    ? routerModelOptions(models, targetIds, 'chat', [previewModel])
    : chatModelOptions(models, 'chat', [previewModel]);
  const modelOptions = pool.map(o => {
    const window = models?.find(m => m.id === o.value)?.contextWindow;
    return window ? { ...o, label: t('routers.optimizer.preview.modelWithContext', { id: o.value, k: Math.round(window / 1000) }) } : o;
  });

  const assignedProfileId = draft.selected ?? '';
  const profileAssigned = !draft.isCustom;
  const defaultProfileId = profiles.find(p => p.builtin)?.id ?? profiles[0]?.id ?? '';
  const assignedProfile = profiles.find(p => p.id === assignedProfileId);
  const nameOfProfile = (id: string) => { const p = profiles.find(x => x.id === id); return p ? profileLabel(t, p) : id; };
  const profileOptions = [
    ...profiles.filter(p => p.builtin).map(p => ({ value: p.id, label: t('routers.optimizer.profileSelect.builtinLabel', { label: profileLabel(t, p) }) })),
    ...profiles.filter(p => !p.builtin).map(p => ({ value: p.id, label: profileLabel(t, p) })),
  ];

  function onSelectMode(next: 'profile' | 'custom') {
    if ((next === 'profile') === profileAssigned) return;
    if (next === 'custom') { draft.selectCustom(); return; }
    // Start from the first built-in when there is one; otherwise profile mode begins with no profile.
    if (defaultProfileId) draft.selectProfile(defaultProfileId);
    else draft.selectNone();
  }

  function copyProfile(id: string) {
    const p = profiles.find(x => x.id === id);
    if (p) setRows(mergeOptimizerRows(p.optimizers.steps, installed));
  }

  // Saving is needed for a changed switch, and for a profile or pipeline change while it is on.
  const showSave = canManage && (flagChanged || (enabled && (draft.isPending || (!profileAssigned && rows.length > 0))));

  return (
    <>
    <form onSubmit={handleSubmit} style={{ maxWidth: 800 }}>
      {conflict && <RevisionConflictNotice partial={conflict.partial} reloading={reloading} onReload={() => { setReloading(true); void reloadRouter().finally(() => setReloading(false)); }} />}
        {err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}
      <FeatureSwitch
        testId="optimizer-master"
        heading={<label className="form-label">{t('routers.optimizer.title')}</label>}
        description={<p className="call-config-note">{t('routers.optimizer.description')}</p>}
        label={t('routers.optimizer.enable')}
        checked={enabled}
        disabled={!canManage}
        onChange={setEnabled}
        offNote={t('routers.optimizer.offHint')}
      />

      {enabled && (<>
      {router && (skippedForCache > 0 || cache.state === 'error') && (
        <CacheProtectionNotice routerId={router.id} testId="optimizer-cache-notice">
          {cache.state === 'error' ? t('common.cacheProtection.unavailable') : t('common.cacheProtection.skippedSteps', { count: skippedForCache })}
        </CacheProtectionNotice>
      )}
      {draft.isPending && (
        <PendingProfileNotice
          profileLabel={draft.isCustom || draft.isNone ? null : nameOfProfile(assignedProfileId)}
          none={draft.isNone}
          onDiscard={draft.discard}
        />
      )}

      <div className="form-group">
        {canManage && (
          <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
            <button
              type="button"
              className={`btn btn-sm ${profileAssigned ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => onSelectMode('profile')}
            >
              {t('routers.optimizer.mode.profile')}
            </button>
            <button
              type="button"
              className={`btn btn-sm ${profileAssigned ? 'btn-secondary' : 'btn-primary'}`}
              onClick={() => onSelectMode('custom')}
            >
              {t('routers.optimizer.mode.custom')}
            </button>
          </div>
        )}

        {profileAssigned ? (
          <>
            <SearchableSelect
              style={{ maxWidth: 420 }}
              ariaLabel={t('routers.optimizer.profileSelect.ariaLabel')}
              value={assignedProfileId}
              onChange={v => (v ? draft.selectProfile(v) : draft.selectNone())}
              clearable
              placeholder={t('routers.optimizer.profileSelect.none')}
              disabled={!canManage}
              options={profileOptions}
            />
            <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: 10, lineHeight: 1.45 }}>
              {draft.isNone ? t('routers.optimizer.profileSelect.noneHint') : t('routers.optimizer.profileSelect.hint')}
            </p>
            {assignedProfile && assignedProfile.optimizers.steps.length > 0 && (
              <ul style={{ margin: '12px 0 0', paddingLeft: 18, fontSize: '0.8rem', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                {assignedProfile.optimizers.steps.map(s => (
                  <li key={s.id}>
                    {optimizerLabel(s.id)}
                    {s.enabled ? '' : ` ${t('routers.optimizer.profileSelect.disabledSuffix')}`}
                    {s.threshold != null ? t('routers.optimizer.profileSelect.thresholdSuffix', { threshold: s.threshold }) : ''}
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 12 }}>
              {t('routers.optimizer.customHint')}
            </p>
            {canManage && (
              <StartFromProfile
                options={profileOptions}
                hasCustom={rows.some(r => r.enabled)}
                onCopy={copyProfile}
              />
            )}
            <OptimizerStepsEditor rows={rows} setRows={setRows} disabled={!canManage} />
          </>
        )}

      </div>
      </>)}

      {showSave && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 8 }}>
          <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void doSave()}>
            {saving ? t('routers.optimizer.saving') : t('routers.optimizer.saveButton')}
          </button>
          {saved && (
            <span style={{ display: 'flex', alignItems: 'center', gap: 4, color: 'var(--success, #22c55e)', fontSize: '0.85rem' }}>
              <Check size={16} /> {t('routers.optimizer.saved')}
            </span>
          )}
        </div>
      )}

      {enabled && (<>
      <div style={{ margin: '28px 0 20px', borderTop: '1px solid var(--border)' }} />

      {/* Preview token savings */}
      <div className="form-group">
        <span className="form-label">{t('routers.optimizer.preview.title')}</span>
        <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 12 }}>
          {t('routers.optimizer.preview.description')}
        </p>

        <div style={{ marginBottom: 12 }}>
          <span className="form-label" style={{ fontSize: '0.75rem' }}>{t('routers.optimizer.preview.promptLabel')}</span>
          <SearchableSelect
            style={{ maxWidth: 420 }}
            ariaLabel={t('routers.optimizer.preview.promptAriaLabel')}
            value={pickedFixture}
            onChange={v => { setPickedFixture(v); setPreview(null); }}
            options={[
              { value: '', label: t('routers.optimizer.preview.typePromptOption') },
              ...OPTIMIZER_FIXTURES.map(f => ({ value: f.id, label: f.label })),
            ]}
          />
          <p style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 6, lineHeight: 1.45 }}>
            {t('routers.optimizer.preview.fixturesHint')}
          </p>
        </div>

        <div style={{ marginBottom: 12 }}>
          <span className="form-label" style={{ fontSize: '0.75rem' }}>{t('routers.optimizer.preview.modelLabel')}</span>
          <SearchableSelect
            style={{ maxWidth: 420 }}
            ariaLabel={t('routers.optimizer.preview.modelAriaLabel')}
            value={previewModel}
            onChange={v => { setPreviewModel(v); setPreview(null); }}
            options={[{ value: '', label: t('routers.optimizer.preview.noModelOption') }, ...modelOptions]}
          />
          <ModelListNotice state={modelsState} empty={!modelOptions.some(o => !o.blocked)} />
          <p style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 6, lineHeight: 1.45 }}>
            {t('routers.optimizer.preview.modelHint')}
          </p>
        </div>

        {chosenFixture ? (
          <div style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 12, background: 'var(--surface-active)' }}>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginBottom: 8 }}>
              {chosenFixture.description}
            </div>
            <pre style={{
              margin: 0, maxHeight: 200, overflow: 'auto', fontSize: '0.76rem', lineHeight: 1.6,
              whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--text-secondary)',
            }}>
              {promptText(chosenFixture.messages)}
            </pre>
          </div>
        ) : (
          <textarea
            id="optimizer-sample"
            aria-label={t('routers.optimizer.preview.sampleAriaLabel')}
            className="form-input"
            rows={4}
            placeholder={t('routers.optimizer.preview.samplePlaceholder')}
            value={sample}
            onChange={e => setSample(e.target.value)}
            style={{ width: '100%', resize: 'vertical', fontSize: '0.85rem', fontFamily: 'inherit', lineHeight: 1.5, boxSizing: 'border-box' }}
          />
        )}
        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={previewing || (!chosenFixture && sample.trim() === '')}
            onClick={() => void runPreview()}
          >
            {previewing ? t('routers.optimizer.preview.running') : t('routers.optimizer.preview.runButton')}
          </button>
        </div>

        {previewErr && <div className="form-error" style={{ marginTop: 12 }}>{previewErr}</div>}

        {preview && (
          <div style={{ marginTop: 16, border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
            {preview.pipeline && (
              <div style={{ padding: '8px 16px', fontSize: '0.8rem', color: 'var(--text-secondary)', borderBottom: '1px solid var(--border)' }}>
                {t('routers.optimizer.preview.pipeline', { name: previewProfileName ?? (preview.pipeline.kind === 'profile' ? preview.pipeline.label : preview.pipeline.kind === 'none' ? t('routers.optimizer.profileSelect.none') : t('routers.optimizer.mode.custom')) })}
              </div>
            )}
            {preview.cacheMode === 'rewrite' && (
              <div className="call-config-warning" role="note" style={{ margin: '12px 16px' }}>{t('common.trace.optimizerCache.mayBeLost')}</div>
            )}
            <div style={{ display: 'flex', gap: 24, padding: '12px 16px', background: 'var(--surface-active)', flexWrap: 'wrap' }}>
              <div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{t('routers.optimizer.preview.before')}</div>
                <div style={{ fontSize: '1.1rem', fontWeight: 600 }}>{preview.estimatedTokensBefore}</div>
              </div>
              <div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{t('routers.optimizer.preview.after')}</div>
                <div style={{ fontSize: '1.1rem', fontWeight: 600 }}>{preview.estimatedTokensAfter}</div>
              </div>
              <div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{t('routers.optimizer.preview.saved')}</div>
                <div style={{ fontSize: '1.1rem', fontWeight: 600, color: savedDelta > 0 ? 'var(--success, #22c55e)' : 'var(--text-primary)' }}>
                  {savedDelta} {preview.estimatedTokensBefore > 0 && <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', fontWeight: 400 }}>({Math.round((savedDelta / preview.estimatedTokensBefore) * 100)}%)</span>}
                </div>
              </div>
            </div>
            {preview.perStep.length > 0 && (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
                <thead>
                  <tr style={{ textAlign: 'left', color: 'var(--text-muted)' }}>
                    <th style={{ padding: '8px 16px', fontWeight: 500, borderTop: '1px solid var(--border)' }}>{t('routers.optimizer.preview.columns.optimizer')}</th>
                    <th style={{ padding: '8px 16px', fontWeight: 500, borderTop: '1px solid var(--border)', textAlign: 'right' }}>{t('routers.optimizer.preview.columns.before')}</th>
                    <th style={{ padding: '8px 16px', fontWeight: 500, borderTop: '1px solid var(--border)', textAlign: 'right' }}>{t('routers.optimizer.preview.columns.after')}</th>
                    <th style={{ padding: '8px 16px', fontWeight: 500, borderTop: '1px solid var(--border)', textAlign: 'right' }}>{t('routers.optimizer.preview.columns.saved')}</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.perStep.map((s, i) => {
                    const open = openStep === i;
                    const previous = i === 0 ? previewInput : preview.perStep[i - 1]!.messages;
                    // The service sends a code for the cache skip, so it reads in the user's language.
                    const skipReason = s.skipCode === 'prompt-cache' ? t('routers.optimizer.preview.skipPromptCache') : s.skipReason;
                    return (
                      <React.Fragment key={`${s.id}-${i}`}>
                        <tr style={{ borderTop: '1px solid var(--border)', cursor: 'pointer' }} onClick={() => setOpenStep(open ? null : i)}>
                          <td style={{ padding: '8px 16px' }}>
                            <button
                              type="button"
                              onClick={e => { e.stopPropagation(); setOpenStep(open ? null : i); }}
                              aria-expanded={open}
                              style={{
                                display: 'flex', alignItems: 'center', gap: 6, background: 'none', border: 'none',
                                padding: 0, font: 'inherit', color: 'inherit', cursor: 'pointer', textAlign: 'left',
                              }}
                            >
                              {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                              {optimizerLabel(s.id)}
                            </button>
                            {s.rolledBack && (
                              <div style={{ fontSize: '0.68rem', color: 'var(--warning)', marginTop: 2, paddingLeft: 20 }}>
                                {t('routers.optimizer.preview.rolledBackNote')}
                              </div>
                            )}
                            {/* Saved 0 reads the same whether a step found nothing or never
                                ran. This line is the difference. */}
                            {skipReason && (
                              <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: 2, paddingLeft: 20 }}>
                                {t('routers.optimizer.preview.skippedNote', { reason: skipReason })}
                              </div>
                            )}
                          </td>
                          <td style={{ padding: '8px 16px', textAlign: 'right', fontFamily: 'monospace' }}>{s.before}</td>
                          <td style={{ padding: '8px 16px', textAlign: 'right', fontFamily: 'monospace' }}>{s.after}</td>
                          <td style={{ padding: '8px 16px', textAlign: 'right', fontFamily: 'monospace', color: s.before - s.after > 0 ? 'var(--success)' : 'var(--text-muted)' }}>{s.before - s.after}</td>
                        </tr>
                        {open && (
                          <tr>
                            <td colSpan={4} style={{ padding: '0 16px 12px' }}>
                              <TextDiff
                                before={promptText(previous)}
                                after={promptText(s.messages)}
                                emptyLabel={s.rolledBack
                                  ? t('routers.optimizer.preview.diffEmpty.rolledBack')
                                  : skipReason
                                    ? t('routers.optimizer.preview.diffEmpty.skipped', { reason: skipReason })
                                    : t('routers.optimizer.preview.diffEmpty.unchanged')}
                              />
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>
      </>)}
    </form>
    {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
