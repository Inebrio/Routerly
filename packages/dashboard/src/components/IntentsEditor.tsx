import React, { useState } from 'react';
import { Plus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from './EmptyState';
import { MultiSelect } from './MultiSelect';
import type { Model } from '../api';
import { modelOptions } from '../utils/models';

/** One intent: example phrases and the router models that serve it (`candidate_models` is set on the router's routing tab). */
export type IntentDef = { examples: string[]; candidate_models: string[] };
export type IntentsMap = Record<string, IntentDef>;

interface IntentsEditorProps {
  /** The intents of the policy, in order. */
  intents: IntentsMap;
  onChange: (next: IntentsMap) => void;
  /** Unique per policy: prefixes the test ids of the rows. */
  testId?: string;
  /** Hint shown under the label (what the intents are for in this policy). */
  hint: React.ReactNode;
  /** Given on profiles only: each card picks its candidate models among these. On a router the chips of its Routing tab do it. */
  modelPool?: Model[] | undefined;
  /** What each intent still misses, by intent name. */
  errors?: Record<string, string>;
}

const PAGE = 5;

/**
 * The editor of intents shared by the `semantic-intent` and `decision` (mode intents) policies: one open card per intent
 * with its example phrases, an input to add an intent and one to add an example. Parent holds the config; this only edits it.
 */
export function IntentsEditor({ intents, onChange, testId = 'intents-editor', hint, modelPool, errors }: IntentsEditorProps) {
  const { t } = useTranslation();
  const [addIntentInput, setAddIntentInput] = useState('');
  const [addExampleInputs, setAddExampleInputs] = useState<Record<string, string>>({});
  const [showAllExamples, setShowAllExamples] = useState<Set<string>>(new Set());

  // Adds the typed intent (Enter or blur); names are normalized to snake_case.
  function commitIntent() {
    const key = addIntentInput.trim().toLowerCase().replace(/\s+/g, '_');
    if (key && !intents[key]) onChange({ ...intents, [key]: { examples: [], candidate_models: [] } });
    setAddIntentInput('');
  }

  const entries = Object.entries(intents);

  return (
    <div data-testid={testId}>
      <label className="form-label">{t('common.routingPolicies.intents')}</label>
      <p className="form-hint">{hint}</p>
      <div className="stack" style={{ gap: 8 }}>
        {entries.map(([intentName, intentDef]) => {
          const examples = intentDef.examples ?? [];
          const exampleCount = examples.length;
          const addExampleVal = addExampleInputs[intentName] ?? '';
          const showAll = showAllExamples.has(intentName);
          const visible = showAll ? examples : examples.slice(0, PAGE);
          const hidden = examples.length - PAGE;
          const setExamples = (next: string[]) => onChange({ ...intents, [intentName]: { ...intentDef, examples: next } });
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
                    const next = { ...intents };
                    delete next[intentName];
                    onChange(next);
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
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAllExamples(prev => new Set(prev).add(intentName))}>
                    {t('common.routingPolicies.moreExamples', { n: hidden })}
                  </button>
                )}
                {showAll && examples.length > PAGE && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAllExamples(prev => { const n = new Set(prev); n.delete(intentName); return n; })}>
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
                    onChange={e => setAddExampleInputs(prev => ({ ...prev, [intentName]: e.target.value }))}
                    onMouseDown={e => e.stopPropagation()}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const text = addExampleVal.trim();
                        if (!text) return;
                        setExamples([...examples, text]);
                        setAddExampleInputs(prev => ({ ...prev, [intentName]: '' }));
                      } else if (e.key === 'Escape') {
                        setAddExampleInputs(prev => ({ ...prev, [intentName]: '' }));
                      }
                    }}
                  />
                </div>
                {modelPool && (
                  <div style={{ marginTop: 8 }}>
                    <label className="form-label">{t('common.routingPolicies.decision.intentModels')}</label>
                    <MultiSelect
                      ariaLabel={`${t('common.routingPolicies.decision.intentModels')}: ${intentName}`}
                      options={modelOptions(modelPool, 'chat', intentDef.candidate_models ?? [])}
                      value={intentDef.candidate_models ?? []}
                      onChange={ids => onChange({ ...intents, [intentName]: { ...intentDef, candidate_models: ids } })}
                    />
                  </div>
                )}
                {errors?.[intentName] && <div className="form-error" role="alert">{errors[intentName]}</div>}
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
            value={addIntentInput}
            onChange={e => setAddIntentInput(e.target.value)}
            onMouseDown={e => e.stopPropagation()}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitIntent();
              } else if (e.key === 'Escape') {
                setAddIntentInput('');
              }
            }}
            onBlur={() => commitIntent()}
          />
        </div>
      </div>
      <p className="form-hint">{t('common.routingPolicies.intentNamesHint')}</p>
    </div>
  );
}
