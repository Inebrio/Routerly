import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DEFAULT_RANKING_ALGORITHM, SELECTOR_TYPES, type RankingAlgorithmId, type RankingDecisionConfig } from '@routerly/shared';
import type { TFunction } from 'i18next';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Save, ShieldOff } from 'lucide-react';
import {
  getProfiles, createProfile, updateProfile, getInstalledOptimizers,
  type CreateProfileBody, type FallbackStrategyType, type GuardrailConfig, type InstalledOptimizer,
  type PiiPolicy, type Profile, type ProfileKind, type SelectorType,
} from '../api';
import { useModelList } from '../hooks/useModelList';
import type { CallConfig, PrivacyRequirements } from '@routerly/shared';
import { PrivacyRequirementsEditor, privacyRequirementsForSave } from '../components/PrivacyRequirementsEditor';
import { CallConfigEditor, callConfigError } from '../components/CallConfigEditor';
import { RankingAlgorithmField, rankingDecisionDiffers } from '../components/RankingAlgorithmField';
import { SearchableSelect } from '../components/SearchableSelect';
import { ReadOnlyContext } from '../components/readOnlyContext';
import { RoutingPoliciesEditor, mkPolicyId, type PolicyItem } from '../components/RoutingPoliciesEditor';
import { policiesConfigError, policyErrorText } from '../components/routingPolicyValidation';
import {
  OptimizerStepsEditor, buildOptimizerSteps, mergeOptimizerRows, type OptimizerRow,
} from '../components/OptimizerStepsEditor';
import {
  SecurityRulesEditor, normalizeGuardActions, validateSecurityRules, type RuleWithId,
} from '../components/SecurityRulesEditor';
import { profileLabel } from '../utils/profiles';
import { PROFILES_URL } from '../components/RouterSectionTabs';
import { useAuth } from '../AuthContext';
import { uuid } from '../utils/uuid';

const FALLBACK_STRATEGIES: FallbackStrategyType[] = ['next-best', 'retry-after-cooldown', 'abort'];

function labelPlaceholders(t: TFunction): Record<ProfileKind, string> {
  return {
    routing: t('profiles.form.labelPlaceholders.routing'),
    optimizer: t('profiles.form.labelPlaceholders.optimizer'),
    security: t('profiles.form.labelPlaceholders.security'),
  };
}

/**
 * One form per profile kind: the kind is fixed by where you came from, either
 * the tab that opened the create page (`?kind=<kind>`), the profile being
 * cloned (`?base=<id>`) or the profile being edited. Nothing on the form asks
 * for it, since the three kinds share no field beyond the label; the config
 * editors are the same ones the router tabs use.
 */
export function ProfileFormPage() {
  const { t } = useTranslation();
  const LABEL_PLACEHOLDERS = labelPlaceholders(t);
  const { id } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const canRead = can('profiles:read');
  const canManage = can('profiles:manage');

  const isCreate = id === undefined;
  const baseId = searchParams.get('base') ?? '';
  const kindParam = searchParams.get('kind');
  const initialKind: ProfileKind =
    kindParam === 'optimizer' || kindParam === 'security' ? kindParam : 'routing';

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const errorRef = useRef<HTMLDivElement>(null);
  // Save sits at the bottom of a long form: bring the message into view when it changes.
  useEffect(() => { if (error) errorRef.current?.scrollIntoView?.({ block: 'center' }); }, [error]);
  const [builtin, setBuiltin] = useState(false);

  const [kind, setKind] = useState<ProfileKind>(initialKind);
  const [label, setLabel] = useState('');

  const [policies, setPolicies] = useState<PolicyItem[]>([]);
  const [rankingAlgorithm, setRankingAlgorithm] = useState<RankingAlgorithmId>(DEFAULT_RANKING_ALGORITHM);
  const [rankingDecision, setRankingDecision] = useState<RankingDecisionConfig | undefined>(undefined);
  const [storedDecision, setStoredDecision] = useState<RankingDecisionConfig | undefined>(undefined);
  // Value stored on the server; on create/clone it stays 'default' so a non-default pick is sent.
  const [storedRanking, setStoredRanking] = useState<RankingAlgorithmId>(DEFAULT_RANKING_ALGORITHM);
  const [selector, setSelector] = useState<SelectorType>('argmax');
  const [fallbackStrategy, setFallbackStrategy] = useState<FallbackStrategyType>('next-best');
  const { models, state: modelsState } = useModelList(canRead);
  // undefined until touched: the save then leaves the stored value alone.
  const [callConfig, setCallConfig] = useState<CallConfig | undefined>(undefined);
  const [privacyReq, setPrivacyReq] = useState<PrivacyRequirements | undefined>(undefined);
  const [storedPrivacy, setStoredPrivacy] = useState(false);
  // Text capture of this profile's routing/judge calls (ROUT-439). Sent only when changed: it needs trace:capture.
  const [traceContent, setTraceContent] = useState(false);
  const [storedTraceContent, setStoredTraceContent] = useState(false);
  const canCapture = can('trace:capture');

  // Optimizer
  const [rows, setRows] = useState<OptimizerRow[]>([]);

  // Security
  const [rules, setRules] = useState<RuleWithId[]>([]);
  // What the page does not edit (detectInjection, injectionScope...) goes back as it was read.
  const [guardrailSettings, setGuardrailSettings] = useState<Omit<GuardrailConfig, 'rules'>>({});
  const [piiPolicies, setPiiPolicies] = useState<PiiPolicy[]>([]);

  /** Loads a profile's config into the form. Used both for edit and for clone. */
  function fill(p: Profile, installedOptimizers: InstalledOptimizer[]) {
    setKind(p.kind);
    if (p.kind === 'routing') {
      setPolicies(p.policies.map(pol => ({ ...pol, internalId: mkPolicyId() })));
      setRankingAlgorithm(p.rankingAlgorithm ?? DEFAULT_RANKING_ALGORITHM);
      setRankingDecision(p.rankingDecision);
      if (!isCreate) setStoredDecision(p.rankingDecision);
      if (!isCreate) setStoredRanking(p.rankingAlgorithm ?? DEFAULT_RANKING_ALGORITHM);
      setSelector(p.selector);
      setFallbackStrategy(p.fallbackStrategy);
      setCallConfig(p.callConfig);
      setPrivacyReq(p.privacyRequirements);
      setStoredPrivacy(p.privacyRequirements !== undefined);
      setTraceContent(p.traceContent === true);
      if (!isCreate) setStoredTraceContent(p.traceContent === true);
    } else if (p.kind === 'optimizer') {
      setRows(mergeOptimizerRows(p.optimizers.steps, installedOptimizers));
    } else {
      const { rules: stored, ...settings } = p.guardrails;
      setGuardrailSettings(settings);
      setRules((stored ?? []).map(r => normalizeGuardActions({ ...r, _id: uuid() })));
      setPiiPolicies(p.pii.policies ?? []);
    }
  }

  useEffect(() => {
    if (!canRead) { setLoading(false); return; }
    setLoading(true);
    Promise.all([getProfiles(), getInstalledOptimizers().catch(() => [])])
      .then(([list, opts]) => {
        const source = list.find(p => p.id === (isCreate ? baseId : id));
        if (!isCreate && !source) {
          setError(t('profiles.form.errors.notFound'));
          return;
        }
        if (source) {
          fill(source, opts);
          const name = profileLabel(t, source);
          setLabel(isCreate ? t('profiles.form.copySuffix', { label: name }) : name);
          setBuiltin(!isCreate && source.builtin);
        } else {
          setRows(mergeOptimizerRows([], opts));
        }
      })
      .catch(e => setError(e instanceof Error ? e.message : t('profiles.form.errors.loadFailed')))
      .finally(() => setLoading(false));
  }, [canRead, id, baseId, isCreate]);

  const { regexErrorsByRule, moderationErrorIds } = validateSecurityRules(rules);
  const securityInvalid = Object.keys(regexErrorsByRule).length > 0 || moderationErrorIds.size > 0;
  const readOnly = builtin || !canManage;
  const saveDisabled = saving || !label.trim() || (kind === 'security' && securityInvalid) || (kind === 'routing' && (!!callConfigError(callConfig) || !!policiesConfigError(policies)));

  function configBody() {
    if (kind === 'routing') {
      return { policies: policies.map(({ internalId: _drop, ...rest }) => rest), selector, fallbackStrategy, ...(rankingAlgorithm !== storedRanking && { rankingAlgorithm }), ...(rankingAlgorithm === 'decision-model' && rankingDecision && rankingDecisionDiffers(rankingDecision, storedDecision) && { rankingDecision }), ...(callConfig !== undefined && { callConfig }), ...(!isCreate && traceContent !== storedTraceContent && { traceContent }), ...(privacyRequirementsForSave(privacyReq) ? { privacyRequirements: privacyRequirementsForSave(privacyReq)! } : storedPrivacy ? { privacyRequirements: null } : {}) };
    }
    if (kind === 'optimizer') {
      return { optimizers: { steps: buildOptimizerSteps(rows) } };
    }
    return {
      guardrails: { ...guardrailSettings, rules: rules.map(({ _id: _drop, ...rest }) => rest) },
      pii: { policies: piiPolicies },
    };
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (saveDisabled) return;
    setSaving(true);
    setError('');
    try {
      if (isCreate) {
        await createProfile({ kind, label: label.trim(), ...configBody(), ...(baseId ? { baseId } : {}) } as CreateProfileBody);
      } else {
        await updateProfile(id, { label: label.trim(), ...configBody() });
      }
      navigate(`${PROFILES_URL}?kind=${kind}`);
    } catch (err) {
      setError(policyErrorText(t, err, policies) ?? (err instanceof Error ? err.message : t('profiles.form.errors.saveFailed')));
    } finally {
      setSaving(false);
    }
  }

  if (!canRead) {
    return <div className="empty-state"><ShieldOff size={40} /><p>{t('profiles.form.noPermission')}</p></div>;
  }

  if (loading) return <div className="loading-center"><div className="spinner" /></div>;

  return (
    <>
      <div className="page-header">
        <button
          type="button"
          className="btn-icon"
          style={{ marginBottom: 16, display: 'inline-flex', alignItems: 'center', gap: 6, padding: 4, width: 'fit-content' }}
          onClick={() => navigate(`${PROFILES_URL}?kind=${kind}`)}
        >
          <ArrowLeft size={16} />
          <span style={{ fontSize: '0.8rem', fontWeight: 500 }}>{t('profiles.form.backToProfiles')}</span>
        </button>
        <h1>{isCreate ? t(`profiles.form.newProfileTitle.${kind}`) : readOnly ? label : t('profiles.form.editProfileTitle', { label })}</h1>
        <p>
          {readOnly
            ? t('profiles.form.builtinHint')
            : t('profiles.form.assignHint')}
        </p>
      </div>

      <div className="page-body">
        <form onSubmit={handleSubmit} style={{ maxWidth: 800 }}>
          {error && <div className="form-error" role="alert" style={{ marginBottom: 16 }} ref={errorRef}>{error}</div>}

          <div className="form-group" style={{ maxWidth: 400, marginBottom: 24 }}>
            <label className="form-label" htmlFor="profile-label">{t('profiles.form.label')}</label>
            <input
              id="profile-label"
              className="form-input"
              placeholder={LABEL_PLACEHOLDERS[kind]}
              value={label}
              disabled={readOnly}
              onChange={e => setLabel(e.target.value)}
            />
          </div>

          {/* Controls are locked, the explanations around them are not faded (RLY-641). */}
          <fieldset className="form-lock" disabled={readOnly} style={readOnly ? { pointerEvents: 'none' } : undefined}>
          <ReadOnlyContext.Provider value={readOnly}>
            {/* Each editor prints its own heading, so the form does not repeat it. */}
            {kind === 'routing' && (
              <>
                <RankingAlgorithmField value={rankingAlgorithm} onChange={setRankingAlgorithm} decision={rankingDecision} onDecisionChange={setRankingDecision} models={models} modelsState={modelsState} />
                <RoutingPoliciesEditor policies={policies} setPolicies={setPolicies} models={models} modelsState={modelsState} pickIntentModels />
              </>
            )}

            {kind === 'routing' && (
              <div className="form-group" style={{ marginTop: 24 }}>
                <label className="form-label">{t('profiles.form.selector.label')}</label>
                <SearchableSelect
                  style={{ maxWidth: 420 }}
                  ariaLabel={t('profiles.form.selector.label')}
                  value={selector}
                  disabled={readOnly}
                  onChange={v => setSelector(v as SelectorType)}
                  options={SELECTOR_TYPES.map(s => ({ value: s, label: t(`profiles.form.selector.${s === 'argmax' ? 'argmax' : 'weightedRandom'}`) }))}
                />
                <p className="form-hint">
                  {t(`profiles.form.selector.${selector === 'argmax' ? 'argmaxHint' : 'weightedRandomHint'}`)}
                </p>
              </div>
            )}

            {kind === 'routing' && !isCreate && (
              <div className="form-group" style={{ marginTop: 24 }}>
                <label className="form-label">{t('profiles.form.traceContent.label')}</label>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>{t('profiles.form.traceContent.hint')}</p>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.85rem' }}>
                  <input
                    type="checkbox"
                    checked={traceContent}
                    disabled={readOnly || !canCapture}
                    onChange={e => setTraceContent(e.target.checked)}
                    style={{ width: 14, height: 14, accentColor: 'var(--primary)' }}
                  />
                  {t('profiles.form.traceContent.toggle')}
                </label>
                {!canCapture && <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('traceContent.noPermission')}</p>}
              </div>
            )}

            {kind === 'routing' && (
              <div className="form-group" style={{ marginTop: 24 }}>
                <label className="form-label">{t('profiles.form.fallbackStrategy.title')}</label>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 12 }}>
                  {t('profiles.form.fallbackStrategy.hint')}
                </p>
                <SearchableSelect
                  style={{ maxWidth: 420 }}
                  ariaLabel={t('profiles.form.fallbackStrategy.title')}
                  placeholder={t('profiles.form.fallbackStrategy.title')}
                  value={fallbackStrategy}
                  disabled={readOnly}
                  onChange={v => setFallbackStrategy(v as FallbackStrategyType)}
                  options={FALLBACK_STRATEGIES.map(id => ({ value: id, label: t(`profiles.form.fallbackStrategy.options.${id}.label`) }))}
                />
                <p className="form-hint">
                  {t(`profiles.form.fallbackStrategy.options.${fallbackStrategy}.description`)}
                </p>
                {fallbackStrategy === 'abort' && (
                  <p role="alert" style={{ fontSize: '0.8rem', color: 'var(--warning, #d97706)', marginTop: 8 }}>
                    {t('profiles.form.fallbackStrategy.abortWarning')}
                  </p>
                )}
              </div>
            )}

            {kind === 'routing' && (
              <div style={{ marginTop: 24 }}>
                <CallConfigEditor value={callConfig} onChange={setCallConfig} readOnly={readOnly} />
              </div>
            )}

            {kind === 'routing' && (
              <div style={{ marginTop: 24 }}>
                <PrivacyRequirementsEditor value={privacyReq} onChange={setPrivacyReq} readOnly={readOnly} />
              </div>
            )}

            {kind === 'optimizer' && (
              <>
                <label className="form-label" style={{ display: 'block', marginBottom: 8 }}>{t('profiles.form.optimizers')}</label>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 12 }}>
                  {t('profiles.form.optimizersHint')}
                </p>
                <OptimizerStepsEditor rows={rows} setRows={setRows} disabled={readOnly} />
              </>
            )}

            {kind === 'security' && (
              <SecurityRulesEditor
                rules={rules}
                setRules={setRules}
                piiPolicies={piiPolicies}
                setPiiPolicies={setPiiPolicies}
              />
            )}
          </ReadOnlyContext.Provider>
          </fieldset>

          {!readOnly && (
            <div style={{ display: 'flex', gap: 8, marginTop: 24 }}>
              <button type="submit" className="btn btn-primary" disabled={saveDisabled}>
                {saving ? <span className="spinner" /> : <><Save size={14} /> {isCreate ? t('profiles.form.createProfile') : t('profiles.form.saveProfile')}</>}
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => navigate(`${PROFILES_URL}?kind=${kind}`)}>
                {t('profiles.form.cancel')}
              </button>
            </div>
          )}
        </form>
      </div>
    </>
  );
}
