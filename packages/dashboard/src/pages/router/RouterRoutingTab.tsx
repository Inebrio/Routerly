import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2, GripVertical, Check } from 'lucide-react';
import { updateRouter, getProfiles, assignRouterProfiles, getRouterPrivacy, previewRouterPrivacy, type RoutingProfile } from '../../api';
import { modelsOfKind, toModelOptions } from '../../utils/models';
import { useModelList } from '../../hooks/useModelList';
import { BlockedModelNotice, ModelListNotice } from '../../components/BlockedModelNotice';
import { PASSTHROUGH_MODEL_ID, ORCHESTRATOR_POLICY_TYPES, supportsRoutingProfile, isModelRoutable, DEFAULT_RANKING_ALGORITHM, type RankingAlgorithmId, type RankingDecisionConfig, type RoutingPolicy, type PrivacyRequirements, type RouterPrivacyDiagnostics, isEmbeddingModel } from '@routerly/shared';
import { useRouter } from './RouterLayout';
import { useAuth } from '../../AuthContext';
import { SearchableSelect } from '../../components/SearchableSelect';
import { RankingAlgorithmField, rankingDecisionDiffers } from '../../components/RankingAlgorithmField';
import { PassthroughExceptionsCard, exceptionErrors, type ExceptionRow, type ExceptionRowErrors } from '../../components/PassthroughExceptionsCard';
import { EffectivePolicies } from '../../components/EffectivePolicies';
import { PendingProfileNotice, ReadOnlyFieldset, StartFromProfile } from '../../components/ProfileDraftControls';
import { useProfileDraft } from '../../hooks/useProfileDraft';
import {
  PrivacyRequirementsEditor, PrivacyEligibilityTable, privacyRequirementsForSave, privacyRequirementsText,
} from '../../components/PrivacyRequirementsEditor';
import { RoutingPoliciesEditor, mkPolicyId, type PolicyItem } from '../../components/RoutingPoliciesEditor';
import { decisionErrorText, policiesConfigError } from '../../components/routingPolicyValidation';
import { useUnsavedChanges, UnsavedChangesModal } from '../../hooks/useUnsavedChanges';
import { profileLabel } from '../../utils/profiles';

type TargetModel = {
  internalId: string; // for React keys
  modelId: string;
  prompt: string;
};


/** Maps service `exceptions[i].match|targetModelId` field paths onto the row keys. */
function serverFieldErrors(fields: { path: string; message: string }[], rows: ExceptionRow[]): ExceptionRowErrors {
  const out: ExceptionRowErrors = {};
  for (const f of fields) {
    const m = /^exceptions\[(\d+)\]\.(match|targetModelId)$/.exec(f.path);
    const row = m ? rows[Number(m[1])] : undefined;
    if (!m || !row) continue;
    out[row.key] = { ...out[row.key], [m[2] === 'match' ? 'match' : 'target']: f.message };
  }
  return out;
}

/** The policy whose intents the target models are associated with: semantic-intent, or decision in mode intents (ROUT-896). */
const isIntentPolicy = (p: { type: string; enabled: boolean; config?: Record<string, unknown> }): boolean =>
  p.enabled && (p.type === 'semantic-intent' || (p.type === 'decision' && p.config?.mode === 'intents'));

export function RouterRoutingTab() {
  const { t } = useTranslation();
  const { router, setRouter } = useRouter();
  const { can } = useAuth();
  const canWrite = can('router:write');
  const canReadPrivacy = can('router:read');
  // The one read of the tab: `models` is the whole list (undefined while loading, on error or without model:read).
  const canReadModels = can('model:read');
  const { models, state: modelsState } = useModelList(canReadModels);
  const loading = canReadModels && modelsState === 'loading';
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState('');

  const [policies, setPolicies] = useState<PolicyItem[]>([]);
  const [targetModels, setTargetModels] = useState<TargetModel[]>([]);
  const [rankingAlgorithm, setRankingAlgorithm] = useState<RankingAlgorithmId>(DEFAULT_RANKING_ALGORITHM);
  const [rankingDecision, setRankingDecision] = useState<RankingDecisionConfig | undefined>(undefined);
  const [exceptions, setExceptions] = useState<ExceptionRow[]>([]);
  // Field errors from the service (422 `fields`), cleared on the next edit.
  const [serverExceptionErrors, setServerExceptionErrors] = useState<ExceptionRowErrors>({});
  const [profiles, setProfiles] = useState<RoutingProfile[]>([]);
  // undefined until the operator touches the editor: then the save keeps the stored value.

  const [privacyReq, setPrivacyReq] = useState<PrivacyRequirements | undefined>(undefined);
  const [diag, setDiag] = useState<RouterPrivacyDiagnostics | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagError, setDiagError] = useState('');

  // Drag state
  const [draggedTargetIdx, setDraggedTargetIdx] = useState<number | null>(null);
  const [promptHoverIdx, setPromptHoverIdx] = useState<number | null>(null);

  const isOrchestrator = router?.kind === 'orchestrator';
  // ROUT-937: an orchestrator orders its candidates with its own policies only, so it has no profile choice.
  const takesProfile = supportsRoutingProfile(router?.kind);

  // Profile/custom choice, local until saved. The custom policies below always
  // show what is stored, whichever mode is selected.
  const draft = useProfileDraft(takesProfile ? router?.routingProfileId : undefined);

  useEffect(() => {
    if (!takesProfile) return;
    getProfiles('routing')
      .then(list => setProfiles(list.filter((p): p is RoutingProfile => p.kind === 'routing')))
      .catch(() => setProfiles([]));
  }, [takesProfile]);

  useEffect(() => {
    /* v8 ignore next */
    if (router) {
      const mkId = () => Math.random().toString(36).substring(7);

      if (router.policies && router.policies.length > 0) {
        setPolicies(router.policies.map(p => ({ ...p, internalId: mkId() })));
      } else {
        setPolicies([]);
      }

      setRankingAlgorithm(router.rankingAlgorithm ?? DEFAULT_RANKING_ALGORITHM);
      setRankingDecision(router.rankingDecision);
      setPrivacyReq(router.privacyRequirements);
      setExceptions((router.exceptions ?? []).map(e => ({ key: e.id, id: e.id, match: e.match, targetModelId: e.targetModelId })));
      setTargetModels(router.models.map(m => ({
        internalId: Math.random().toString(36).substring(7),
        modelId: m.modelId,
        prompt: m.prompt || '',
      })));
    }
  }, [router]);

  // Eligibility is recomputed whenever the stored router changes (after a save, a profile assignment).
  useEffect(() => {
    if (!router || !canReadPrivacy) return;
    let live = true;
    setDiagLoading(true);
    setDiagError('');
    getRouterPrivacy(router.id)
      .then(d => { if (live) setDiag(d); })
      .catch(e => { if (live) setDiagError(e instanceof Error ? e.message : t('privacy.errors.loadFailed')); })
      .finally(() => { if (live) setDiagLoading(false); });
    return () => { live = false; };
  }, [router, canReadPrivacy]);

  // While the requirements are edited, show what they would do before they are saved (same service computation, nothing stored).
  const privacyDraftKey = JSON.stringify(privacyRequirementsForSave(privacyReq));
  const privacySavedKey = JSON.stringify(privacyRequirementsForSave(router?.privacyRequirements));
  useEffect(() => {
    if (!router || !canReadPrivacy || privacyDraftKey === privacySavedKey) return;
    let live = true;
    const timer = setTimeout(() => {
      previewRouterPrivacy(router.id, JSON.parse(privacyDraftKey))
        .then(d => { if (live) { setDiag(d); setDiagError(''); } })
        .catch(e => { if (live) setDiagError(e instanceof Error ? e.message : t('privacy.errors.loadFailed')); });
    }, 400);
    return () => { live = false; clearTimeout(timer); };
  }, [privacyDraftKey, privacySavedKey, router, canReadPrivacy]);

  const isDirty = (() => {
    /* v8 ignore next */
    if (!router) return false;

    if (rankingAlgorithm !== (router.rankingAlgorithm ?? DEFAULT_RANKING_ALGORITHM)) return true;
    if (rankingAlgorithm === 'decision-model' && rankingDecisionDiffers(rankingDecision, router.rankingDecision)) return true;

    const savedPolicies = router.policies || [];
    if (policies.length !== savedPolicies.length) return true;
    for (let i = 0; i < policies.length; i++) {
      const p1 = policies[i]!;
      const p2 = savedPolicies[i]!;
      if (p1.type !== p2.type || p1.enabled !== p2.enabled) return true;
      if (JSON.stringify(p1.config || {}) !== JSON.stringify(p2.config || {})) return true;
    }

    if (JSON.stringify(privacyRequirementsForSave(privacyReq)) !== JSON.stringify(privacyRequirementsForSave(router.privacyRequirements))) return true;

    if (JSON.stringify(exceptions.map(({ id, match, targetModelId }) => ({ id, match: match.trim(), targetModelId }))) !== JSON.stringify((router.exceptions ?? []).map(({ id, match, targetModelId }) => ({ id, match, targetModelId })))) return true;

    /* v8 ignore next */
    const savedTargets = router.models || [];
    if (targetModels.length !== savedTargets.length) return true;
    if (targetModels.some((tm, i) => tm.modelId !== savedTargets[i]!.modelId || tm.prompt !== (savedTargets[i]!.prompt /* v8 ignore next */ || ''))) return true;
    return false;
  })();

  const { isBlocked, proceed, reset } = useUnsavedChanges(isDirty || draft.isPending);

  // --- Helpers for used model IDs ---
  function getUsedTargetModelIds(excludeIdx: number): Set<string> {
    const used = new Set<string>();
    targetModels.forEach((m, i) => { if (i !== excludeIdx) used.add(m.modelId); });
    return used;
  }

  // --- Semantic Intent / Model association helpers ---
  function getIntentsForModel(modelId: string): Set<string> {
    const result = new Set<string>();
    const semPolicy = policies.find(isIntentPolicy);
    /* v8 ignore next */
    if (!semPolicy) return result;
    /* v8 ignore next */
    const intents = (semPolicy.config?.intents ?? {}) as Record<string, { candidate_models: string[] }>;
    for (const [key, def] of Object.entries(intents)) {
      if (def.candidate_models?.includes(modelId)) result.add(key);
    }
    return result;
  }

  function toggleIntentForModel(modelId: string, intentKey: string) {
    const semPolicyIdx = policies.findIndex(isIntentPolicy);
    /* v8 ignore next */
    if (semPolicyIdx === -1) return;
    const semPolicy = policies[semPolicyIdx]!;
    /* v8 ignore next */
    const intents = { ...((semPolicy.config?.intents ?? {}) as Record<string, { examples: string[]; candidate_models: string[] }>) };
    const def = intents[intentKey];
    /* v8 ignore next */
    if (!def) return;
    /* v8 ignore next */
    const current = def.candidate_models ?? [];
    const next = current.includes(modelId)
      ? current.filter(id => id !== modelId)
      : [...current, modelId];
    intents[intentKey] = { ...def, candidate_models: next };
    updatePolicyConfig(semPolicyIdx, { intents });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  function updatePolicyConfig(idx: number, configUpdates: any) {
    setPolicies(prev => prev.map((p, i) => {
      /* v8 ignore next */
      if (i !== idx) return p;
      /* v8 ignore next */
      const base = p.config || {};
      return { ...p, config: { ...base, ...configUpdates } };
    }));
  }

  // --- Exceptions (passthrough only) ---
  const isPassthroughRouter = router?.kind === 'passthrough';
  const realTargetIds = targetModels.map(m => m.modelId).filter(id => id !== '' && id !== PASSTHROUGH_MODEL_ID);

  const [showExceptionErrors, setShowExceptionErrors] = useState(false);
  const localExceptionErrors = isPassthroughRouter ? exceptionErrors(exceptions, realTargetIds, t) : {};
  const shownExceptionErrors: ExceptionRowErrors = { ...serverExceptionErrors, ...(showExceptionErrors ? localExceptionErrors : {}) };

  // --- Target Models Handlers ---
  // Only models that receive traffic are offered; the ids already saved stay as they are.
  const targetPool = modelsOfKind(models ?? [], 'chat');
  const embeddingPool = modelsOfKind(models ?? [], 'embedding');
  const freeTargets = targetPool.filter(m => isModelRoutable(m) && !targetModels.some(tm => tm.modelId === m.id));
  function addTargetModel() {
    const firstAvailableId = freeTargets[0]?.id ?? '';
    setTargetModels(prev => [
      ...prev,
      {
        internalId: Math.random().toString(36).substring(7),
        modelId: firstAvailableId,
        prompt: '',
      }
    ]);
  }

  function updateTargetModel(idx: number, field: keyof TargetModel, value: string) {
    /* v8 ignore next */
    setTargetModels(prev => prev.map((m, i) => i === idx ? { ...m, [field]: value } : m));
  }

  // Embedding models live in router.models too (one source of truth) but are edited in their own section.
  const isEmbeddingId = (id: string) => (models ?? []).some(m => m.id === id && isEmbeddingModel(m));
  function addEmbeddingModel(modelId: string) {
    if (!modelId) return;
    setTargetModels(prev => [...prev, { internalId: Math.random().toString(36).substring(7), modelId, prompt: '' }]);
  }

  function removeTargetModel(idx: number) {
    setTargetModels(prev => prev.filter((_, i) => i !== idx));
  }

  // Target Drag Drop
  function onDragStartTarget(e: React.DragEvent, idx: number) {
    setDraggedTargetIdx(idx);
    e.dataTransfer.effectAllowed = 'move';
    /* v8 ignore next 3 */
    setTimeout(() => {
      const el = document.getElementById(`target-row-${idx}`);
      if (el) el.style.opacity = '0.4';
    }, 0);
  }
  function onDragEnterTarget(e: React.DragEvent, targetIdx: number) {
    e.preventDefault();
    /* v8 ignore next */
    if (draggedTargetIdx === null || draggedTargetIdx === targetIdx) return;
    setTargetModels(prev => {
      const copy = [...prev];
      const draggedItem = copy[draggedTargetIdx]!;
      copy.splice(draggedTargetIdx, 1);
      copy.splice(targetIdx, 0, draggedItem);
      return copy;
    });
    setDraggedTargetIdx(targetIdx);
  }
  function onDragEndTarget(e: React.DragEvent, idx: number) {
    setDraggedTargetIdx(null);
    const el = document.getElementById(`target-row-${idx}`);
    /* v8 ignore next */
    if (el) el.style.opacity = '1';
  }

  // --------------------------------

  async function doSave() {
    /* v8 ignore next */
    if (!router) return;
    setErr('');

    // Validate: target models cannot repeat
    const targetIds = targetModels.map(m => m.modelId);
    if (new Set(targetIds).size !== targetIds.length) {
      setErr(t('routers.routing.errors.duplicateTargets'));
      return;
    }

    if (isPassthroughRouter && Object.keys(localExceptionErrors).length > 0) {
      setShowExceptionErrors(true);
      setErr(t('routers.routing.exceptions.errors.fix'));
      return;
    }

    const policyErr = profileAssigned ? undefined : policiesConfigError(policies);
    if (policyErr) {
      setErr(t(policyErr));
      return;
    }

    setSaving(true);
    let assigning = false;
    try {
      const payload: Parameters<typeof updateRouter>[1] = {
        name: router.name,
        policies: policies.map(p => {
          const { internalId: _internalId, ...rest } = p;
          return rest;
        }),
        models: targetModels.map(m => ({
          modelId: m.modelId,
          ...(m.prompt.trim() ? { prompt: m.prompt.trim() } : {}),
        })),
        ...(router.timeoutMs !== undefined && { timeoutMs: router.timeoutMs }),
        ...(rankingAlgorithm !== (router.rankingAlgorithm ?? DEFAULT_RANKING_ALGORITHM) && { rankingAlgorithm }),
        ...(rankingAlgorithm === 'decision-model' && rankingDecision && rankingDecisionDiffers(rankingDecision, router.rankingDecision) && { rankingDecision }),
        // null clears the stored requirements; only sent when changed so a stale form never overwrites them.
        ...(JSON.stringify(privacyRequirementsForSave(privacyReq)) !== JSON.stringify(privacyRequirementsForSave(router.privacyRequirements)) && { privacyRequirements: privacyRequirementsForSave(privacyReq) }),
        ...(isPassthroughRouter && { exceptions: exceptions.map(e => ({ ...(e.id ? { id: e.id } : {}), match: e.match.trim(), targetModelId: e.targetModelId })) }),
      };
      let updated = await updateRouter(router.id, payload);
      assigning = draft.isPending;
      if (draft.isPending) updated = await assignRouterProfiles(router.id, { routing: draft.selected ?? { mode: 'custom' } });
      setRouter(updated);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (err) {
      const fields = (err as { fields?: { path: string; message: string }[] }).fields;
      if (fields?.length) setServerExceptionErrors(serverFieldErrors(fields, exceptions));
      setErr(decisionErrorText(t, err) ?? (err instanceof Error ? err.message : t(assigning ? 'routers.routing.errors.assignProfileFailed' : 'routers.routing.errors.saveFailed')));
    } finally {
      setSaving(false);
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    void doSave();
  }

  const assignedProfileId = draft.selected ?? '';
  const profileAssigned = assignedProfileId !== '';

  // Policies actually in force: the assigned profile's, or this router's own.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  const effectivePolicies: { type: string; enabled: boolean; config?: Record<string, any> }[] =
    profileAssigned
      // Without profiles:read the list is empty: the service's own description of the saved profile still tells the truth.
      ? (profiles.find(p => p.id === assignedProfileId)?.policies ?? (router?.effectiveRouting?.routingProfile?.id === assignedProfileId ? router.effectiveRouting.policies : []))
      : policies;

  const isAiRoutingEnabled = effectivePolicies.some(p => p.type === 'llm' && p.enabled);
  const isAutoRoutingEnabled = effectivePolicies.find(p => p.type === 'llm')?.config?.autoRouting /* v8 ignore next */ ?? true;
  // The decision policy reads the same per-model guidance when it scores candidates (mode models, ROUT-896).
  const decisionReadsPrompt = effectivePolicies.some(p => p.type === 'decision' && p.enabled && p.config?.mode === 'models');
  const showPromptInput = (isAiRoutingEnabled && !isAutoRoutingEnabled) || decisionReadsPrompt;

  // Intent chips edit the policy config, so they only show for this router's own policies.
  const semanticIntentPolicy = profileAssigned ? undefined : policies.find(isIntentPolicy);
  const isSemanticIntentEnabled = !!semanticIntentPolicy;
  const semanticIntents = isSemanticIntentEnabled
    ? (semanticIntentPolicy!.config?.intents ?? {}) as Record<string, { examples: string[]; candidate_models: string[] }>
    : {};
  // Auto is the intended default; fall back to any built-in, then to any profile.
  const defaultProfileId = profiles.find(p => p.id === 'auto')?.id ?? profiles.find(p => p.builtin)?.id ?? profiles[0]?.id ?? '';

  const nameOfProfile = (id: string) => { const p = profiles.find(x => x.id === id); return p ? profileLabel(t, p) : id; };
  const profileOptions = [
    ...profiles.filter(p => p.builtin).map(p => ({ value: p.id, label: `${profileLabel(t, p)} ${t('routers.routing.form.builtinSuffix')}` })),
    ...profiles.filter(p => !p.builtin).map(p => ({ value: p.id, label: profileLabel(t, p) })),
  ];

  function onSelectMode(next: 'profile' | 'custom') {
    if ((next === 'profile') === profileAssigned) return;
    if (next === 'custom') { draft.selectCustom(); return; }
    if (!defaultProfileId) {
      setErr(t('routers.routing.errors.noProfileAvailable'));
      return;
    }
    draft.selectProfile(defaultProfileId);
  }

  function copyProfile(id: string) {
    const p = profiles.find(x => x.id === id);
    if (p) setPolicies(p.policies.map(x => ({ ...x, internalId: mkPolicyId() })));
  }

  if (loading) return (
    <div style={{ maxWidth: 768, animation: 'fade-in 0.2s ease' }} className="loading-center">
      <div className="spinner" />
    </div>
  );

  return (
    <>
      <form onSubmit={handleSubmit} style={{ maxWidth: 800 }}>
        {err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}
        {draft.isPending && (
          <PendingProfileNotice
            profileLabel={draft.isCustom ? null : (nameOfProfile(assignedProfileId))}
            onDiscard={draft.discard}
          />
        )}

        <ReadOnlyFieldset readOnly={!canWrite}>
        {isOrchestrator && (
          <div className="form-group" style={{ marginBottom: 24 }}>
            <label className="form-label">{t('routers.routing.form.routing')}</label>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 0 }}>
              {t('routers.orchestrator.routingPoliciesHint')}
            </p>
          </div>
        )}
        {takesProfile && (
        <div className="form-group">
          <label className="form-label">{t('routers.routing.form.routing')}</label>
          <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 12 }}>
            {t('routers.routing.form.routingHint')}
          </p>
          <div style={{ display: 'flex', gap: 8, marginBottom: profileAssigned ? 16 : 0 }}>
            <button
              type="button"
              className={`btn btn-sm ${profileAssigned ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => onSelectMode('profile')}
            >
              {t('routers.routing.form.profileMode')}
            </button>
            <button
              type="button"
              className={`btn btn-sm ${profileAssigned ? 'btn-secondary' : 'btn-primary'}`}
              onClick={() => onSelectMode('custom')}
            >
              {t('routers.routing.form.customMode')}
            </button>
          </div>
          {profileAssigned && (
            <>
              <SearchableSelect
                style={{ maxWidth: 420 }}
                ariaLabel={t('routers.routing.form.routingProfile')}
                value={assignedProfileId}
                onChange={draft.selectProfile}
                options={profileOptions}
              />
              <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: 10, lineHeight: 1.45 }}>
                {t('routers.routing.form.profileHint')}
              </p>
              <div style={{ marginTop: 16 }}>
                <RankingAlgorithmField value={profiles.find(p => p.id === assignedProfileId)?.rankingAlgorithm} decision={profiles.find(p => p.id === assignedProfileId)?.rankingDecision} readOnly source="profile" models={models} modelsState={modelsState} />
              </div>
              <div style={{ marginTop: 10 }}><EffectivePolicies testId="profile-policies" policies={effectivePolicies as RoutingPolicy[]} /></div>
            </>
          )}
        </div>
        )}

        {!profileAssigned && (
          <>
            {takesProfile && (
              <>
                <div style={{ margin: '24px 0', borderTop: '1px solid var(--border)' }} />
                <StartFromProfile
                  options={profileOptions}
                  hasCustom={policies.length > 0}
                  onCopy={copyProfile}
                />
              </>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 24 }}>
              <RankingAlgorithmField value={rankingAlgorithm} onChange={setRankingAlgorithm} decision={rankingDecision} onDecisionChange={setRankingDecision} models={models} modelsState={modelsState} context={isOrchestrator ? 'orchestrator' : 'router'} />
              <RoutingPoliciesEditor
                policies={policies}
                setPolicies={setPolicies}
                models={models}
                modelsState={modelsState}
                {...(isOrchestrator ? { allowedTypes: ORCHESTRATOR_POLICY_TYPES, kind: 'orchestrator' as const } : {})}
                llmDefaults={{
                  ...(router?.routingModelId ? { routingModelId: router.routingModelId } : {}),
                  ...(router?.fallbackRoutingModelIds ? { fallbackModelIds: router.fallbackRoutingModelIds } : {}),
                }}
              />
            </div>
          </>
        )}

        {!isOrchestrator && (
        <>
        <div style={{ margin: '32px 0 24px', borderTop: '1px solid var(--border)' }} />

        {/* Target Models Section */}
        <div className="form-group">
          <label className="form-label" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span>{t('routers.routing.targetModels.heading')}</span>
          </label>

          <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 16 }}>
            {t('routers.routing.targetModels.hint')}
          </p>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {targetModels.map((item, idx) => {
              if (isEmbeddingId(item.modelId)) return null;
              const isPassthrough = item.modelId === PASSTHROUGH_MODEL_ID;
              return (
              <div
                key={item.internalId}
                id={`target-row-${idx}`}
                draggable={canWrite && promptHoverIdx !== idx}
                onDragStart={(e) => onDragStartTarget(e, idx)}
                onDragEnter={(e) => onDragEnterTarget(e, idx)}
                onDragEnd={(e) => onDragEndTarget(e, idx)}
                /* v8 ignore next */
                onDragOver={(e) => e.preventDefault()}
                style={{
                  display: 'flex',
                  alignItems: isPassthrough ? 'center' : 'stretch',
                  gap: 12,
                  background: 'var(--surface-active)',
                  padding: '12px 12px 12px 6px',
                  borderRadius: 8,
                  border: '1px solid var(--border)',
                  cursor: promptHoverIdx === idx ? 'default' : 'grab',
                  transition: 'opacity 0.2s'
                }}
              >
                <div style={{ display: 'flex', alignItems: isPassthrough ? 'center' : 'flex-start', paddingTop: isPassthrough ? 0 : 6, color: 'var(--text-muted)' }}>
                  <GripVertical size={18} />
                </div>

                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {isPassthrough ? (
                    <div style={{ display: 'flex', alignItems: 'center' }}>
                      <span className="badge badge-neutral">{t('routers.routing.targetModels.passthroughLabel')}</span>
                    </div>
                  ) : (
                    <>
                      <div className="form-group" style={{ margin: 0 }}>
                        <label style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginBottom: 4, display: 'block' }}>{t('routers.routing.targetModels.endpointModel')}</label>
                        <SearchableSelect
                          value={item.modelId}
                          onChange={v => updateTargetModel(idx, 'modelId', v)}
                          placeholder={t('routers.routing.targetModels.selectModel')}
                          ariaLabel={`${t('routers.routing.targetModels.endpointModel')} ${idx + 1}`}
                          options={toModelOptions(models && targetPool.filter(m => m.id === item.modelId || !getUsedTargetModelIds(idx).has(m.id)), [item.modelId], models)
                            .sort((a, b) => a.label.localeCompare(b.label))}
                        />
                      </div>

                      {showPromptInput && (
                        <div
                          className="form-group"
                          style={{ margin: 0 }}
                          onMouseEnter={() => setPromptHoverIdx(idx)}
                          onMouseLeave={() => setPromptHoverIdx(null)}
                        >
                          <label style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginBottom: 4, display: 'block' }}>{t('routers.routing.targetModels.promptDefinition')}</label>
                          <textarea
                            className="form-input"
                            value={item.prompt}
                            onChange={e => updateTargetModel(idx, 'prompt', e.target.value)}
                            placeholder={t('routers.routing.targetModels.promptPlaceholder')}
                            rows={2}
                            style={{ fontSize: '0.9rem', resize: 'vertical', minHeight: '60px' }}
                          />
                        </div>
                      )}

                      {isSemanticIntentEnabled && Object.keys(semanticIntents).length > 0 && (
                        <div className="form-group" style={{ margin: 0 }}>
                          <label style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginBottom: 6, display: 'block' }}>{t('routers.routing.targetModels.intents')}</label>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            {Object.keys(semanticIntents).map(intentKey => {
                              const active = getIntentsForModel(item.modelId).has(intentKey);
                              return (
                                <button
                                  key={intentKey}
                                  type="button"
                                  onClick={() => toggleIntentForModel(item.modelId, intentKey)}
                                  style={{
                                    padding: '3px 10px',
                                    borderRadius: 12,
                                    border: `1px solid ${active ? 'var(--primary)' : 'var(--border)'}`,
                                    background: active ? 'var(--primary)' : 'transparent',
                                    color: active ? '#fff' : 'var(--text-secondary)',
                                    fontSize: '0.72rem',
                                    cursor: 'pointer',
                                    fontFamily: 'monospace',
                                    transition: 'all 0.15s',
                                  }}
                                >
                                  {intentKey}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>

                <div style={{ paddingTop: isPassthrough ? 0 : 20 }}>
                  <button
                    type="button"
                    onClick={() => removeTargetModel(idx)}
                    className="btn-icon danger"
                    disabled={isPassthrough}
                    title={isPassthrough ? t('routers.routing.targetModels.passthroughNotRemovable') : t('routers.routing.targetModels.removeTarget')}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </div>
              );
            })}

            {targetModels.every(m => isEmbeddingId(m.modelId)) && (
              <div className="empty-state" style={{ padding: 24, fontSize: '0.9rem' }}>
                {t('routers.routing.targetModels.empty')}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={addTargetModel}
            disabled={freeTargets.length === 0}
            style={{
              display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'center',
              width: '100%', padding: '10px', marginTop: 12,
              background: 'none', border: '1.5px dashed var(--border)', borderRadius: 8,
              color: 'var(--text-secondary)', fontSize: '0.9rem', cursor: 'pointer',
              transition: 'all 0.2s',
              opacity: freeTargets.length === 0 ? 0.4 : 1,
            }}
            onMouseEnter={e => {
              (e.currentTarget as HTMLButtonElement).style.borderColor = 'var(--primary)';
              (e.currentTarget as HTMLButtonElement).style.color = 'var(--primary)';
            }}
            onMouseLeave={e => {
              (e.currentTarget as HTMLButtonElement).style.borderColor = 'var(--border)';
              (e.currentTarget as HTMLButtonElement).style.color = 'var(--text-secondary)';
            }}
          >
            <Plus size={16} /> {t('routers.routing.targetModels.addTarget')}
          </button>
          <ModelListNotice state={modelsState} empty={!targetPool.some(isModelRoutable)} />
        </div>

        {/* Embedding models for /v1/embeddings clients: never candidates for chat */}
        <div className="form-group" style={{ marginTop: 24 }} data-testid="embedding-models-section">
          <label className="form-label">{t('routers.routing.embeddingModels.heading')}</label>
          <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 16 }}>
            {t('routers.routing.embeddingModels.hint')}
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {targetModels.map((item, idx) => {
              if (!isEmbeddingId(item.modelId)) return null;
              const blocked = toModelOptions(embeddingPool, [item.modelId], models).find(o => o.value === item.modelId)?.blocked;
              return (
              <div key={item.internalId} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 12px', border: '1px solid var(--border)', borderRadius: 8 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.85rem', overflowWrap: 'anywhere' }}>{item.modelId}</span>
                  {blocked && <BlockedModelNotice reason={blocked} />}
                </div>
                <span className="badge badge-neutral">{t('routers.routing.embeddingModels.badge')}</span>
                {canWrite && (
                  <button type="button" className="btn-icon danger" onClick={() => removeTargetModel(idx)} title={t('routers.routing.embeddingModels.remove')} aria-label={t('routers.routing.embeddingModels.remove')}>
                    <Trash2 size={16} />
                  </button>
                )}
              </div>
              );
            })}
            {!targetModels.some(m => isEmbeddingId(m.modelId)) && (
              <div className="empty-state" style={{ padding: 16, fontSize: '0.9rem' }}>{t('routers.routing.embeddingModels.empty')}</div>
            )}
          </div>
          {canWrite && (
            <div style={{ marginTop: 12 }}>
              <SearchableSelect
                value=""
                onChange={addEmbeddingModel}
                placeholder={t('routers.routing.embeddingModels.add')}
                ariaLabel={t('routers.routing.embeddingModels.add')}
                options={toModelOptions(embeddingPool.filter(m => !targetModels.some(tm => tm.modelId === m.id)))
                  .sort((a, b) => a.label.localeCompare(b.label))}
              />
              <ModelListNotice state={modelsState} empty={!embeddingPool.some(isModelRoutable)} />
            </div>
          )}
        </div>

        {isPassthroughRouter && (
        <>
        <div style={{ margin: '32px 0 24px', borderTop: '1px solid var(--border)' }} />
        <PassthroughExceptionsCard
          rows={exceptions}
          onChange={rows => { setExceptions(rows); setServerExceptionErrors({}); }}
          models={models}
          modelsState={modelsState}
          realTargetIds={realTargetIds}
          errors={shownExceptionErrors}
          readOnly={!canWrite}
        />
        </>
        )}

        </>
        )}

        <div style={{ margin: '32px 0 24px', borderTop: '1px solid var(--border)' }} />
        <PrivacyRequirementsEditor value={privacyReq} onChange={setPrivacyReq} readOnly={!canWrite} />
        {assignedProfileId !== '' && profiles.find(p => p.id === assignedProfileId)?.privacyRequirements && (
          <div style={{ marginTop: -8, marginBottom: 16, fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
            <span className="badge badge-neutral" style={{ marginRight: 8 }}>{t('privacy.requirements.fromProfile')}</span>
            {privacyRequirementsText(t, profiles.find(p => p.id === assignedProfileId)?.privacyRequirements)}
            <div style={{ color: 'var(--text-muted)', marginTop: 4 }}>
              {t('privacy.requirements.fromProfileHint', { label: nameOfProfile(assignedProfileId) })}
            </div>
          </div>
        )}
        {canReadPrivacy && <PrivacyEligibilityTable diag={diag} loading={diagLoading && !diag} error={diagError} />}

        </ReadOnlyFieldset>

        {canWrite && <div style={{ marginTop: 32 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={() => void doSave()}
            style={saved ? { background: '#16a34a', borderColor: '#16a34a', transition: 'background 0.2s, border-color 0.2s' } : { transition: 'background 0.2s, border-color 0.2s' }}
          >
            {saving ? (
              <span className="spinner" />
            ) : saved ? (
              <><Check size={15} style={{ marginRight: 6 }} />{t('routers.routing.form.saved')}</>
            ) : (
              t('routers.routing.form.saveRoutingConfiguration')
            )}
          </button>
        </div>}
      </form>

      {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
