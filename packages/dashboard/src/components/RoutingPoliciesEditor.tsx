import React, { useState } from 'react';
import { Plus, Trash2, GripVertical, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { CONTEXT_POLICY_DEFAULTS, WINDOW_PACING_DEFAULTS, WINDOW_PACING_KINDS, WINDOW_PACING_RANGES, QUOTA_RESERVE_DEFAULT_PERCENT, type ContextPolicyConfig } from '@routerly/shared';
import type { Model, RoutingPolicy } from '../api';
import { SearchableSelect } from './SearchableSelect';
import { ModelFallbackList } from './ModelFallbackList';
import { AdvancedSettings } from './AdvancedSettings';
import { isModelRoutable } from '@routerly/shared';
import type { ModelsState } from '../hooks/useModelList';
import { modelOptions } from '../utils/models';
import { contextPolicyError, windowPacingProblems } from './routingPolicyValidation';
import { MultiSelect } from './MultiSelect';
import { Toggle } from './Toggle';
import { FormField } from './FormField';
import { EmptyState } from './EmptyState';

export type PolicyItem = RoutingPolicy & {
  internalId: string;
};

export const ALL_POLICY_TYPES = ['health', 'context', 'capability', 'budget-remaining', 'window-pacing', 'rate-limit', 'semantic-intent', 'llm', 'performance', 'fairness', 'cheapest', 'model-preference', 'quota-first', 'quota-reserve'] as const;

export function policyLabel(t: TFunction, type: string): string {
  return t(`common.routingPolicies.labels.${type}`, { defaultValue: `${type} Policy` });
}

export function policyDescription(t: TFunction, type: string): string {
  return t(`common.routingPolicies.descriptions.${type}`, { defaultValue: '' });
}

export function mkPolicyId(): string {
  return Math.random().toString(36).substring(7);
}

interface RoutingPoliciesEditorProps {
  policies: PolicyItem[];
  setPolicies: React.Dispatch<React.SetStateAction<PolicyItem[]>>;
  /** The whole model list (`useModelList`): the policy configs pick their routing and embedding models from it. */
  models: Model[] | undefined;
  modelsState: ModelsState;
  /** Seeds a freshly added AI Routing policy. Routers pass their own routing model. */
  llmDefaults?: { routingModelId?: string; fallbackModelIds?: string[] };
  /** Restricts which types can be added. Defaults to every type (plain routers/profiles). */
  allowedTypes?: readonly string[];
  /** Where the editor is used; orchestrators do not expose the context compaction settings. */
  kind?: 'router' | 'orchestrator';
}

/**
 * Ordered list of routing policies with their per-type config forms. Shared by
 * the router routing tab (inline router policies) and the profile form page
 * (profile policies), so both edit routing the exact same way.
 */
export function RoutingPoliciesEditor({ policies, setPolicies, models, modelsState, llmDefaults, allowedTypes = ALL_POLICY_TYPES, kind = 'router' }: RoutingPoliciesEditorProps) {
  const { t } = useTranslation();
  // Add-intent inline input state per policy index
  const [addIntentInputs, setAddIntentInputs] = useState<Record<number, string>>({});

  // Show-all-examples toggle: keyed by `${policyIdx}::${intentName}`
  const [showAllExamples, setShowAllExamples] = useState<Set<string>>(new Set());

  // Add-example inline input state: keyed by `${policyIdx}::${intentName}`
  const [addExampleInputs, setAddExampleInputs] = useState<Record<string, string>>({});

  // Drag state
  const [draggedPolicyIdx, setDraggedPolicyIdx] = useState<number | null>(null);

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

  // Context policy: only set fields are persisted, so server defaults stay in force.
  function setContextConfig(idx: number, updates: { [K in keyof ContextPolicyConfig]?: ContextPolicyConfig[K] | undefined }) {
    setPolicies(prev => prev.map((p, i) => {
      if (i !== idx) return p;
      const next: Record<string, unknown> = { ...(p.config || {}), ...updates };
      for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
      const { config: _drop, ...rest } = p;
      return Object.keys(next).length ? { ...rest, config: next } : rest;
    }));
  }

  // --- Semantic Intent Embedding Model Helpers ---
  function getSemModelIds(policy: PolicyItem): string[] {
    const primary = policy.config?.embedding_model;
    const fallbacks: string[] = policy.config?.embedding_fallback_models ?? [];
    const ids = primary ? [primary, ...fallbacks] : fallbacks;
    return ids.length === 0 ? [''] : ids;
  }

  function setSemModelIds(policyIdx: number, newIds: string[]) {
    updatePolicyConfig(policyIdx, {
      /* v8 ignore next */
      embedding_model: newIds[0] ?? '',
      embedding_fallback_models: newIds.slice(1),
    });
  }

  // --- LLM Routing Model Helpers ---
  function getLlmModelIds(policy: PolicyItem): string[] {
    const primary = policy.config?.routingModelId;
    /* v8 ignore next */
    const fallbacks: string[] = policy.config?.fallbackModelIds ?? [];
    const ids = primary ? [primary, ...fallbacks] : fallbacks;
    return ids.length === 0 ? [''] : ids;
  }

  function setLlmModelIds(policyIdx: number, newIds: string[]) {
    updatePolicyConfig(policyIdx, {
      /* v8 ignore next */
      routingModelId: newIds[0] ?? '',
      fallbackModelIds: newIds.slice(1),
    });
  }

  // Policy Drag Drop
  function onDragStartPolicy(e: React.DragEvent, idx: number) {
    setDraggedPolicyIdx(idx);
    e.dataTransfer.effectAllowed = 'move';
    /* v8 ignore next 3 */
    setTimeout(() => {
      const el = document.getElementById(`policy-row-${idx}`);
      if (el) el.style.opacity = '0.4';
    }, 0);
  }
  function onDragEnterPolicy(e: React.DragEvent, targetIdx: number) {
    e.preventDefault();
    if (draggedPolicyIdx === null || draggedPolicyIdx === targetIdx) return;
    setPolicies(prev => {
      const copy = [...prev];
      const draggedItem = copy[draggedPolicyIdx]!;
      copy.splice(draggedPolicyIdx, 1);
      copy.splice(targetIdx, 0, draggedItem);
      return copy;
    });
    setDraggedPolicyIdx(targetIdx);
  }
  function onDragEndPolicy(e: React.DragEvent, idx: number) {
    setDraggedPolicyIdx(null);
    const el = document.getElementById(`policy-row-${idx}`);
    /* v8 ignore next */
    if (el) el.style.opacity = '1';
  }

  // --- Policy Add/Remove ---
  function addPolicy(type: string) {
    let config: Record<string, unknown> | undefined;
    if (type === 'semantic-intent') config = { embedding_provider: 'openai', embedding_model: '', intents: {} };
    else if (type === 'llm') {
      // A new policy is a new choice: defaults that receive no traffic are left out.
      const selectable = new Set((models ?? []).filter(isModelRoutable).map(m => m.id));
      const [first, ...rest] = [llmDefaults?.routingModelId, ...(llmDefaults?.fallbackModelIds ?? [])].filter((id): id is string => !!id && selectable.has(id));
      config = { routingModelId: first ?? '', fallbackModelIds: rest, autoRouting: true };
    }
    setPolicies(prev => [...prev, { internalId: mkPolicyId(), type: type as PolicyItem['type'], enabled: true, ...(config ? { config } : {}) }]);
  }

  function removePolicy(idx: number) {
    setPolicies(prev => prev.filter((_, i) => i !== idx));
  }

  // Adds the typed intent (Enter or blur); names are normalized to snake_case.
  function commitIntent(idx: number, policy: PolicyItem) {
    const raw = addIntentInputs[idx];
    if (raw?.trim()) {
      const key = raw.trim().toLowerCase().replace(/\s+/g, '_');
      /* v8 ignore next */
      const intents = { ...((policy.config?.intents ?? {}) as Record<string, unknown>) };
      /* v8 ignore next */
      if (!intents[key]) {
        intents[key] = { examples: [], candidate_models: [] };
        updatePolicyConfig(idx, { intents });
      }
    }
    setAddIntentInputs(prev => ({ ...prev, [idx]: '' }));
  }

  type IntentDef = { examples: string[]; candidate_models: string[] };
  const intentsOf = (policy: PolicyItem) => ({ ...((policy.config?.intents ?? {}) as Record<string, IntentDef>) });

  // A small label + number input; the label is wired to the input (and its hint) by FormField.
  const numberField = (label: string, input: React.ReactElement, hint?: string) => (
    <div className="field-max"><FormField label={label} hint={hint}>{input}</FormField></div>
  );

  return (
    <>
          <div className="form-group">
            <label className="form-label">{t('common.routingPolicies.title')}</label>
            <p className="form-hint">{t('common.routingPolicies.subtitle')}</p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {policies.map((policy, idx) => (
                <div
                  key={policy.internalId}
                  id={`policy-row-${idx}`}
                  draggable
                  onDragStart={(e) => onDragStartPolicy(e, idx)}
                  onDragEnter={(e) => onDragEnterPolicy(e, idx)}
                  onDragEnd={(e) => onDragEndPolicy(e, idx)}
                  /* v8 ignore next */
                  onDragOver={(e) => e.preventDefault()}
                  style={{
                    display: 'flex', flexDirection: 'column', gap: 10,
                    background: 'var(--surface-active)', padding: '12px',
                    borderRadius: 8, border: '1px solid var(--border)',
                    cursor: 'grab', transition: 'opacity 0.2s'
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <div style={{ color: 'var(--text-muted)' }}><GripVertical size={16} /></div>
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: '0.9rem', fontWeight: 600 }}>
                        {policyLabel(t, policy.type)}
                        {!policy.enabled && (
                          <span className="badge badge-neutral" style={{ marginLeft: 8 }}>
                            {t('common.routingPolicies.disabledBadge')}
                          </span>
                        )}
                      </div>
                      {policyDescription(t, policy.type) && (
                        <div className="form-hint" style={{ margin: '2px 0 0' }}>
                          {policyDescription(t, policy.type)}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="btn-icon"
                      onClick={() => removePolicy(idx)}
                      title={t('common.routingPolicies.removePolicy')}
                      aria-label={t('common.routingPolicies.removePolicy')}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>

                  {/* Policy Specific Configs */}
                  {policy.type === 'llm' && policy.enabled && (
                    <div className="stack" style={{ paddingLeft: 30, gap: 16 }}>
                      <div>
                        <label className="form-label">{t('common.routingPolicies.routingModels')}</label>
                        <ModelFallbackList ids={getLlmModelIds(policy)} onChange={ids => setLlmModelIds(idx, ids)} options={modelOptions(models, 'chat', getLlmModelIds(policy))} modelsState={modelsState} ariaLabel={t('common.routingPolicies.routingModels')} keepOne testId="llm-fallback" rowIdPrefix="llm-model-row" />
                      </div>

                      <div>
                        <Toggle
                          checked={policy.config?.autoRouting /* v8 ignore next */ ?? true}
                          onChange={checked => updatePolicyConfig(idx, { autoRouting: checked, ...(checked ? { additionalPromptInfo: undefined } : {}) })}
                          label={t('common.routingPolicies.autoRoutingLabel')}
                          hint={t('common.routingPolicies.autoRoutingHint')}
                        />
                        {!(policy.config?.autoRouting /* v8 ignore next */ ?? true) && (
                          <div style={{ marginTop: 12 }}>
                            <FormField label={<>{t('common.routingPolicies.additionalPromptInfoLabel')} <span className="text-muted">{t('common.connectionFields.optional')}</span></>}>
                              <textarea
                                className="form-input"
                                rows={3}
                                placeholder={t('common.routingPolicies.additionalPromptInfoPlaceholder')}
                                value={policy.config?.additionalPromptInfo ?? ''}
                                onChange={e => updatePolicyConfig(idx, { additionalPromptInfo: e.target.value })}
                                /* v8 ignore next 2 */
                                onMouseDown={e => e.stopPropagation()}
                                onDragStart={e => e.preventDefault()}
                                style={{ resize: 'vertical', cursor: 'text' }}
                              />
                            </FormField>
                          </div>
                        )}
                      </div>

                      <AdvancedSettings testId={`policy-advanced-${idx}`}>
                        <div className="stack" style={{ gap: 16 }}>
                          <div>
                            <Toggle
                              checked={policy.config?.memory ?? false}
                              onChange={checked => updatePolicyConfig(idx, { memory: checked })}
                              label={t('common.routingPolicies.settings.memory')}
                              hint={t('common.routingPolicies.memoryHint')}
                            />
                            {(policy.config?.memory ?? false) && (
                              <div style={{ marginTop: 12 }}>
                                {numberField(t('common.routingPolicies.previousMessages'),
                                  <input
                                    type="number"
                                    min={1}
                                    max={50}
                                    className="form-input"
                                    value={policy.config?.memoryCount ?? 5}
                                    onChange={e => updatePolicyConfig(idx, { memoryCount: Math.max(1, Number(e.target.value)) })}
                                    /* v8 ignore next */
                                    onMouseDown={e => e.stopPropagation()}
                                  />)}
                              </div>
                            )}
                          </div>

                          <Toggle
                            checked={policy.config?.thinking ?? false}
                            onChange={checked => updatePolicyConfig(idx, { thinking: checked })}
                            label={t('common.routingPolicies.settings.thinking')}
                            hint={t('common.routingPolicies.thinkingHint')}
                          />

                          <Toggle
                            checked={policy.config?.includeReason ?? false}
                            onChange={checked => updatePolicyConfig(idx, { includeReason: checked })}
                            label={t('common.routingPolicies.settings.includeReason')}
                            hint={t('common.routingPolicies.includeReasonHint')}
                          />

                          {numberField(t('common.routingPolicies.maxCompletionTokens'),
                            <input
                              type="text"
                              inputMode="numeric"
                              pattern="[0-9]*"
                              className="form-input"
                              placeholder={t('common.routingPolicies.autoPlaceholder')}
                              value={policy.config?.maxCompletionTokens ?? ''}
                              onChange={e => {
                                const v = e.target.value.replace(/[^0-9]/g, '');
                                updatePolicyConfig(idx, { maxCompletionTokens: v === '' ? undefined : Number(v) });
                              }}
                              onBlur={e => {
                                const v = e.target.value.replace(/[^0-9]/g, '');
                                if (v !== '' && Number(v) < 50) updatePolicyConfig(idx, { maxCompletionTokens: 50 });
                              }}
                              onMouseDown={e => e.stopPropagation()}
                            />,
                            t('common.routingPolicies.maxCompletionTokensHint'))}

                          {numberField(t('common.routingPolicies.maxPromptChars'),
                            <input
                              type="text"
                              inputMode="numeric"
                              pattern="[0-9]*"
                              className="form-input"
                              placeholder={t('common.routingPolicies.autoPlaceholder')}
                              value={policy.config?.maxUserMessageChars ?? ''}
                              onChange={e => {
                                const v = e.target.value.replace(/[^0-9]/g, '');
                                updatePolicyConfig(idx, { maxUserMessageChars: v === '' ? undefined : Number(v) });
                              }}
                              onMouseDown={e => e.stopPropagation()}
                            />,
                            t('common.routingPolicies.maxPromptCharsHint'))}
                        </div>
                      </AdvancedSettings>
                    </div>
                  )}

                  {policy.type === 'semantic-intent' && policy.enabled && (
                    <div className="stack" style={{ paddingLeft: 30, gap: 16 }}>

                      {/* --- Embedding Model --- */}
                      <div>
                        <label className="form-label">{t('common.routingPolicies.embeddingModels')}</label>
                        <ModelFallbackList ids={getSemModelIds(policy)} onChange={ids => setSemModelIds(idx, ids)} options={modelOptions(models, 'embedding', getSemModelIds(policy))} modelsState={modelsState} ariaLabel={t('common.routingPolicies.embeddingModels')} keepOne testId="sem-fallback" rowIdPrefix="sem-model-row" />
                      </div>

                      {/* --- Intents: one open card each --- */}
                      <div>
                        <label className="form-label">{t('common.routingPolicies.intents')}</label>
                        <p className="form-hint">{t('common.routingPolicies.intentsHint')}</p>
                        <div className="stack" style={{ gap: 8 }}>
                          {Object.entries(intentsOf(policy)).map(([intentName, intentDef]) => {
                            const exampleKey = `${idx}::${intentName}`;
                            /* v8 ignore next */
                            const examples = intentDef.examples ?? [];
                            const exampleCount = examples.length;
                            /* v8 ignore next */
                            const addExampleVal = addExampleInputs[exampleKey] ?? '';
                            const PAGE = 5;
                            const showAll = showAllExamples.has(exampleKey);
                            const visible = showAll ? examples : examples.slice(0, PAGE);
                            const hidden = examples.length - PAGE;
                            const setExamples = (next: string[]) => {
                              const intents = intentsOf(policy);
                              const def = intents[intentName];
                              /* v8 ignore next */
                              if (!def) return;
                              intents[intentName] = { ...def, examples: next };
                              updatePolicyConfig(idx, { intents });
                            };
                            return (
                              <div
                                key={intentName}
                                data-testid={`intent-card-${intentName}`}
                                style={{ border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg-surface)', padding: '8px 12px' }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                  <div style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--accent)', flexShrink: 0 }} />
                                  <span style={{ flex: 1, fontSize: '0.85rem', fontWeight: 500, color: 'var(--text-primary)' }}>
                                    {intentName.replace(/_/g, ' ')}
                                  </span>
                                  <span className="mono text-muted" style={{ fontSize: '0.7rem' }}>
                                    {t('common.routingPolicies.examplesCount', { n: exampleCount })}
                                  </span>
                                  <button
                                    type="button"
                                    className="btn-icon"
                                    onClick={() => {
                                      const intents = intentsOf(policy) as Record<string, unknown>;
                                      delete intents[intentName];
                                      updatePolicyConfig(idx, { intents });
                                    }}
                                    title={t('common.routingPolicies.removeIntent')}
                                    aria-label={t('common.routingPolicies.removeIntent')}
                                  >
                                    <X size={14} />
                                  </button>
                                </div>

                                <div style={{ paddingLeft: 16, marginTop: 6 }}>
                                  {exampleCount === 0 && (
                                    <EmptyState compact title={t('common.routingPolicies.noExamples')} />
                                  )}
                                  {visible.map((ex, exIdx) => (
                                    <div key={exIdx} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 0' }}>
                                      <span className="mono text-muted" style={{ fontSize: '0.72rem', width: 22, textAlign: 'right', flexShrink: 0 }}>{exIdx + 1}.</span>
                                      <input
                                        type="text"
                                        className="form-input"
                                        value={ex}
                                        aria-label={`${intentName} ${exIdx + 1}`}
                                        onChange={e => {
                                          const next = [...examples];
                                          next[exIdx] = e.target.value;
                                          setExamples(next);
                                        }}
                                        onMouseDown={e => e.stopPropagation()}
                                        /* v8 ignore next */
                                        onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }}
                                      />
                                      <button
                                        type="button"
                                        className="btn-icon"
                                        onClick={() => setExamples(examples.filter((_, i) => i !== exIdx))}
                                        title={t('common.routingPolicies.removeExample')}
                                        aria-label={t('common.routingPolicies.removeExample')}
                                      >
                                        <X size={12} />
                                      </button>
                                    </div>
                                  ))}
                                  {!showAll && hidden > 0 && (
                                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAllExamples(prev => new Set(prev).add(exampleKey))}>
                                      {t('common.routingPolicies.moreExamples', { n: hidden })}
                                    </button>
                                  )}
                                  {showAll && examples.length > PAGE && (
                                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAllExamples(prev => { const n = new Set(prev); n.delete(exampleKey); return n; })}>
                                      {t('common.showLess')}
                                    </button>
                                  )}
                                  {/* Add example input */}
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
                                    <Plus size={12} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                                    <input
                                      type="text"
                                      className="form-input"
                                      placeholder={t('common.routingPolicies.addExamplePlaceholder')}
                                      aria-label={t('common.routingPolicies.addExamplePlaceholder')}
                                      value={addExampleVal}
                                      onChange={e => setAddExampleInputs(prev => ({ ...prev, [exampleKey]: e.target.value }))}
                                      onMouseDown={e => e.stopPropagation()}
                                      onKeyDown={e => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault();
                                          const text = addExampleInputs[exampleKey]?.trim();
                                          if (!text) return;
                                          setExamples([...examples, text]);
                                          setAddExampleInputs(prev => ({ ...prev, [exampleKey]: '' }));
                                        } else if (e.key === 'Escape') {
                                          setAddExampleInputs(prev => ({ ...prev, [exampleKey]: '' }));
                                        }
                                      }}
                                    />
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <Plus size={13} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                            <input
                              type="text"
                              className="form-input"
                              placeholder={t('common.routingPolicies.addIntentPlaceholder')}
                              aria-label={t('common.routingPolicies.addIntentPlaceholder')}
                              value={addIntentInputs[idx] ?? ''}
                              onChange={e => setAddIntentInputs(prev => ({ ...prev, [idx]: e.target.value }))}
                              onMouseDown={e => e.stopPropagation()}
                              onKeyDown={e => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  commitIntent(idx, policy);
                                } else if (e.key === 'Escape') {
                                  setAddIntentInputs(prev => ({ ...prev, [idx]: '' }));
                                }
                              }}
                              onBlur={() => commitIntent(idx, policy)}
                            />
                          </div>
                        </div>
                        <p className="form-hint">{t('common.routingPolicies.intentNamesHint')}</p>
                      </div>

                      {/* --- Advanced (thresholds) --- */}
                      <AdvancedSettings testId={`policy-advanced-${idx}`}>
                        <div className="stack" style={{ gap: 16 }}>
                          {numberField(t('common.routingPolicies.confidenceThreshold'),
                            <input
                              type="number"
                              min={0} max={1} step={0.05}
                              className="form-input"
                              value={policy.config?.absolute_threshold ?? 0.60}
                              onChange={e => updatePolicyConfig(idx, { absolute_threshold: Number(e.target.value) })}
                              onMouseDown={e => e.stopPropagation()}
                            />,
                            t('common.routingPolicies.confidenceThresholdHint'))}
                          {numberField(t('common.routingPolicies.ambiguityMargin'),
                            <input
                              type="number"
                              min={0} max={0.5} step={0.01}
                              className="form-input"
                              value={policy.config?.ambiguity_threshold ?? 0.08}
                              onChange={e => updatePolicyConfig(idx, { ambiguity_threshold: Number(e.target.value) })}
                              onMouseDown={e => e.stopPropagation()}
                            />,
                            t('common.routingPolicies.ambiguityMarginHint'))}
                        </div>
                      </AdvancedSettings>

                    </div>
                  )}

                  {policy.type === 'context' && policy.enabled && kind !== 'orchestrator' && (() => {
                    const cfg = (policy.config ?? {}) as ContextPolicyConfig;
                    const on = cfg.allowCompaction === true;
                    const err = contextPolicyError(cfg);
                    const numField = (key: 'feasibilityRatio' | 'compactScore', label: string, placeholder: number, extra: { min: number; max?: number; step: number }) => numberField(label,
                      <input
                        type="number"
                        {...extra}
                        className="form-input"
                        aria-label={label}
                        placeholder={String(placeholder)}
                        value={cfg[key] ?? ''}
                        onChange={e => setContextConfig(idx, { [key]: e.target.value === '' ? undefined : Number(e.target.value) })}
                        onMouseDown={e => e.stopPropagation()}
                      />);
                    return (
                      <div className="stack" style={{ paddingLeft: 30, gap: 12 }}>
                        <Toggle
                          checked={on}
                          onChange={checked => setContextConfig(idx, checked
                            ? { allowCompaction: true }
                            : { allowCompaction: undefined, feasibilityRatio: undefined, compactScore: undefined })}
                          label={t('common.routingPolicies.context.allowCompaction')}
                          hint={t('common.routingPolicies.context.allowCompactionHint')}
                        />
                        {on && (
                          <AdvancedSettings testId={`policy-advanced-${idx}`} forceOpen={!!err || cfg.feasibilityRatio !== undefined || cfg.compactScore !== undefined}>
                          <div className="stack" style={{ gap: 12 }}>
                            {numField('feasibilityRatio', t('common.routingPolicies.context.feasibilityRatio'), CONTEXT_POLICY_DEFAULTS.feasibilityRatio, { min: 1, step: 0.1 })}
                            {numField('compactScore', t('common.routingPolicies.context.compactScore'), CONTEXT_POLICY_DEFAULTS.compactScore, { min: 0, max: 1, step: 0.05 })}
                            {err && <div className="form-error" role="alert" style={{ margin: 0 }}>{t(err)}</div>}
                          </div>
                          </AdvancedSettings>
                        )}
                      </div>
                    );
                  })()}
                  {policy.type === 'fairness' && policy.enabled && (
                    <div style={{ paddingLeft: 30 }}>
                      <AdvancedSettings testId={`policy-advanced-${idx}`} forceOpen={policy.config?.windowMinutes !== undefined && policy.config.windowMinutes !== 60}>
                        <div className="stack" style={{ gap: 12 }}>
                          {numberField(t('common.routingPolicies.settings.windowMinutes'),
                            <input
                              type="number" min={1} max={1440}
                              className="form-input"
                              value={policy.config?.windowMinutes ?? 60}
                              onChange={e => updatePolicyConfig(idx, { windowMinutes: Number(e.target.value) })}
                            />)}
                        </div>
                      </AdvancedSettings>
                    </div>
                  )}
                  {policy.type === 'model-preference' && policy.enabled && (
                    <div style={{ paddingLeft: 30 }}>
                      <div className="field-max">
                        <FormField label={t('common.routingPolicies.modelPreference.whenClientPicks')} hint={t(`common.routingPolicies.modelPreference.${policy.config?.required === true ? 'onlyHint' : 'preferHint'}`)}>
                          <SearchableSelect
                            value={policy.config?.required === true ? 'only' : 'prefer'}
                            onChange={v => updatePolicyConfig(idx, { required: v === 'only' ? true : undefined })}
                            options={[
                              { value: 'prefer', label: t('common.routingPolicies.modelPreference.prefer') },
                              { value: 'only', label: t('common.routingPolicies.modelPreference.only') },
                            ]}
                          />
                        </FormField>
                      </div>
                      {policy.config?.required !== true && (
                        <AdvancedSettings testId={`advanced-settings-model-preference-${idx}`}>
                          {numberField(`${t('common.routingPolicies.settings.bonus')} (0–1)`,
                            <input
                              type="number" min={0} max={1} step={0.1}
                              className="form-input"
                              value={policy.config?.bonus ?? 1.0}
                              onChange={e => updatePolicyConfig(idx, { bonus: Number(e.target.value) })}
                              onMouseDown={e => e.stopPropagation()}
                            />)}
                        </AdvancedSettings>
                      )}
                    </div>
                  )}
                  {policy.type === 'budget-remaining' && policy.enabled && (
                    <div style={{ paddingLeft: 30 }}>
                      <AdvancedSettings testId={`policy-advanced-${idx}`} forceOpen={policy.config?.nearLimit !== undefined || policy.config?.penalty !== undefined}>
                        <div className="stack" style={{ gap: 12 }}>
                          {numberField(t('common.routingPolicies.budgetRemaining.nearLimit'),
                            <input
                              type="number" min={0} max={1} step={0.05}
                              className="form-input"
                              aria-label={t('common.routingPolicies.budgetRemaining.nearLimit')}
                              placeholder={t('common.routingPolicies.nonePlaceholder')}
                              value={policy.config?.nearLimit ?? ''}
                              onChange={e => updatePolicyConfig(idx, { nearLimit: e.target.value === '' ? undefined : Number(e.target.value) })}
                            />)}
                          {numberField(t('common.routingPolicies.budgetRemaining.penalty'),
                            <input
                              type="number" min={0} max={1} step={0.05}
                              className="form-input"
                              aria-label={t('common.routingPolicies.budgetRemaining.penalty')}
                              placeholder="0"
                              value={policy.config?.penalty ?? ''}
                              onChange={e => updatePolicyConfig(idx, { penalty: e.target.value === '' ? undefined : Number(e.target.value) })}
                            />)}
                        </div>
                      </AdvancedSettings>
                    </div>
                  )}
                  {policy.type === 'window-pacing' && policy.enabled && (() => {
                    // Parameters live in the closed "Advanced settings" (L13); they open by themselves with a custom value or an error.
                    const cfg = (policy.config ?? {}) as Record<string, unknown>;
                    const problems = windowPacingProblems(cfg);
                    const kindsValue = Array.isArray(cfg.kinds) ? (cfg.kinds as string[]) : [];
                    const fieldLabel = (f: string) => t(`common.routingPolicies.windowPacing.${f}`);
                    const errorOf = (f: string) => problems.filter(pr => pr.path === f).map(pr => t(pr.key, { ...pr.params, field: fieldLabel(f), defaultValue: '' })).join(' ') || undefined;
                    const numField = (key: 'gain' | 'nearReset' | 'nearResetBoost' | 'minElapsed', step: number) => {
                      const { min, max } = WINDOW_PACING_RANGES[key];
                      return (
                        <div className="field-max" key={key}>
                          <FormField label={fieldLabel(key)} error={errorOf(key)}>
                            <input
                              type="number" min={min} max={max} step={step}
                              className="form-input"
                              placeholder={String(WINDOW_PACING_DEFAULTS[key])}
                              value={cfg[key] === undefined ? '' : String(cfg[key])}
                              onChange={e => updatePolicyConfig(idx, { [key]: e.target.value === '' ? undefined : Number(e.target.value) })}
                              onMouseDown={e => e.stopPropagation()}
                            />
                          </FormField>
                        </div>
                      );
                    };
                    return (
                      <div style={{ paddingLeft: 30 }}>
                        <AdvancedSettings
                          testId={`window-pacing-advanced-${idx}`}
                          forceOpen={problems.length > 0 || Object.values(cfg).some(v => v !== undefined)}
                        >
                          <div className="stack" style={{ gap: 12 }} data-testid={`window-pacing-params-${idx}`}>
                            <div className="field-max">
                              <FormField label={fieldLabel('kinds')} error={errorOf('kinds')}>
                                <MultiSelect
                                  options={WINDOW_PACING_KINDS.map(k => ({ value: k, label: t(`common.routingPolicies.windowPacing.kind.${k}`) }))}
                                  value={kindsValue}
                                  placeholder={t('common.routingPolicies.windowPacing.kindsPlaceholder')}
                                  onChange={v => updatePolicyConfig(idx, { kinds: v.length === 0 ? undefined : v })}
                                />
                              </FormField>
                            </div>
                            {numField('gain', 0.1)}
                            {numField('nearReset', 0.05)}
                            {numField('nearResetBoost', 0.1)}
                            {numField('minElapsed', 0.01)}
                            {problems.filter(pr => !['kinds', 'gain', 'nearReset', 'nearResetBoost', 'minElapsed'].includes(pr.path)).map((pr, k) => (
                              <p key={k} className="form-error" role="alert" style={{ margin: 0 }}>{t(pr.key, pr.params)}</p>
                            ))}
                          </div>
                        </AdvancedSettings>
                      </div>
                    );
                  })()}
                  {policy.type === 'quota-first' && policy.enabled && (
                    <div style={{ paddingLeft: 30 }}>
                      <div className="field-max">
                        <FormField label={t('common.routingPolicies.quotaFirst.onExhausted')} hint={t('common.routingPolicies.quotaFirst.onExhaustedHint')}>
                          <SearchableSelect
                            value={policy.config?.onExhausted ?? 'base'}
                            onChange={v => updatePolicyConfig(idx, { onExhausted: v })}
                            options={[
                              { value: 'base', label: t('common.routingPolicies.quotaFirst.base') },
                              { value: 'last-resort', label: t('common.routingPolicies.quotaFirst.exclude') },
                            ]}
                          />
                        </FormField>
                      </div>
                      <AdvancedSettings testId={`advanced-settings-quota-first-${idx}`}>
                        {numberField(t('common.routingPolicies.quotaFirst.baseScore'),
                          <input
                            type="number" min={0} max={1} step={0.05}
                            className="form-input"
                            placeholder="0.5"
                            value={policy.config?.baseScore ?? ''}
                            onChange={e => updatePolicyConfig(idx, { baseScore: e.target.value === '' ? undefined : Number(e.target.value) })}
                            onMouseDown={e => e.stopPropagation()}
                          />)}
                      </AdvancedSettings>
                    </div>
                  )}
                  {policy.type === 'quota-reserve' && policy.enabled && (
                    <div style={{ paddingLeft: 30 }}>
                      <AdvancedSettings testId={`advanced-settings-quota-reserve-${idx}`} forceOpen={policy.config?.reservePercent !== undefined}>
                        {numberField(t('common.routingPolicies.settings.reservePercent'),
                          <input
                            type="number" min={0} max={100} step={1}
                            className="form-input"
                            placeholder={String(QUOTA_RESERVE_DEFAULT_PERCENT)}
                            value={policy.config?.reservePercent ?? ''}
                            onChange={e => updatePolicyConfig(idx, { reservePercent: e.target.value === '' ? undefined : Math.min(100, Math.max(0, Math.round(Number(e.target.value)))) })}
                            onMouseDown={e => e.stopPropagation()}
                          />)}
                      </AdvancedSettings>
                    </div>
                  )}
                  {policy.type === 'rate-limit' && policy.enabled && (
                    <div style={{ paddingLeft: 30 }}>
                      <AdvancedSettings testId={`policy-advanced-${idx}`} forceOpen={policy.config?.maxCallsPerWindow !== undefined || (policy.config?.windowMinutes !== undefined && policy.config.windowMinutes !== 1)}>
                        <div className="stack" style={{ gap: 12 }}>
                          {numberField(t('common.routingPolicies.settings.windowMinutes'),
                            <input
                              type="number" min={1} max={60}
                              className="form-input"
                              value={policy.config?.windowMinutes ?? 1}
                              onChange={e => updatePolicyConfig(idx, { windowMinutes: Number(e.target.value) })}
                            />)}
                          {numberField(t('common.routingPolicies.maxCallsPerWindow'),
                            <input
                              type="number" min={1}
                              className="form-input"
                              placeholder={t('common.routingPolicies.nonePlaceholder')}
                              value={policy.config?.maxCallsPerWindow ?? ''}
                              onChange={e => {
                                const v = e.target.value;
                                updatePolicyConfig(idx, { maxCallsPerWindow: v === '' ? undefined : Number(v) });
                              }}
                            />)}
                        </div>
                      </AdvancedSettings>
                    </div>
                  )}


                </div>
              ))}

              {policies.length === 0 && (
                <EmptyState compact title={t('common.routingPolicies.noPolicies')} />
              )}
            </div>

            {/* Add Policy */}
            <div style={{ marginTop: 10, border: '1.5px dashed var(--border)', borderRadius: 8, padding: '6px 10px' }}>
              <SearchableSelect
                options={allowedTypes
                  .filter(pt => !policies.some(p => p.type === pt))
                  .map(pt => {
                    const label = policyLabel(t, pt);
                    const description = policyDescription(t, pt);
                    return {
                      value: pt,
                      label,
                      /* v8 ignore next */
                      ...(description ? { description } : {}),
                    };
                  })}
                value=""
                onChange={addPolicy}
                placeholder={t('common.routingPolicies.addPolicyPlaceholder')}
                ariaLabel={t('common.routingPolicies.addPolicyPlaceholder')}
                disabled={allowedTypes.every(pt => policies.some(p => p.type === pt))}
              />
            </div>
          </div>
    </>
  );
}
