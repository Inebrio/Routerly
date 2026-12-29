import { RevisionConflictNotice, isRevisionConflict } from '../../components/RevisionConflictNotice';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';
import {
  getProfiles,
  assignRouterProfiles,
  previewSecurity,
  updateRouter,
  type GuardrailConfig,
  type GuardrailRule,
  type PiiConfig,
  type PiiPolicy,
  type SecurityProfile,
  type SecurityPreviewResult,
} from '../../api';
import { SearchableSelect } from '../../components/SearchableSelect';
import { PendingProfileNotice, ReadOnlyFieldset, StartFromProfile } from '../../components/ProfileDraftControls';
import { useProfileDraft } from '../../hooks/useProfileDraft';
import { useUnsavedChanges, UnsavedChangesModal } from '../../hooks/useUnsavedChanges';
import { FeatureSwitch } from '../../components/FeatureSwitch';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { AdvancedSettings } from '../../components/AdvancedSettings';
import { Toggle } from '../../components/Toggle';
import { isolated } from '../../utils/isolated';
import {
  SecurityRulesEditor,
  ruleSideText,
  normalizeGuardActions,
  validateSecurityRules,
  type RuleWithId,
} from '../../components/SecurityRulesEditor';
import { useRouter } from './RouterLayout';
import { useAuth } from '../../AuthContext';
import { uuid } from '../../utils/uuid';
import { profileLabel } from '../../utils/profiles';

export function RouterSecurityTab() {
  const { t } = useTranslation();
  const { router, setRouter, reloadRouter } = useRouter();
  const canWrite = useAuth().can('router:write');

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState('');
  const [conflict, setConflict] = useState<{ partial: boolean } | null>(null);
  const [reloading, setReloading] = useState(false);
  const [profiles, setProfiles] = useState<SecurityProfile[]>([]);
  // What turning security off would stop, asked from the service when the confirmation opens.
  const [confirming, setConfirming] = useState(false);
  const [stops, setStops] = useState<SecurityPreviewResult | 'failed' | null>(null);

  // Guardrails state
  // What the tab does not edit (detectInjection, injectionScope...) goes back as it was read.
  const [guardrailSettings, setGuardrailSettings] = useState<Omit<GuardrailConfig, 'rules'>>({});
  const [rules, setRules] = useState<RuleWithId[]>([]);

  // PII state
  const [piiPolicies, setPiiPolicies] = useState<PiiPolicy[]>([]);

  // Profile/custom choice, local until saved. The custom editor below always
  // shows what is stored, whichever mode is selected.
  const draft = useProfileDraft(router?.securityProfileId);
  // The security switch (ROUT-924), local until saved with the rest of the tab.
  const savedOn = router?.securityEnabled === true;
  const [enabled, setEnabled] = useState(savedOn);
  useEffect(() => { setEnabled(savedOn); }, [savedOn]);
  const flagChanged = enabled !== savedOn;
  // What the checks cannot read (RLY-702): a setting of the router, saved with the tab while security is on.
  const savedForward = router?.forwardUnreadableRequests === true;
  const [forward, setForward] = useState(savedForward);
  useEffect(() => { setForward(savedForward); }, [savedForward]);
  const forwardChanged = enabled && forward !== savedForward;
  // A changed setting or a pending profile is unsaved work: leaving the page asks first.
  const { isBlocked, proceed, reset } = useUnsavedChanges(flagChanged || forwardChanged || draft.isPending);

  useEffect(() => {
    getProfiles('security')
      .then(list => setProfiles(list.filter((p): p is SecurityProfile => p.kind === 'security')))
      .catch(() => setProfiles([]));
  }, []);

  // What runs in profile mode, resolved by the service for the choice on screen
  // (saved or not): the same resolution a real request goes through.
  const [effective, setEffective] = useState<SecurityPreviewResult | null>(null);
  const [effectiveErr, setEffectiveErr] = useState('');
  const routerId = router?.id;
  const selection = draft.selected;
  useEffect(() => {
    setEffective(null);
    setEffectiveErr('');
    if (!routerId || selection === undefined) return;
    let current = true;
    previewSecurity({ routerId, security: selection })
      .then(r => { if (current) setEffective(r); })
      .catch((e: unknown) => { if (current) setEffectiveErr(e instanceof Error ? e.message : t('routers.security.effective.failed')); });
    return () => { current = false; };
  }, [routerId, selection, t]);

  useEffect(() => {
    if (!router) return;
    const g = router.guardrails;
    const { rules: stored, ...settings } = g ?? { rules: undefined };
    setGuardrailSettings(settings);
    if (g) {
      setRules((stored ?? []).map(r => normalizeGuardActions({ ...r, _id: uuid() })));
    }
    const p = router.pii;
    if (p) {
      setPiiPolicies(p.policies ?? []);
    }
  }, [router]);

  const { regexErrorsByRule, moderationErrorIds } = validateSecurityRules(rules);
  const saveDisabled = saving || (draft.isCustom && (Object.keys(regexErrorsByRule).length > 0 || moderationErrorIds.size > 0));

  const modelsPayload = () => (router?.models ?? []).map(m => ({ modelId: m.modelId, ...(m.prompt ? { prompt: m.prompt } : {}) }));

  // Off: only the switch is sent with its confirmation; the stored configuration is not rewritten,
  // and a pending profile or local edit is dropped. On: the content first, the switch last, so a
  // failed write never leaves a configuration running that was not saved (ROUT-924).
  async function doSave() {
    if (!router) return;
    setErr('');
    setConflict(null);
    setSaving(true);
    // Each step sends the revision the previous one returned (the page's own would be a false conflict).
    let latest = router;
    try {
      if (!enabled) {
        latest = await updateRouter(router.id, { revision: latest.revision, name: router.name, models: modelsPayload(), securityEnabled: false, confirmDisableSecurity: true });
        draft.discard();
        setForward(savedForward);
      } else {
        const strippedRules: GuardrailRule[] = rules.map(({ _id: _dropped, ...rest }) => rest);
        const guardrailsPayload: GuardrailConfig = {
          ...guardrailSettings,
          rules: strippedRules,
        };
        // Drop rows that would scrub nothing (empty entity set + no patterns), e.g. a freshly
        // added policy the user never configured. entities undefined = all entities = kept.
        const validPolicies = piiPolicies.filter(p => p.entities?.length !== 0 || (p.customPatterns?.length ?? 0) > 0);
        const piiPayload: PiiConfig = {
          policies: validPolicies,
        };
        if (draft.isCustom) {
          latest = await updateRouter(router.id, {
            revision: latest.revision,
            name: router.name,
            models: modelsPayload(),
            guardrails: guardrailsPayload,
            pii: piiPayload,
          });
          if (draft.isPending) latest = await assignRouterProfiles(router.id, { revision: latest.revision, security: { mode: 'custom' } });
        } else {
          latest = await assignRouterProfiles(router.id, { revision: latest.revision, security: draft.selected ?? null });
        }
        if (flagChanged || forwardChanged) {
          latest = await updateRouter(router.id, {
            revision: latest.revision,
            name: router.name,
            models: modelsPayload(),
            ...(flagChanged ? { securityEnabled: true } : {}),
            ...(forwardChanged ? { forwardUnreadableRequests: forward } : {}),
          });
        }
      }
      setRouter(latest);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (e) {
      // Stop at the failed write: show the last saved state; the switch stays changed, so Save repeats.
      if (latest !== router) setRouter(latest);
      if (isRevisionConflict(e)) setConflict({ partial: latest !== router });
      else setErr(e instanceof Error ? e.message : t('routers.security.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  // Turning off saves only the switch, so the rules of the hidden body do not block it.
  const turningOff = flagChanged && !enabled;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!router || (turningOff ? saving : saveDisabled)) return;
    if (turningOff) {
      // Turning off asks first, with what would stop; the service counts it.
      setStops(null);
      setConfirming(true);
      try {
        setStops(await previewSecurity({ routerId: router.id }));
      } catch {
        setStops('failed');
      }
      return;
    }
    await doSave();
  }

  if (!router) return null;

  const assignedProfileId = draft.selected ?? '';
  const profileAssigned = !draft.isCustom;
  const assignedProfile = profiles.find(p => p.id === assignedProfileId);
  const defaultProfileId = profiles.find(p => p.builtin)?.id ?? '';
  const nameOfProfile = (id: string) => { const p = profiles.find(x => x.id === id); return p ? profileLabel(t, p) : id; };
  const profileOptions = [
    ...profiles.filter(p => p.builtin).map(p => ({ value: p.id, label: t('routers.security.profileSelect.builtinLabel', { label: profileLabel(t, p) }) })),
    ...profiles.filter(p => !p.builtin).map(p => ({ value: p.id, label: profileLabel(t, p) })),
  ];

  function onSelectMode(next: 'profile' | 'custom') {
    if ((next === 'profile') === profileAssigned) return;
    if (next === 'custom') { draft.selectCustom(); return; }
    // Security has no built-in profile, so profile mode usually begins with no profile.
    if (defaultProfileId) draft.selectProfile(defaultProfileId);
    else draft.selectNone();
  }

  function copyProfile(id: string) {
    const p = profiles.find(x => x.id === id);
    if (!p) return;
    const { rules: stored, ...settings } = p.guardrails;
    // A setting the profile does not have keeps the router's: copying deletes nothing.
    setGuardrailSettings(current => ({ ...current, ...settings }));
    setRules((stored ?? []).map(r => normalizeGuardActions({ ...r, _id: uuid() })));
    setPiiPolicies(p.pii.policies ?? []);
  }

  // Saving is needed for a changed switch or setting, and for a profile or rules change while it is on.
  const showSave = canWrite && (flagChanged || forwardChanged || (enabled && (!profileAssigned || draft.isPending)));

  return (
    <>
    <form onSubmit={(e) => { void handleSubmit(e); }} style={{ maxWidth: 800 }}>
      {conflict && <RevisionConflictNotice partial={conflict.partial} reloading={reloading} onReload={() => { setReloading(true); void reloadRouter().finally(() => setReloading(false)); }} />}
      {err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}
      <FeatureSwitch
        testId="security-master"
        heading={<label className="form-label">{t('routers.security.title')}</label>}
        description={<p className="call-config-note">{t('routers.security.description')}</p>}
        label={t('routers.security.enable')}
        checked={enabled}
        disabled={!canWrite}
        onChange={setEnabled}
        offNote={t('routers.security.offHint')}
      />

      {enabled && (<>
      {draft.isPending && (
        <PendingProfileNotice
          profileLabel={draft.isCustom || draft.isNone ? null : nameOfProfile(assignedProfileId)}
          none={draft.isNone}
          onDiscard={draft.discard}
        />
      )}

      <ReadOnlyFieldset readOnly={!canWrite}>
      <div className="form-group">
        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          <button
            type="button"
            className={`btn btn-sm ${profileAssigned ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => onSelectMode('profile')}
          >
            {t('routers.security.mode.profile')}
          </button>
          <button
            type="button"
            className={`btn btn-sm ${profileAssigned ? 'btn-secondary' : 'btn-primary'}`}
            onClick={() => onSelectMode('custom')}
          >
            {t('routers.security.mode.custom')}
          </button>
        </div>

        {profileAssigned && (
          <>
            <SearchableSelect
              style={{ maxWidth: 420 }}
              ariaLabel={t('routers.security.profileSelect.ariaLabel')}
              value={assignedProfileId}
              onChange={v => (v ? draft.selectProfile(v) : draft.selectNone())}
              clearable
              placeholder={t('routers.security.profileSelect.none')}
              options={profileOptions}
            />
            <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: 10, lineHeight: 1.45 }}>
              {draft.isNone ? t('routers.security.profileSelect.noneHint') : t('routers.security.profileSelect.hint')}
            </p>
            <div className="form-label" style={{ marginTop: 16 }}>{t('routers.security.effective.title')}</div>
            {effectiveErr ? (
              <div className="form-error">{effectiveErr}</div>
            ) : !effective ? (
              <span className="spinner" aria-label={t('routers.security.effective.loading')} />
            ) : effective.guardrails.rules.length === 0 && effective.pii.policies.length === 0 && !effective.guardrails.detectInjection ? (
              <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: 0 }}>{t('routers.security.effective.empty')}</p>
            ) : (
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: '0.8rem', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                {effective.guardrails.detectInjection && <li>{t('profiles.list.summary.injection')}</li>}
                {effective.guardrails.rules.map((r, i) => (
                  <li key={`rule-${i}`}>
                    {t(`common.securityRules.ruleType.${r.type}`, { defaultValue: r.type })} ({ruleSideText(t, r)})
                    {r.block === true ? t('routers.security.profileSelect.blockingSuffix') : ''}
                    {r.enabled === false ? t('routers.security.profileSelect.disabledSuffix') : ''}
                  </li>
                ))}
                {effective.pii.policies.map((p, i) => (
                  <li key={`pii-${i}`}>{t('routers.security.profileSelect.piiRedaction', { target: ruleSideText(t, { target: p.target } as GuardrailRule) })}{p.mode === 'reversible' ? ` · ${t('common.securityRules.piiModeReversible')}` : ''}{p.enabled === false ? t('routers.security.profileSelect.disabledSuffix') : ''}</li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      {!profileAssigned && (
        <>
          <StartFromProfile
            options={profileOptions}
            hasCustom={rules.length > 0 || piiPolicies.length > 0}
            onCopy={copyProfile}
          />
          <SecurityRulesEditor
            rules={rules}
            setRules={setRules}
            piiPolicies={piiPolicies}
            setPiiPolicies={setPiiPolicies}
          />

        </>
      )}

      {router.kind !== 'orchestrator' && (
        <div style={{ marginBottom: 16 }}>
          <AdvancedSettings forceOpen={savedForward} testId="security-advanced">
            <Toggle
              checked={forward}
              disabled={!canWrite}
              onChange={setForward}
              label={t('routers.security.forwardUnreadable.label')}
              hint={router.kind === 'passthrough'
                ? isolated(t, 'routers.security.forwardUnreadable.passthroughHint', { path: `/passthrough/${router.slug ?? ''}` }, ['path'])
                : t('routers.security.forwardUnreadable.hint')}
            />
          </AdvancedSettings>
        </div>
      )}

      </ReadOnlyFieldset>
      </>)}

      {showSave && (
        <button
          type="submit"
          className="btn btn-primary"
          disabled={turningOff ? saving : saveDisabled}
          style={saved ? { background: '#16a34a', borderColor: '#16a34a' } : {}}
        >
          {saving ? (
            <span className="spinner" />
          ) : saved ? (
            <><Check size={15} style={{ marginRight: 6 }} />{t('routers.security.saved')}</>
          ) : (
            t('routers.security.saveButton')
          )}
        </button>
      )}
    </form>
    {confirming && (
      <ConfirmDialog
        danger
        message={t('routers.security.confirmOff.message')}
        confirmLabel={t('routers.security.confirmOff.confirm')}
        onConfirm={() => { setConfirming(false); void doSave(); }}
        onCancel={() => setConfirming(false)}
      >
        {stops === 'failed' ? (
          <p style={{ margin: 0 }}>{t('routers.security.confirmOff.fallback')}</p>
        ) : stops ? (
          <>
            <p style={{ margin: 0 }}>{t('routers.security.confirmOff.counts', { rules: stops.active.rules, pii: stops.active.piiPolicies })}</p>
            {stops.pipeline.kind === 'profile' && <p style={{ margin: '8px 0 0' }}>{t('routers.security.confirmOff.profile', { profile: stops.pipeline.label })}</p>}
          </>
        ) : null}
      </ConfirmDialog>
    )}
    {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
