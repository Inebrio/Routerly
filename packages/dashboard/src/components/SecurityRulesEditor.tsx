import React from 'react';
import { useTranslation } from 'react-i18next';
import { Trash2, AlertTriangle } from 'lucide-react';
import {
  type GuardrailRule,
  type GuardrailRuleType,
  type GuardrailTarget,
  type ModerationGuardConfig,
  type PiiEntity,
  type PiiPolicy,
  type RegexGuardConfig,
  type SemanticGuardConfig,
  type TopicGuardConfig,
} from '../api';
import { modelOptions, type ModelKind } from '../utils/models';
import { useModelList, type ModelList } from '../hooks/useModelList';
import { ModelListNotice } from './BlockedModelNotice';
import { blocksResponseStreaming, type GuardrailScope } from '@routerly/shared';
import { SearchableSelect } from './SearchableSelect';
import { MultiSelect } from './MultiSelect';
import { uuid } from '../utils/uuid';
import { Toggle } from './Toggle';
import { FormField } from './FormField';
import { AdvancedSettings } from './AdvancedSettings';
import { Checkbox } from './Checkbox';
import { EmptyState } from './EmptyState';

const ALL_PII_ENTITIES: PiiEntity[] = ['EMAIL', 'PHONE', 'CREDIT_CARD', 'SSN', 'IBAN'];

// ── Guardrail rule helpers ────────────────────────────────────────────────────

export type RuleWithId = GuardrailRule & { _id: string };

const RULE_TYPE_DESCRIPTIONS: Record<GuardrailRuleType, string> = {
  regex:      'Block requests/responses matching regex patterns.',
  semantic:   'Block content semantically similar to provided examples.',
  topic:      'Restrict conversation to allowed topics using an LLM judge.',
  moderation: 'Block harmful content using an LLM moderation judge.',
};

function makeDefaultRule(type: GuardrailRuleType): RuleWithId {
  const _id = uuid();
  switch (type) {
    case 'regex':
      return { _id, type, target: 'request', block: true, log: true, config: { patterns: [] } };
    case 'semantic':
      return { _id, type, target: 'request', block: true, log: true, config: { embeddingModelId: '', examples: [], threshold: 0.82 } };
    case 'topic':
      return { _id, type, target: 'both', block: true, log: true, useJudgeResponse: true, config: { modelId: '', allowedTopics: '', threshold: 0.5 } };
    case 'moderation':
      return { _id, type, target: 'both', block: true, log: true, useJudgeResponse: true, config: { modelId: '', threshold: 0.5 } };
  }
}

// A judged/scanned rule always blocks + logs, and topic/moderation always use the
// judge's own explanation as the block message. inject-only rules just steer. No
// static block message is configurable. Normalizes loaded rules to that invariant.
export function normalizeGuardActions<T extends GuardrailRule>(r: T): T {
  const judged = r.type === 'regex' || r.type === 'semantic' || !!r.target;
  const { blockMessage: _bm, useJudgeResponse: _uj, ...rest } = r;
  const next = { ...rest, block: judged, log: judged } as T;
  if ((r.type === 'topic' || r.type === 'moderation') && r.target) next.useJudgeResponse = true;
  return next;
}

function validateRegexLines(val: string): number[] {
  return val
    .split('\n')
    .map((line, i) => ({ line: line.trim(), i }))
    .filter(({ line }) => line.length > 0)
    .filter(({ line }) => { try { new RegExp(line); return false; } catch { return true; } })
    .map(({ i }) => i);
}

// ── PII Policy Card ──────────────────────────────────────────────────────────

function PiiPolicyCard({
  policy,
  index,
  onChange,
  onRemove,
}: {
  policy: PiiPolicy;
  index: number;
  onChange: (p: PiiPolicy) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const entities: Set<PiiEntity> = new Set(policy.entities ?? ALL_PII_ENTITIES);
  const reversible = policy.mode === 'reversible';
  // A reversible policy has no response-side redaction: the restore on the answer is automatic.
  const showsResponse = !reversible && (policy.target === 'response' || policy.target === 'both');

  // TargetSelector inline (same logic as the guardrail one below)
  function handleTargetToggle(side: 'request' | 'response') {
    const reqChecked = policy.target === 'request' || policy.target === 'both';
    const resChecked = policy.target === 'response' || policy.target === 'both';
    const newReq = side === 'request' ? !reqChecked : reqChecked;
    const newRes = side === 'response' ? !resChecked : resChecked;
    if (!newReq && !newRes) return;
    let next: GuardrailTarget;
    if (newReq && newRes) next = 'both';
    else if (newReq) next = 'request';
    else next = 'response';
    onChange({ ...policy, target: next });
  }

  return (
    <div style={{
      border: '1px solid var(--border)', borderRadius: 8, padding: 16, marginBottom: 12,
      background: 'var(--bg-surface)',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <span style={{ flex: 1, fontSize: '0.88rem', fontWeight: 600, color: 'var(--text-primary)' }}>
          {t('common.securityRules.policyN', { n: index + 1, defaultValue: 'Policy {{n}}' })}
        </span>
        <Toggle checked={policy.enabled !== false} onChange={v => onChange({ ...policy, enabled: v })} label={t('common.securityRules.enabledLabel')} />
        <button
          type="button"
          className="btn-icon danger"
          onClick={onRemove}
          title={t('common.securityRules.removePolicyTooltip')}
          aria-label={t('common.securityRules.removePolicyTooltip')}
        >
          <Trash2 size={15} />
        </button>
      </div>

      {/* Mode: redact (default) or reversible (ROUT-565) */}
      <div className="form-group" style={{ marginBottom: 10 }}>
        <span className="form-label">{t('common.securityRules.piiMode')}</span>
        <SearchableSelect
          ariaLabel={t('common.securityRules.piiMode')}
          value={reversible ? 'reversible' : 'redact'}
          onChange={v => {
            const mode = v as 'redact' | 'reversible';
            const target = mode === 'reversible' && policy.target === 'response' ? 'request' : policy.target;
            onChange({ ...policy, mode, target });
          }}
          options={[
            { value: 'redact', label: t('common.securityRules.piiModeRedact') },
            { value: 'reversible', label: t('common.securityRules.piiModeReversible') },
          ]}
        />
        <div className="form-hint" style={{ marginTop: 4 }}>
          {t(reversible ? 'common.securityRules.piiModeReversibleHint' : 'common.securityRules.piiModeRedactHint')}
        </div>
      </div>

      {/* Target selector (reuses the same checkbox pattern as TargetSelector). Hidden in reversible
          mode: the request is always masked and the answer always restored, so there is no choice. */}
      {!reversible && <div className="form-group" style={{ marginBottom: 10 }}>
        <fieldset className="checkbox-group">
          <legend>{t('common.securityRules.applyTo')}</legend>
          {(['request', 'response'] as const).map(side => (
            <Checkbox key={side} label={sideLabel(t, side)}
              checked={side === 'request' ? (policy.target === 'request' || policy.target === 'both') : (policy.target === 'response' || policy.target === 'both')}
              onChange={() => handleTargetToggle(side)} />
          ))}
        </fieldset>
      </div>}

      {/* Streaming buffer — only when response is targeted */}
      <FormField label={t('common.securityRules.entityTypes')}>
        <MultiSelect
          options={ALL_PII_ENTITIES.map(e => ({ value: e, label: t(`common.securityRules.piiEntity.${e}`) }))}
          value={[...entities]}
          onChange={v => onChange({ ...policy, entities: v as PiiEntity[] })}
          placeholder={t('common.securityRules.entityTypes')}
        />
      </FormField>

      <FormField label={t('common.securityRules.customPatterns', 'Custom patterns (regex, one per line)')}>
        <textarea
          className="form-input"
          rows={2}
          value={(policy.customPatterns ?? []).join('\n')}
          onChange={e => onChange({ ...policy, customPatterns: e.target.value.split('\n').map(s => s.trim()).filter(Boolean) })}
          placeholder={'\\b\\d{8}\\b'}
          style={{ resize: 'vertical', fontFamily: 'monospace', fontSize: '0.82rem' }}
        />
      </FormField>

      {showsResponse && (
        <AdvancedSettings testId={`pii-advanced-${index}`} forceOpen={(policy.outputBufferSize ?? 30) !== 30}>
          <div className="field-max">
            <FormField label={t('common.securityRules.streamingBufferSize')}>
              <input
                className="form-input"
                type="number"
                min={10}
                max={500}
                value={policy.outputBufferSize ?? 30}
                onChange={e => onChange({ ...policy, outputBufferSize: Math.max(10, Math.min(500, Number(e.target.value))) })}
              />
            </FormField>
          </div>
        </AdvancedSettings>
      )}
    </div>
  );
}

const SIDE_DEFAULTS = { request: 'Request', response: 'Response', inject: 'Inject' } as const;
const sideLabel = (t: (k: string, d: string) => string, side: keyof typeof SIDE_DEFAULTS) => t(`common.securityRules.side.${side}`, SIDE_DEFAULTS[side]);

/** The sides a rule acts on, as the editor's checkboxes read them: request, response, inject. */
export function ruleSideText(t: (k: string, d: string) => string, rule: GuardrailRule): string {
  const sides: string[] = [];
  if (rule.target === 'request' || rule.target === 'both') sides.push(sideLabel(t, 'request'));
  if (rule.target === 'response' || rule.target === 'both') sides.push(sideLabel(t, 'response'));
  if (rule.inject) sides.push(sideLabel(t, 'inject'));
  return sides.join(', ');
}

const GUARDRAIL_SCOPES: GuardrailScope[] = ['user', 'new', 'conversation'];
const SCOPE_KEYS: Record<GuardrailScope, string> = {
  user: 'common.securityRules.requestScopeUser',
  new: 'common.securityRules.requestScopeNew',
  conversation: 'common.securityRules.requestScopeConversation',
};

/** The words of a scope, the same in the rule's select and in the call trace. A value with no words is shown as it is. */
export function guardrailScopeLabel(t: (k: string) => string, scope: string): string {
  const key = (SCOPE_KEYS as Record<string, string>)[scope];
  return key ? t(key) : scope;
}

/**
 * The parameters of a rule, in its one Advanced settings (L13): the 0-1 threshold (judged by similarity or score)
 * and, for rules that judge requests, which text of the request is checked (RLY-643) and how often the judge
 * runs in a tool-call loop (ROUT-1416). Opens on a custom value. Renders nothing when the rule has none.
 */
function RuleAdvanced({ rule, onChange, threshold }: {
  rule: RuleWithId;
  onChange: (r: RuleWithId) => void;
  threshold?: { label: string; value: number | undefined; fallback: number; onChange: (v: number) => void };
}) {
  const { t } = useTranslation();
  const judgesRequests = rule.target === 'request' || rule.target === 'both';
  if (!threshold && !judgesRequests) return null;
  const shown = threshold ? (threshold.value ?? threshold.fallback) : 0;
  const rounds = rule.requestRounds ?? 'every';
  const scope = rule.requestScope ?? 'new';
  return (
    <AdvancedSettings forceOpen={(threshold !== undefined && threshold.value !== undefined && threshold.value !== threshold.fallback)
      || (judgesRequests && (rounds === 'first' || scope !== 'new'))} testId="rule-advanced">
      {/* The gap between parameters is the one of the rule's fields. */}
      <div className="rule-fields" style={{ paddingTop: 0 }}>
        {threshold && (
          <FormField label={<>{threshold.label} <strong>{shown.toFixed(2)}</strong></>}>
            <input
              type="range" min="0" max="1" step="0.01"
              value={shown}
              onChange={e => threshold.onChange(parseFloat(e.target.value))}
              style={{ width: '100%', accentColor: 'var(--primary)' }}
            />
          </FormField>
        )}
        {judgesRequests && (
          <FormField label={t('common.securityRules.requestScopeLabel')} hint={t('common.securityRules.requestScopeHint')}>
            <SearchableSelect
              options={GUARDRAIL_SCOPES.map(value => ({ value, label: guardrailScopeLabel(t, value) }))}
              value={scope}
              onChange={v => {
                const { requestScope: _drop, ...rest } = rule;
                onChange(v === 'new' ? rest : { ...rest, requestScope: v as GuardrailScope });
              }}
            />
          </FormField>
        )}
        {judgesRequests && (
          <FormField label={t('common.securityRules.requestRoundsLabel')} hint={t('common.securityRules.requestRoundsHint')}>
            <SearchableSelect
              options={[
                { value: 'every', label: t('common.securityRules.requestRoundsEvery') },
                { value: 'first', label: t('common.securityRules.requestRoundsFirst') },
              ]}
              value={rounds}
              onChange={v => {
                const { requestRounds: _drop, ...rest } = rule;
                onChange(v === 'first' ? { ...rest, requestRounds: 'first' } : rest);
              }}
            />
          </FormField>
        )}
      </div>
    </AdvancedSettings>
  );
}

// ── Target selector ───────────────────────────────────────────────────────────

function TargetSelector({ value, onChange }: { value: GuardrailTarget | undefined; onChange: (v: GuardrailTarget) => void }) {
  const { t } = useTranslation();
  const reqChecked = value === 'request' || value === 'both';
  const resChecked = value === 'response' || value === 'both';

  function toggle(side: 'request' | 'response') {
    const newReq = side === 'request' ? !reqChecked : reqChecked;
    const newRes = side === 'response' ? !resChecked : resChecked;
    if (!newReq && !newRes) return;
    if (newReq && newRes) onChange('both');
    else if (newReq) onChange('request');
    else onChange('response');
  }

  return (
    <fieldset className="checkbox-group">
      <legend>{t('common.securityRules.target')}</legend>
      {(['request', 'response'] as const).map(side => (
        <Checkbox key={side} label={sideLabel(t, side)} checked={side === 'request' ? reqChecked : resChecked} onChange={() => toggle(side)} />
      ))}
    </fieldset>
  );
}

// topic/moderation scope: three independent flags — request/response judge that
// side (target), inject steers the request system prompt (rule.inject). At least
// one must stay on. Dropping to inject-only (no judge) clears the judge actions.
function ScopeSelector({ rule, onChange }: { rule: RuleWithId; onChange: (r: RuleWithId) => void }) {
  const { t } = useTranslation();
  const reqChecked = rule.target === 'request' || rule.target === 'both';
  const resChecked = rule.target === 'response' || rule.target === 'both';
  const injChecked = rule.inject === true;

  function apply(req: boolean, inj: boolean, res: boolean) {
    if (!req && !inj && !res) return; // a rule must do at least one thing
    const next: RuleWithId = { ...rule };
    if (req && res) next.target = 'both';
    else if (req) next.target = 'request';
    else if (res) next.target = 'response';
    else delete next.target; // inject-only: no judge
    if (inj) next.inject = true; else delete next.inject;
    // A judged side always blocks + logs and uses the judge's explanation; an
    // inject-only rule (no target) only steers.
    if (next.target) {
      next.block = true;
      next.log = true;
      next.useJudgeResponse = true;
    } else {
      next.block = false;
      next.log = false;
      delete next.useJudgeResponse;
    }
    delete next.blockMessage;
    onChange(next);
  }

  const flags: { key: 'request' | 'inject' | 'response'; checked: boolean }[] = [
    { key: 'request', checked: reqChecked },
    { key: 'inject', checked: injChecked },
    { key: 'response', checked: resChecked },
  ];
  return (
    <fieldset className="checkbox-group">
      <legend>{t('common.securityRules.applyTo')}</legend>
      {flags.map(({ key, checked }) => (
        <Checkbox
          key={key}
          label={sideLabel(t, key)}
          testId={`rule-scope-${key}`}
          checked={checked}
          onChange={() => apply(
            key === 'request' ? !reqChecked : reqChecked,
            key === 'inject' ? !injChecked : injChecked,
            key === 'response' ? !resChecked : resChecked,
          )}
        />
      ))}
    </fieldset>
  );
}

// ── Per-rule config fields ────────────────────────────────────────────────────

function RegexFields({ rule, onChange, regexErrors }: {
  rule: RuleWithId;
  onChange: (r: RuleWithId) => void;
  regexErrors: number[];
}) {
  const { t } = useTranslation();
  const cfg = rule.config as RegexGuardConfig;
  const text = cfg.patterns.join('\n');
  return (
    <div className="rule-fields">
      <div>
        <TargetSelector value={rule.target} onChange={t => onChange({ ...rule, target: t })} />
      </div>
      <FormField label={t('common.securityRules.patternsLabel', 'Patterns (one per line)')}
        error={regexErrors.length > 0 ? t('common.securityRules.invalidRegexLines', { lines: regexErrors.map(i => i + 1).join(', ') }) : undefined}>
        <textarea
          className="form-input"
          rows={3}
          value={text}
          onChange={e => {
            const patterns = e.target.value.split('\n').map(s => s.trimEnd());
            onChange({ ...rule, config: { patterns } });
          }}
          placeholder={'offensive\nbad.*word'}
          style={{
            resize: 'vertical', fontFamily: 'monospace', fontSize: '0.85rem',
            ...(regexErrors.length > 0 ? { borderColor: 'var(--danger)' } : {}),
          }}
        />
      </FormField>
      <RuleAdvanced rule={rule} onChange={onChange} />
    </div>
  );
}

/** The model of a rule and its reserves: routable models of the kind; the saved ones stay, flagged. */
function RuleModels({ list, kind, label, placeholder, primary, fallbacks, onPrimary, onFallbacks }: {
  list: ModelList;
  kind: ModelKind;
  label: string;
  placeholder: string;
  primary: string;
  fallbacks: string[];
  onPrimary: (id: string) => void;
  onFallbacks: (ids: string[]) => void;
}) {
  const { t } = useTranslation();
  const options = modelOptions(list.models, kind, [primary, ...fallbacks]);
  return (
    <>
      <div>
        <FormField label={label}>
          <SearchableSelect options={options} value={primary} onChange={onPrimary} placeholder={placeholder} />
        </FormField>
        <ModelListNotice state={list.state} empty={modelOptions(list.models, kind).every(o => o.blocked)} />
      </div>
      <FormField label={t('common.securityRules.fallbackModelsLabel')}>
        <MultiSelect
          options={options.filter(o => o.value !== primary)}
          value={fallbacks}
          onChange={onFallbacks}
          placeholder={t('common.securityRules.fallbackModelsPlaceholder')}
        />
      </FormField>
    </>
  );
}

function SemanticFields({ rule, onChange, list }: {
  rule: RuleWithId;
  onChange: (r: RuleWithId) => void;
  list: ModelList;
}) {
  const { t } = useTranslation();
  const cfg = rule.config as SemanticGuardConfig;
  return (
    <div className="rule-fields">
      <div>
        <TargetSelector value={rule.target} onChange={t => onChange({ ...rule, target: t })} />
      </div>
      <RuleModels
        list={list}
        kind="embedding"
        label={t('common.securityRules.embeddingModel')}
        placeholder={t('common.securityRules.embeddingModelPlaceholder')}
        primary={cfg.embeddingModelId}
        fallbacks={cfg.fallbackModelIds ?? []}
        onPrimary={v => onChange({ ...rule, config: { ...cfg, embeddingModelId: v } })}
        onFallbacks={v => onChange({ ...rule, config: { ...cfg, fallbackModelIds: v } })}
      />
      <FormField label={t('common.securityRules.exampleTextsLabel')}>
        <textarea
          className="form-input"
          rows={3}
          value={cfg.examples.join('\n')}
          onChange={e => {
            const examples = e.target.value.split('\n').map(s => s.trimEnd());
            onChange({ ...rule, config: { ...cfg, examples } });
          }}
          placeholder={t('common.securityRules.exampleTextsPlaceholder')}
          style={{ resize: 'vertical', fontSize: '0.85rem' }}
        />
      </FormField>
      <RuleAdvanced rule={rule} onChange={onChange}
        threshold={{ label: t('common.securityRules.similarityThresholdLabel'), value: cfg.threshold, fallback: 0.82, onChange: v => onChange({ ...rule, config: { ...cfg, threshold: v } }) }} />
    </div>
  );
}

function TopicFields({ rule, onChange, list }: {
  rule: RuleWithId;
  onChange: (r: RuleWithId) => void;
  list: ModelList;
}) {
  const { t } = useTranslation();
  const cfg = rule.config as TopicGuardConfig;
  return (
    <div className="rule-fields">
      <div>
        <ScopeSelector rule={rule} onChange={onChange} />
      </div>
      {rule.target && (<>
      <RuleModels
        list={list}
        kind="chat"
        label={t('common.securityRules.judgeModel')}
        placeholder={t('common.securityRules.judgeModelPlaceholder')}
        primary={cfg.modelId ?? ''}
        fallbacks={cfg.fallbackModelIds ?? []}
        onPrimary={v => onChange({ ...rule, config: { ...cfg, modelId: v } })}
        onFallbacks={v => onChange({ ...rule, config: { ...cfg, fallbackModelIds: v } })}
      />
      </>)}
      <FormField label={t('common.securityRules.allowedTopicsLabel')}>
        <textarea
          className="form-input"
          rows={3}
          value={cfg.allowedTopics}
          onChange={e => onChange({ ...rule, config: { ...cfg, allowedTopics: e.target.value } })}
          placeholder={t('common.securityRules.allowedTopicsPlaceholder')}
          style={{ resize: 'vertical', fontSize: '0.85rem' }}
        />
      </FormField>
      {rule.target && (
        <RuleAdvanced rule={rule} onChange={onChange}
          threshold={{ label: t('common.securityRules.onTopicThresholdLabel'), value: cfg.threshold, fallback: 0.5, onChange: v => onChange({ ...rule, config: { ...cfg, threshold: v } }) }} />
      )}
    </div>
  );
}

function ModerationFields({ rule, onChange, list, instructionsError }: {
  rule: RuleWithId;
  onChange: (r: RuleWithId) => void;
  list: ModelList;
  instructionsError: boolean;
}) {
  const { t } = useTranslation();
  const cfg = rule.config as ModerationGuardConfig;
  return (
    <div className="rule-fields">
      <div>
        <ScopeSelector rule={rule} onChange={onChange} />
      </div>
      {rule.target && (<>
      <RuleModels
        list={list}
        kind="chat"
        label={t('common.securityRules.judgeModel')}
        placeholder={t('common.securityRules.judgeModelPlaceholder')}
        primary={cfg.modelId ?? ''}
        fallbacks={cfg.fallbackModelIds ?? []}
        onPrimary={v => onChange({ ...rule, config: { ...cfg, modelId: v } })}
        onFallbacks={v => onChange({ ...rule, config: { ...cfg, fallbackModelIds: v } })}
      />
      <RuleAdvanced rule={rule} onChange={onChange}
        threshold={{ label: t('common.securityRules.harmThresholdLabel'), value: cfg.threshold, fallback: 0.5, onChange: v => onChange({ ...rule, config: { ...cfg, threshold: v } }) }} />
      </>)}
      <FormField label={t('common.securityRules.customInstructionsLabel')}
        error={instructionsError ? t('common.securityRules.customInstructionsRequired') : undefined}>
        <textarea
          className="form-input"
          rows={4}
          value={cfg.systemPrompt ?? ''}
          onChange={e => {
            const val = e.target.value;
            const next: ModerationGuardConfig = { ...cfg };
            if (val) next.systemPrompt = val; else delete next.systemPrompt;
            onChange({ ...rule, config: next });
          }}
          placeholder={t('common.securityRules.customInstructionsPlaceholder')}
          style={{
            resize: 'vertical', fontFamily: 'monospace', fontSize: '0.82rem',
            ...(instructionsError ? { borderColor: 'var(--danger)' } : {}),
          }}
        />
      </FormField>
    </div>
  );
}

// ── Single rule card ──────────────────────────────────────────────────────────

function RuleCard({ rule, onChange, onDelete, regexErrors, list, instructionsError }: {
  rule: RuleWithId;
  onChange: (r: RuleWithId) => void;
  onDelete: () => void;
  regexErrors: number[];
  list: ModelList;
  instructionsError: boolean;
}) {
  const { t } = useTranslation();
  const supportsJudge = rule.type === 'topic' || rule.type === 'moderation';
  const scopeParts = supportsJudge
    ? [
        (rule.target === 'request' || rule.target === 'both') ? 'request' : null,
        rule.inject ? 'inject' : null,
        (rule.target === 'response' || rule.target === 'both') ? 'response' : null,
      ].filter(Boolean)
    : [rule.target];
  const scopeLabel = scopeParts.map(p => sideLabel(t, p as keyof typeof SIDE_DEFAULTS)).join(' + ');

  return (
    <div style={{
      background: 'var(--surface-active)',
      border: '1px solid var(--border)',
      borderRadius: 8,
      padding: 12,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <span style={{
          fontSize: '0.72rem', fontWeight: 700, letterSpacing: '0.05em',
          padding: '1px 7px', borderRadius: 4,
          border: '1px solid var(--border)',
          color: 'var(--text-secondary)',
        }}>
          {t(`common.securityRules.ruleType.${rule.type}`)}
        </span>
        <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)', flex: 1 }}>{scopeLabel}</span>

        {/* Enable/disable this policy (mirrors PII policies) */}
        <Toggle testId="rule-enabled" checked={rule.enabled !== false} onChange={v => onChange({ ...rule, enabled: v })} label={t('common.securityRules.enabledLabel')} />

        <button
          type="button"
          className="btn-icon danger"
          onClick={onDelete}
          title={t('common.securityRules.deleteRuleAriaLabel')}
          aria-label={t('common.securityRules.deleteRuleAriaLabel')}
        >
          <Trash2 size={14} />
        </button>
      </div>

      {rule.type === 'regex'      && <RegexFields      rule={rule} onChange={onChange} regexErrors={regexErrors} />}
      {rule.type === 'semantic'   && <SemanticFields   rule={rule} onChange={onChange} list={list} />}
      {rule.type === 'topic'      && <TopicFields      rule={rule} onChange={onChange} list={list} />}
      {rule.type === 'moderation' && <ModerationFields rule={rule} onChange={onChange} list={list} instructionsError={instructionsError} />}
    </div>
  );
}

// ── Add-rule picker ───────────────────────────────────────────────────────────

const ALL_RULE_TYPES: GuardrailRuleType[] = ['regex', 'semantic', 'topic', 'moderation'];

// ── Injection warning ─────────────────────────────────────────────────────────
// Shown when a rule injects: the request payload is mutated (instruction appended
// to the system prompt), but unlike a judge no extra model call runs. Same banner
// treatment/placement as StreamingDisabledWarning (top of the guardrails section).
function InjectionWarning() {
  const { t } = useTranslation();
  return (
    <div data-testid="injection-warning" className="notice-warning" style={{ marginBottom: 16 }}>
      <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
      <div>
        <strong>{t('common.securityRules.injectionWarningTitle')}</strong>
        <div style={{ marginTop: 4, lineHeight: 1.5 }}>{t('common.securityRules.injectionWarningBody')}</div>
      </div>
    </div>
  );
}

// ── Streaming-disabled warning ────────────────────────────────────────────────

function StreamingDisabledWarning() {
  const { t } = useTranslation();
  return (
    <div data-testid="streaming-disabled-warning" className="notice-warning" style={{ marginBottom: 16 }}>
      <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
      <div>
        <strong>{t('common.securityRules.streamingDisabledWarningTitle')}</strong>
        <div style={{ marginTop: 4, lineHeight: 1.5 }}>{t('common.securityRules.streamingDisabledWarningBody')}</div>
      </div>
    </div>
  );
}

// ── Editor ────────────────────────────────────────────────────────────────────

/** Blocking validation for a rule set: regex syntax and required moderation instructions. */
export function validateSecurityRules(rules: RuleWithId[]): {
  regexErrorsByRule: Record<string, number[]>;
  moderationErrorIds: Set<string>;
} {
  const regexErrorsByRule: Record<string, number[]> = {};
  for (const r of rules) {
    if (r.type === 'regex') {
      const cfg = r.config as RegexGuardConfig;
      const errs = validateRegexLines(cfg.patterns.join('\n'));
      if (errs.length > 0) regexErrorsByRule[r._id] = errs;
    }
  }
  // Moderation instructions/policy are required (both inject-only and judged) — empty blocks save.
  const moderationErrorIds = new Set(
    rules
      .filter(r => r.type === 'moderation' && !((r.config as ModerationGuardConfig).systemPrompt ?? '').trim())
      .map(r => r._id),
  );
  return { regexErrorsByRule, moderationErrorIds };
}

interface SecurityRulesEditorProps {
  rules: RuleWithId[];
  setRules: React.Dispatch<React.SetStateAction<RuleWithId[]>>;
  piiPolicies: PiiPolicy[];
  setPiiPolicies: React.Dispatch<React.SetStateAction<PiiPolicy[]>>;
}

/**
 * Guardrail rules plus PII policies. Shared by the router security tab and the
 * security profile form, so both edit the exact same rule set.
 */
export function SecurityRulesEditor({ rules, setRules, piiPolicies, setPiiPolicies }: SecurityRulesEditorProps) {
  const { t } = useTranslation();
  const tr = t;
  const list = useModelList();

  const { regexErrorsByRule, moderationErrorIds } = validateSecurityRules(rules);

  // Section-level guardrail warnings (both banners live at the top of the section)
  const hasResponseBlockingRule = blocksResponseStreaming(rules);
  const hasInjectingRule = rules.some(r => r.inject === true && r.enabled !== false && !r.target);

  return (
    <>
      {/* ── Content Guardrails ─────────────────────────────────────────────── */}
      <div style={{ marginBottom: 36 }}>
        <div className="form-label">{t('common.securityRules.contentGuardrails')}</div>
        <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 16 }}>
          {t('common.securityRules.contentGuardrailsHint')}
        </p>

        {/* Guardrail warnings — grouped at the top of the section */}
        {hasInjectingRule && <InjectionWarning />}
        {hasResponseBlockingRule && <StreamingDisabledWarning />}

        {/* Rules */}
        <div>
          <p style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>
            {t('common.securityRules.securityPoliciesHeading')}
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {rules.length === 0 && (
              <EmptyState compact title={t('common.securityRules.noSecurityPolicies')} />
            )}
            {rules.map(r => (
              <RuleCard
                key={r._id}
                rule={r}
                onChange={updated => setRules(prev => prev.map(x => x._id === r._id ? updated : x))}
                onDelete={() => setRules(prev => prev.filter(x => x._id !== r._id))}
                regexErrors={regexErrorsByRule[r._id] ?? []}
                list={list}
                instructionsError={moderationErrorIds.has(r._id)}
              />
            ))}
            <div style={{ marginTop: 4, border: '1.5px dashed var(--border)', borderRadius: 8, padding: '6px 10px' }}>
              <SearchableSelect
                options={ALL_RULE_TYPES.map(t => ({
                  value: t,
                  label: tr(`common.securityRules.ruleType.${t}`),
                  description: tr(`common.securityRules.ruleTypeDesc.${t}`, RULE_TYPE_DESCRIPTIONS[t]),
                }))}
                value=""
                onChange={(type) => setRules(prev => [...prev, makeDefaultRule(type as GuardrailRuleType)])}
                placeholder={t('common.securityRules.addSecurityPolicyPlaceholder')}
                ariaLabel={t('common.securityRules.addSecurityPolicyPlaceholder')}
              />
            </div>
          </div>
        </div>
      </div>

      {/* ── PII Policies ───────────────────────────────────────────────────── */}
      <div style={{ marginBottom: 32 }}>
        <div className="form-label">{t('common.securityRules.piiPolicies')}</div>
        <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 16 }}>
          {t('common.securityRules.piiPoliciesHint')}
        </p>

        {piiPolicies.map((policy, i) => (
          <PiiPolicyCard
            key={i}
            policy={policy}
            index={i}
            onChange={updated => setPiiPolicies(prev => prev.map((p, j) => j === i ? updated : p))}
            onRemove={() => setPiiPolicies(prev => prev.filter((_, j) => j !== i))}
          />
        ))}
        {piiPolicies.length === 0 && (
          <div style={{ marginBottom: 12 }}><EmptyState compact title={t('common.securityRules.noPiiPolicies')} /></div>
        )}
        <button
          type="button"
          className="btn btn-secondary"
          style={{ fontSize: '0.85rem' }}
          onClick={() => setPiiPolicies(prev => [...prev, { enabled: true, target: 'request', entities: [] }])}
        >
          {t('common.securityRules.addPolicyButton')}
        </button>
      </div>
    </>
  );
}
