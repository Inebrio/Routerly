import React from 'react';
import { AlertTriangle } from 'lucide-react';
import { Facts } from './Facts';
import { forwardedUnreadReason } from './ForwardedUnread';
import { FORWARDED_ENTRIES, ForwardedTraceBody } from './ForwardedTraceBox';
import { ResponseObjectView } from './ResponseObjectView';
import type { ReceivedChunk } from '../utils/chatReply';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { CallSettingsText, CallSkippedText } from './CallConfigEditor';

import { privacyRequirementsText } from './PrivacyRequirementsEditor';
import { quotaWindowLabel } from './QuotaSourcesEditor';
import { policyLabel, routingPurposeLabel } from './RoutingPoliciesEditor';
import { guardrailScopeLabel, ruleSideText } from './SecurityRulesEditor';
import { CostValue } from './CostValue';
import { formatDuration } from '../utils/traceUtils';
import { formatBudgetUsd, optimizerLabel, PIN_RELEASE_REASONS, type GuardrailRule, type PromotionGuardTrace } from '@routerly/shared';
import { classWord, policyWord, traceWord } from '../utils/traceWords';

/** Guardrail rule types as the service names them in `rule` and `reason` (guardrails.ts). */
const GUARDRAIL_RULE_TYPES = new Set(['regex', 'semantic', 'topic', 'moderation']);

/** The name of a guardrail rule type: the same keys the Security tab uses (one source of the name). */
function ruleTypeName(t: TFunction, type: string): string {
  return t(`common.securityRules.ruleType.${type}`, { defaultValue: type });
}

/** `topic:gpt-x` reads «Topic · gpt-x»; `regex` reads «Regex». An unknown type stays as it is. */
function ruleHeading(t: TFunction, rule: string): string {
  const cut = rule.indexOf(':');
  const type = cut === -1 ? rule : rule.slice(0, cut);
  if (!GUARDRAIL_RULE_TYPES.has(type)) return rule;
  return cut === -1 ? ruleTypeName(t, type) : `${ruleTypeName(t, type)} · ${rule.slice(cut + 1)}`;
}

/**
 * Rule text such as «regex:a+; topic:score=0.90» (trace `reason`, usage `blockedBy` / `guardrailTriggered`):
 * only the type at the start of each part is named. Every screen that shows a rule goes through here.
 */
export function localizeRuleText(t: TFunction, text: string): string {
  return text.replace(/(^|; )(regex|semantic|topic|moderation|injection):/g, (_m, lead: string, type: string) =>
    `${lead}${type === 'injection' ? t('common.trace.promptInjection') : ruleTypeName(t, type)}: `);
}

/** Routerly's own error code of a usage row (e.g. `provider_limit_paused`) in words; an unknown code or a provider's text stays as it is. */
export function errorCodeLabel(t: TFunction, text: string): string {
  // A spent limit: `budget` in the block reason, `budget_exceeded` in the row of the refused call.
  if (text === 'budget' || text === 'budget_exceeded') return t('timeline.outcomes.budget_exceeded');
  return /^[a-z_]+$/.test(text) ? t(`usage.errorCodes.${text}`, { defaultValue: text }) : text;
}

/** The side a rule covers (Request, Response, both), with the Security tab's words. Empty for an unknown target. */
function ruleSide(t: TFunction, target: unknown): string {
  return ruleSideText((k, d) => t(k, { defaultValue: d }), { target } as GuardrailRule);
}

/** The name of a PII entity type; an entity from a custom pattern keeps its id. */
export function piiEntityName(t: TFunction, entity: string): string {
  return t(`common.securityRules.piiEntity.${entity}`, { defaultValue: entity });
}

/**
 * Words for why a decision model gave no usable answer (ROUT-299): the service sends a code, the raw runtime or
 * provider message is never the operator's text. A record written before the code existed falls back on its message.
 */
const NETWORK_ERROR = /fetch failed|failed to fetch|econn|enotfound|eai_again|etimedout|socket|network/i;
const TIMEOUT_ERROR = /timeout|timed out|aborted/i;
const decisionCauseText = (t: TFunction, code: unknown, message: unknown, max?: unknown): string => {
  const raw = String(message ?? '');
  const known = typeof code === 'string' ? code : NETWORK_ERROR.test(raw) ? 'unreachable' : TIMEOUT_ERROR.test(raw) ? 'timeout' : '';
  return known ? t(`common.trace.decisionCode.${known}`, { defaultValue: raw, max }) : raw;
};
/** One model tried, as "model (status: cause)"; a timeout's status already says it all. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped trace payload
const decisionAttemptText = (t: TFunction, a: any): string => {
  const status = t(`callConfig.trace.attemptStatus.${String(a.status)}`);
  const cause = a.status === 'timeout' || (!a.code && !a.reason) ? '' : decisionCauseText(t, a.code, a.reason);
  return `${String(a.model)} (${status}${cause ? `: ${cause}` : ''})`;
};

/**
 * keepModelInToolLoop (ROUT-1030, ROUT-1075): what happened to the model of the task on this tool step.
 * Null for any other event, and for a note or reason with no words yet (shown with the generic facts).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped trace payload
function toolLoopText(t: TFunction, message: string, d: any): string | null {
  if (message === 'router:result') {
    return d?.note === 'tool_loop_model_kept' ? t('common.trace.toolLoop.kept', { model: String(d.final?.[0]?.model ?? '') }) : null;
  }
  if (message !== 'router:tool-loop') return null;
  switch (`${d?.note}:${d?.reason}`) {
    case 'released:no_memory': return t('common.trace.toolLoop.releasedNoMemory');
    case 'released:not_eligible': return t('common.trace.toolLoop.releasedNotEligible', { model: String(d.model) });
    case 'released:no_anchor': return t('common.trace.toolLoop.releasedNoAnchor');
    case 'fallback:error': return t('common.trace.toolLoop.fallback', { pinned: String(d.pinned), served: String(d.served) });
    case 'pinned_failed:error': return t('common.trace.toolLoop.failedError', { model: String(d.pinned) });
    case 'pinned_failed:budget': return t('common.trace.toolLoop.failedBudget', { model: String(d.pinned) });
    default: return null;
  }
}

/**
 * Accessory requests rule of the router (ROUT-1222): who serves, and why the router ordered them itself. Same box as the
 * tool loop (title = the router switch, one sentence, Facts). Values with no words are shown as they are.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped trace payload
function AuxiliaryRuleBox({ message, d }: { message: string; d: any }) {
  const { t } = useTranslation();
  const words = (key: string, v: unknown) => t(`${key}.${String(v)}`, { defaultValue: String(v ?? '') });
  const mode = (v: unknown) => (v === 'models' ? t('routers.general.form.auxiliaryServeWithModels') : v === 'client-model' ? t('routers.general.form.auxiliaryServeWithClient') : String(v ?? ''));
  const facts: Array<[string, React.ReactNode]> = [
    [t('usage.record.fields.auxiliary'), words('usage.auxiliary.kinds', d?.kind ?? d?.auxiliary)],
    [t('routers.general.form.auxiliaryServeWith'), mode(d?.mode)],
  ];
  let text = '';
  if (message === 'router:result') {
    // The order decided before the call: the first model may fail and a reserve answer, so it never says who served.
    const models: string[] = Array.isArray(d?.final) ? d.final.map((f: { model: unknown }) => String(f?.model ?? '')) : [];
    if (d?.served === 'router') text = t('common.trace.auxiliary.served.router', { model: models[0] ?? '' });
    if (models.length > 1) facts.push([t('callConfig.policies.reserves'), models.slice(1).join(', ')]);
  } else {
    text = d?.first ? t('common.trace.auxiliary.first', { model: String(d.first) }) : words('common.trace.auxiliary.reason', d?.reason);
    if (Array.isArray(d?.preferred) && d.preferred.length > 0) facts.push([t('common.trace.auxiliary.preferred'), d.preferred.join(', ')]);
    if (Array.isArray(d?.notValid) && d.notValid.length > 0) {
      facts.push([t('common.trace.auxiliary.leftOut'), d.notValid.map((n: { model: unknown; reason: unknown }) => `${String(n.model)} (${words('common.trace.auxiliary.notValid', n.reason)})`).join(', ')]);
    }
  }
  return (
    <Box color="#8b5cf6" title={t('routers.general.form.auxiliaryRequests')}>
      {text && <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }} data-testid="trace-auxiliary-rule">{text}</div>}
      <Facts items={facts} />
    </Box>
  );
}

/**
 * inertia in `always` mode (ROUT-1214): the conversation keeps its model, or why it does not. Null for any other event, and for a note or
 * reason with no words yet (shown with the generic facts).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped trace payload
function cacheAffinityText(t: TFunction, message: string, d: any): string | null {
  if (message === 'router:result') {
    return d?.note === 'cache_affinity_kept' ? t('common.trace.cacheAffinity.resultKept', { model: String(d.final?.[0]?.model ?? '') }) : null;
  }
  if (message !== 'router:cache-affinity') return null;
  const model = String(d?.model ?? '');
  const policies = (Array.isArray(d?.policies) ? d.policies : []).map((p: string) => policyLabel(t, p)).join(', ');
  if (d?.note === 'kept') {
    const skipped = (Array.isArray(d.skippedPolicies) ? d.skippedPolicies : []).map((p: string) => policyLabel(t, p)).join(', ');
    return t('common.trace.cacheAffinity.kept', { model }) + (skipped ? ` ${t('common.trace.cacheAffinity.keptSkipped', { policies: skipped })}` : '');
  }
  const key = d?.note === 'released' && (PIN_RELEASE_REASONS as readonly string[]).includes(d.reason) ? `released.${d.reason}`
    : d?.note === 'not_applied' && (d.reason === 'no_identity' || d.reason === 'no_state') ? `notApplied.${d.reason}` : '';
  return key ? t(`common.trace.cacheAffinity.${key}`, { model, policies }) : null;
}

/**
 * TraceEntryRenderer
 *
 * Renders a single trace entry in a human-readable format.
 *
 * Special handling:
 *  - model:prompt   → highlighted prompt block
 *  - model:thinking → thinking block (height-limited, scrollable)
 *  - model:error    → red-bordered JSON block
 *  - everything else → the reported values as label + value (no raw JSON, no folded sections)
 */

interface TraceEntryRendererProps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  entry: any;
}

function ScoreBar({ value }: { value: number | null | undefined }) {
  // Sanitize: converti stringhe numeriche e gestisci valori invalidi
  const numValue = typeof value === 'string' ? parseFloat(value) : value;
  const validValue = typeof numValue === 'number' && !isNaN(numValue) ? numValue : null;

  if (validValue == null) return <span style={{ fontSize: '0.68rem', color: 'var(--text-muted)' }}>—</span>;
  const pct = Math.floor(validValue * 100);
  const color = validValue >= 0.7 ? '#4ade80' : validValue >= 0.4 ? '#facc15' : '#f87171';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
      <div style={{ width: 60, height: 5, background: 'var(--border)', borderRadius: 3, overflow: 'hidden' }}>
        <div style={{ width: `${pct}%`, height: '100%', background: color, borderRadius: 3 }} />
      </div>
      <span style={{ fontSize: '0.68rem', color, fontVariantNumeric: 'tabular-nums', minWidth: 30 }}>{validValue.toFixed(3)}</span>
    </div>
  );
}

/** The frame every event-specific block shares: a tinted box with a title. */
function Box({ color, title, badge, children }: { color: string; title: string; badge?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div style={{ background: `${color}14`, border: `1px solid ${color}55`, borderRadius: 'var(--radius-sm)', padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: '0.72rem', fontWeight: 700, color, textTransform: 'uppercase', letterSpacing: '0.06em' }}>{title}</span>
        {badge}
      </div>
      {children}
    </div>
  );
}

/** `warning` uses the theme tokens of a warning notice (a hex suffix cannot tint a CSS variable). */
function Pill({ text, color = '', warning = false }: { text: string; color?: string; warning?: boolean }) {
  const tone = warning
    ? { color: 'var(--warning-text)', background: 'var(--warning-bg)', border: '1px solid var(--warning-border)' }
    : { color, background: `${color}22`, border: `1px solid ${color}55` };
  return (
    <span style={{ fontSize: '0.68rem', fontWeight: 700, ...tone, padding: '1px 7px', borderRadius: 99, whiteSpace: 'nowrap' }}>
      {text}
    </span>
  );
}

/** The provider limit naming a pause (ROUT-1200): reason, quota window and term source as pills. Unknown reason/origin stay hidden (never raw keys); the window is a technical identifier and shows as is when unknown. */
function LimitPills({ limit }: { limit: { reason?: string; window?: string; origin?: string } | undefined }) {
  const { t } = useTranslation();
  if (!limit) return null;
  const reason = limit.reason === 'provider-limit' ? t('resilience.trace.reasons.provider-limit') : null;
  const origin = limit.origin === 'provider' ? t('resilience.trace.origins.provider')
    : limit.origin === 'retry-after' ? t('resilience.trace.origins.retry-after')
    : limit.origin === 'backoff' ? t('resilience.trace.origins.backoff') : null;
  return (
    <>
      {reason && <Pill text={reason} color="#94a3b8" />}
      {limit.window && <Pill text={quotaWindowLabel(t, limit.window)} color="#94a3b8" />}
      {origin && <Pill text={origin} color="#94a3b8" />}
    </>
  );
}

/** What the model named by the client put out of reach (`router:promotion-guard`, ROUT-1067). Always open. */
function PromotionGuardBox({ details }: { details: PromotionGuardTrace }) {
  const { t } = useTranslation();
  const g = (k: string, v?: Record<string, string>) => t(`common.trace.promotionGuard.${k}`, v ?? {});
  const price = (usd: number) => g('perMillion', { price: formatBudgetUsd(usd) });
  const label = { fontSize: '0.78rem', color: 'var(--text-muted)' } as const;
  const row = { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', fontSize: '0.78rem' } as const;
  const onRouter = details.matched.join() !== details.requested;
  return (
    <Box color="#0d9488" title={g('title')}>
      <Facts items={[
        [g('requested'), details.requested],
        ...(onRouter ? [[g('matched'), details.matched.join(', ')] as [string, string]] : []),
        [g('ceiling'), details.ceiling === null ? g('unknown') : price(details.ceiling)],
      ]} />
      {details.ceiling === null && <div style={label}>{g('noCeiling')}</div>}
      {details.excluded.length > 0 && <div style={label}>{g('excluded')}</div>}
      {details.excluded.map((x) => (
        <div key={x.model} style={{ ...row, rowGap: 1 }} data-testid="promotion-guard-excluded">
          <Pill text={x.model} color="#ef4444" />
          <span style={{ color: 'var(--text-muted)' }}>{price(x.price)}</span>
        </div>
      ))}
      {details.priceUnknown.length > 0 && (
        <div style={{ ...row, alignItems: 'center' }} data-testid="promotion-guard-unknown">
          <span style={label}>{g('keptUnknown')}</span>
          {details.priceUnknown.map((m) => <Pill key={m} text={m} color="#94a3b8" />)}
        </div>
      )}
    </Box>
  );
}

/**
 * What the fallback loop decided after a failed model (`router:fallback`, ROUT-1066). Always open.
 * The quota badge appears only when the trace says so: `false` and absent claim nothing.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped trace payload
function FallbackBox({ details: d }: { details: any }) {
  const { t } = useTranslation();
  const f = (k: string) => t(`common.trace.fallback.${k}`);
  // A value written by another version has no words: it is shown as it is, never as a translation key.
  const named = (key: string, id: unknown) => t(key, { defaultValue: String(id) });
  const items: Array<[string, React.ReactNode]> = [];
  // A model skipped because its connection is paused was never called (ROUT-1034): it did not fail.
  const skipped = d?.skipped === true;
  if (d?.model) items.push([f(skipped ? 'skippedModel' : 'failedModel'), String(d.model)]);
  if (d?.pause) {
    items.push([f('pausedConnection'), (
      <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        <Pill text={String(d.pause.connection)} color="#ef4444" />
        {typeof d.pause.until === 'number' && <span>{t('common.trace.fallback.pausedUntil', { date: new Date(d.pause.until).toLocaleString() })}</span>}
        <LimitPills limit={d.pause} />
      </span>
    )]);
  }
  if (d?.action) items.push([f('decision'), named(`common.trace.fallback.action.${String(d.action)}`, d.action)]);
  if (d?.strategy) items.push([f('strategy'), named(`profiles.form.fallbackStrategy.options.${String(d.strategy)}.label`, d.strategy)]);
  // The service writes an HTTP status or an error name, and the bare word `error` when it has neither.
  if (d?.reason && !(skipped && d.pause)) items.push([f('reason'), d.reason === 'error' ? f('unspecified') : String(d.reason)]);
  if (d?.retry != null) items.push([f('retry'), String(d.retry)]);
  if (d?.waitMs != null) items.push([f('wait'), `${String(d.waitMs)} ms`]);
  return (
    <Box color="#f59e0b" title={f('title')} badge={d?.quotaModel === true ? <Pill text={f('quota')} color="#f59e0b" /> : undefined}>
      <Facts items={items} />
    </Box>
  );
}

const PCT = (v: unknown) => `${Math.round(Number(v) * 100)}%`;

const POLICY_DETAIL_KNOWN = new Set(['reason', 'window', 'expected', 'used', 'quota_source', 'stale', 'config_invalid', 'kind', 'score', 'confidence', 'intent', 'requestClass', 'classCalls', 'classErrorRate', 'costFrom', 'pricePerMillion', 'priceProvider', 'priceWindow', 'avgCostPerMillion',
  'cachedModel', 'cacheAgeSeconds', 'ttlSeconds', 'contextTokens', 'strength', 'unpaidRewrite', 'rewriteCost', 'expectedSaving', 'switchWorthwhile']);
/** Row fields that are not facts: the score itself. */
const POLICY_ROW_OWN = new Set(['model', 'point', 'contribution', 'priceUnknown', 'detail']);

/** The violated limits of a model, each with its level and when it resets (intake exclusion and budget check). */
function ViolatedLimits({ violated }: { violated: unknown }) {
  const { t, i18n } = useTranslation();
  if (!Array.isArray(violated)) return null;
  return <>
    {violated.map((v: Record<string, unknown>, i: number) => {
      const amount = (n: unknown) => v.metric === 'cost' ? formatBudgetUsd(Number(n)) : String(n);
      return (
        <div key={i} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: '0.8rem', color: 'var(--text-muted)' }}>
          {v.level === 'user' && <span>{t('audit.columns.user')}: {String(v.user)}</span>}
          {v.level === 'model' && <span>{t('common.trace.model')}: {String(v.model)}</span>}
          {v.group != null && <span>{t('spendGroups.list.columns.name')}: {String(v.group)}</span>}
          <span style={{ color: '#fca5a5', fontWeight: 600 }}>{String(v.metric)}</span>
          <span>{String(v.window)}</span>
          {v.resetsAt != null && <span>{t('resilience.trace.resetsAt')} {new Date(String(v.resetsAt)).toLocaleString(i18n.language)}</span>}
          <span style={{ marginLeft: 'auto', color: '#f87171', fontVariantNumeric: 'tabular-nums' }}>{amount(v.current)} / {amount(v.limit)}</span>
        </div>
      );
    })}
  </>;
}

/** Facts a policy reported for one candidate (`detail` plus any extra field of the row), with translated labels where known. */
function PolicyDetailFacts({ detail }: { detail: Record<string, unknown> }) {
  const { t, i18n } = useTranslation();
  const d = (k: string) => t(`common.trace.policyDetail.${k}`);
  const items: Array<[string, React.ReactNode]> = [];
  if (detail.score != null) items.push([d('score'), String(detail.score)]);
  if (detail.confidence != null) items.push([d('confidence'), PCT(detail.confidence)]);
  if (detail.intent != null) items.push([t('common.trace.decisionPolicy.intent'), String(detail.intent)]);
  if (detail.window != null) items.push([d('window'), String(detail.window)]);
  if (detail.expected != null) items.push([d('expected'), PCT(detail.expected)]);
  if (detail.used != null) items.push([d('used'), PCT(detail.used)]);
  if (detail.quota_source != null) items.push([t('connections.form.quota.live.source'), t(`connections.form.quota.live.origin_${String(detail.quota_source)}`, { defaultValue: String(detail.quota_source) })]);
  if (detail.stale === true) items.push([t('connections.form.quota.live.stale'), t('common.routingPolicies.settings.yes')]);
  if (detail.config_invalid === true) items.push([d('configInvalid'), t('common.routingPolicies.settings.yes')]);
  // inertia without a valid cache abstains (ROUT-1214): said in words, not as the raw reason.
  if (detail.reason === 'no_cache') items.push([d('cache'), d('noCache')]);
  // inertia with a valid cache (ROUT-1263): the cache it read and, for a model to switch to, the saving against the rewrite.
  if (detail.cachedModel != null) items.push([d('cachedModel'), String(detail.cachedModel)]);
  if (detail.cacheAgeSeconds != null) items.push([d('cacheAge'), formatDuration(Number(detail.cacheAgeSeconds) * 1000)]);
  if (detail.ttlSeconds != null) items.push([d('cacheTtl'), formatDuration(Number(detail.ttlSeconds) * 1000)]);
  if (detail.contextTokens != null) items.push([d('contextTokens'), Number(detail.contextTokens).toLocaleString(i18n.language)]);
  if (detail.strength != null) items.push([d('strength'), PCT(detail.strength)]);
  // Share of the rewrite the saving leaves unpaid (ROUT-1053): with the strength it gives the point.
  if (detail.unpaidRewrite != null) items.push([d('unpaidRewrite'), PCT(detail.unpaidRewrite)]);
  if (detail.rewriteCost != null) items.push([d('rewriteCost'), formatBudgetUsd(Number(detail.rewriteCost))]);
  if (detail.expectedSaving != null) items.push([d('expectedSaving'), formatBudgetUsd(Number(detail.expectedSaving))]);
  if (detail.switchWorthwhile != null) items.push([d('switchWorthwhile'), t(`common.routingPolicies.settings.${detail.switchWorthwhile === true ? 'yes' : 'no'}`)]);
  // Health with tools (ROUT-1128): the class series behind the point, shown only for a request with tools.
  if (detail.requestClass === 'tools') {
    items.push([d('toolRequest'), t('common.routingPolicies.settings.yes')]);
    if (detail.classCalls != null) items.push([d('toolCalls'), String(detail.classCalls)]);
    if (detail.classErrorRate != null) items.push([d('toolErrorRate'), PCT(detail.classErrorRate)]);
  }
  // Cheapest (ROUT-1061, ROUT-1323): the price it compared, the time-of-day window it came from and, on a quota model, its source.
  if (detail.pricePerMillion != null) items.push([d('comparedPrice'), t('common.trace.promotionGuard.perMillion', { price: formatBudgetUsd(Number(detail.pricePerMillion)) })]);
  if (detail.priceWindow != null) items.push([d('priceWindow'), String(detail.priceWindow)]);
  if (detail.costFrom != null) {
    items.push([d('priceFrom'), detail.costFrom === 'quotaCost' ? d('fromQuotaCost')
      : detail.priceProvider != null ? t('common.trace.policyDetail.fromProvider', { provider: String(detail.priceProvider) }) : d('fromModel')]);
  }
  // Fields of other policies (quota-first, quota-reserve) have no label yet: shown under their own name, never dropped.
  for (const [k, v] of Object.entries(detail)) {
    if (!POLICY_DETAIL_KNOWN.has(k) && v != null && v !== '') items.push([k, typeof v === 'object' ? JSON.stringify(v) : String(v)]);
  }
  return items.length > 0 ? <Facts items={items} /> : null;
}

/** Long text to read in full: height-limited and scrollable in place, never folded away (ROUT-855). */
function TextBlock({ title, text, style, titleColor = 'var(--text-muted)' }: { title: string; text: string; style?: React.CSSProperties; titleColor?: string }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      <div style={{ fontSize: '0.72rem', color: titleColor, fontWeight: 600 }}>{title}</div>
      <pre className="trace-block" tabIndex={0} aria-label={title} style={style}>{text}</pre>
    </div>
  );
}

/** Label of each known detail key; a key not listed here (traces of other versions) is shown under its own name. */
const FACT_LABEL_KEYS: Record<string, string> = {
  modelId: 'common.trace.model', model: 'common.trace.model', provider: 'common.trace.provider',
  resolved: 'common.trace.resolvedModel',
  // What a policy result removed or moved last (inertia, quota policies), in the words the rest of the trace uses.
  excludes: 'common.trace.auxiliary.leftOut', demotes: 'common.trace.quota.demotesTitle',
  callType: 'usage.record.fields.callType', stream: 'common.trace.fact.stream', messageCount: 'common.trace.fact.messages',
  maxTokens: 'common.trace.fact.maxTokens', temperature: 'common.trace.fact.temperature',
  // What a routing call decided for (ROUT-1000): two routing calls to the same model in one request are told apart by it.
  purpose: 'usage.summary.routingCalls.purpose',
  inputTokens: 'usage.record.fields.inputTokens', cachedInputTokens: 'usage.record.fields.cacheRead', cacheCreationInputTokens: 'usage.record.fields.cacheWrite',
  outputTokens: 'usage.record.fields.outputTokens', latencyMs: 'usage.record.fields.latency', ttftMs: 'usage.record.fields.ttft',
  answerTtftMs: 'usage.detail.provider.firstAnswerToken', reasoningTokens: 'usage.detail.provider.reasoningTokens', reasoningTokensSource: 'usage.detail.provider.reasoningSource',
  tokensPerSec: 'usage.record.fields.tokensPerSec', inputCostUsd: 'common.trace.fact.inputCost', outputCostUsd: 'common.trace.fact.outputCost',
  totalCostUsd: 'usage.record.fields.costUsd', inputPerMillion: 'common.trace.fact.inputPerMillion', outputPerMillion: 'common.trace.fact.outputPerMillion',
};

/** Every reported value of an event as label + value, always visible. Absent values are not shown; zero stays zero. */
function DetailFacts({ data, omit = [] }: { data: unknown; omit?: string[] }) {
  const { t } = useTranslation();
  if (data == null || typeof data !== 'object') return null;
  const items = Object.entries(data as Record<string, unknown>)
    .filter(([k, v]) => v != null && v !== '' && !omit.includes(k))
    .map(([k, v]): [string, React.ReactNode] => k === 'tokensUnknown' && v === true
      // The provider reported no token count (ROUT-663): say "Total tokens: n/a", not a raw flag.
      ? [t('usage.record.fields.totalTokens'), t('usage.record.sections.tokensUnknown')]
      : [
        FACT_LABEL_KEYS[k] ? t(FACT_LABEL_KEYS[k]) : k,
        k === 'purpose' ? routingPurposeLabel(t, String(v)) : k === 'reasoningTokensSource' ? t(`usage.detail.provider.sources.${String(v)}`, { defaultValue: String(v) }) : typeof v === 'object' ? JSON.stringify(v) : String(v),
      ]);
  return items.length > 0 ? <Facts items={items} /> : null;
}

const OPTIMIZER_COLORS: Record<string, string> = {
  'applied': '#4ade80', 'unchanged': '#94a3b8', 'skipped': '#94a3b8', 'rolled-back': '#f59e0b',
};

/** Rewrite outcome colours: applied is good, skipped is neutral, fallback means the original was delivered. */
const REWRITE_COLORS: Record<string, string> = { applied: '#34d399', skipped: '#94a3b8', fallback: '#f59e0b' };
const COMPACTOR_COLORS: Record<string, string> = {
  'fits': '#94a3b8', 'compacted': '#4ade80', 'applied': '#4ade80', 'noop': '#94a3b8',
  'target-missed': '#f59e0b', 'skipped-class': '#94a3b8' /* stored records only: no longer produced since ROUT-866 */, 'skipped': '#94a3b8', 'unchecked': '#94a3b8',
  'disabled': '#94a3b8', 'failed': '#ef4444',
};

/** Plain text of one chat message: a string, or the text parts of a multimodal content array. */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(p => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string')
      ? (p as { text: string }).text
      : JSON.stringify(p)).join('\n');
  }
  return JSON.stringify(content, null, 2);
}

/** The answer text of a JSON result body (OpenAI choices or Anthropic content blocks), when there is one. */
function bodyText(body: unknown): string | undefined {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  const b = body as any;
  const openai = b?.choices?.[0]?.message?.content;
  if (typeof openai === 'string') return openai;
  if (Array.isArray(b?.content)) {
    const text = b.content.filter((c: { type?: string }) => c?.type === 'text').map((c: { text?: string }) => c.text ?? '').join('\n');
    if (text) return text;
  }
  return undefined;
}

/** The stream chunks a trace entry kept (ROUT-892), and the line saying what is missing: older records kept none, long streams are capped. */
function chunkProps(chunks: ReceivedChunk[] | undefined, total: unknown, streamed: boolean, t: TFunction): { chunks?: ReceivedChunk[]; note?: string } {
  if (!chunks?.length) return streamed ? { note: t('common.responseView.chunksNotStored') } : {};
  return { chunks, ...(typeof total === 'number' && total > chunks.length ? { note: t('common.responseView.chunksTruncated', { kept: chunks.length, n: total }) } : {}) };
}

/**
 * Captured prompt/answer text of an entry (ROUT-439): the messages as role + text,
 * the answer body as text with its full JSON below, anything else as JSON.
 * Only rendered when the API returned `content`, i.e. capture on and `trace:read` held.
 */
/** One captured text: collapsed by default (role, preview, length); open it for the full text in a scrollable area (ROUT-997). */
function CollapsibleText({ label, text, style }: { label: string; text: string; style: React.CSSProperties }) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const preview = text.replace(/\s+/g, ' ').trim().slice(0, 150);
  return (
    <div style={style}>
      <button type="button" data-captured-toggle aria-expanded={open} onClick={() => setOpen(o => !o)}
        style={{ all: 'unset', cursor: 'pointer', display: 'flex', gap: 6, alignItems: 'baseline', width: '100%', boxSizing: 'border-box' }}>
        <span aria-hidden="true" style={{ fontSize: '0.68rem' }}>{open ? '▾' : '▸'}</span>
        <span style={{ fontSize: '0.68rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>{label}</span>
        {!open && <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{preview}</span>}
        <span style={{ marginLeft: 'auto', fontSize: '0.68rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{text.length} {t('common.trace.chars')}</span>
      </button>
      {open && <div tabIndex={0} style={{ maxHeight: 320, overflow: 'auto', marginTop: 4 }}>{text}</div>}
    </div>
  );
}

export function CapturedContent({ content, details }: { content: Record<string, unknown>; details?: Record<string, unknown> }) {
  const { t } = useTranslation();
  // `responseText` is how streamed answers were snapshotted before the recomposed object (ROUT-892).
  const { messages, body, responseText, chunks, chunksTotal, ...rest } = content;
  const kept = Array.isArray(chunks) ? chunks as ReceivedChunk[] : undefined;
  const box: React.CSSProperties = {
    margin: 0, padding: 8, fontSize: '0.8rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
    background: 'rgba(99,102,241,0.06)', border: '1px solid rgba(99,102,241,0.25)', borderRadius: 'var(--radius-sm)',
    color: 'var(--text-primary)',
  };
  const text = body !== undefined ? bodyText(body) : typeof responseText === 'string' ? responseText : undefined;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }} aria-label={t('common.trace.capturedText')}>
      <div style={{ fontSize: '0.72rem', color: 'var(--info-text)', fontWeight: 600 }}>{t('common.trace.capturedText')}</div>
      {Array.isArray(messages) && messages.map((m, i) => {
        const msg = (m ?? {}) as { role?: unknown; content?: unknown };
        return (
          <CollapsibleText key={i} label={String(msg.role ?? '?')} text={messageText(msg.content) ?? ''} style={box} />
        );
      })}
      {text && <CollapsibleText label={t('common.trace.capturedText')} text={text} style={box} />}
      {(body !== undefined || kept) && (
        <ResponseObjectView
          response={body}
          interrupted={details?.interrupted === true}
          {...chunkProps(kept, chunksTotal, details?.streamed === true, t)}
        />
      )}
      {Object.keys(rest).length > 0 && <CollapsibleText label={t('common.trace.capturedText')} text={JSON.stringify(rest, null, 2)} style={box} />}
    </div>
  );
}

export function TraceEntryRenderer({ entry: e }: TraceEntryRendererProps) {
  const { t } = useTranslation();
  const isModelPrompt  = e.message === 'model:prompt';
  const isModelRequest = e.message === 'model:request';
  const isModelSuccess = e.message === 'model:success';
  const isError        = e.message === 'model:error';
  const isThinking     = e.message === 'model:thinking';
  const isOrchestratorRecap = e.message === 'orchestrator:recap';
  const isRecap        = e.message === 'router:recap' || isOrchestratorRecap;
  const isIntake       = e.message === 'router:intake';
  const isCallConfig   = e.message === 'router:call-config';
  const isCacheEmbedding = e.message === 'cache:embedding';
  const isCacheHit     = e.message === 'cache:hit';
  const isCacheMiss    = e.message === 'cache:miss';
  const isGuardrailTriggered = e.message === 'guardrail:triggered' || e.message === 'guardrail:response-triggered';
  const isGuardrailEvaluated = e.message === 'guardrail:evaluated';
  const isPiiScrubbed  = e.message === 'pii:scrubbed';
  const isPiiEvaluated = e.message === 'pii:evaluated';
  const isGuardrailInjected = e.message === 'guardrail:injected';
  const isOptimizerStep = e.message === 'optimizer:step';
  const isOptimizerCache = e.message === 'optimizer:cache';
  const isCompactorCheck = e.message === 'compactor:check';
  const isCompactorStep = e.message === 'compactor:step';
  const isRewrite = e.message === 'rewrite:applied' || e.message === 'rewrite:skipped' || e.message === 'rewrite:fallback';
  const isBudgetChecked = e.message === 'budget:checked';
  const isEgressSent   = e.message === 'egress:sent';
  const isPrivacyRouter  = e.message === 'router:privacy';
  // Resilience (ROUT-1086): a routing call not made because the model is cooling down, and the candidates a cooldown excluded.
  const isResilienceBlocked = e.message === 'resilience:blocked';
  const isResilienceExcluded = e.message === 'resilience:excluded';
  // ROUT-1089: every candidate paused by a limit its provider declared, nothing called, 429 to the client.
  const isResilienceExhausted = e.message === 'resilience:exhausted';
  const isPrivacyChecked = e.message === 'privacy:checked';
  const isPrivacyBlocked = e.message === 'privacy:blocked';
  const isPromotionGuard = e.message === 'router:promotion-guard';
  const isQuotaReserve = e.message === 'policy:result:quota-reserve';
  const isQuotaThrottle = e.message === 'policy:result:quota-throttle';
  const isDemotes = e.message === 'router:demotes';
  const isEffortAdjusted = e.message === 'compat:effort-adjusted';
  const isHideSkipped = e.message === 'compat:reasoning-hide-skipped';
  const isPassback = e.message === 'compat:reasoning-passback';
  const isReasoningRemoved = e.message === 'compat:reasoning-removed';
  const isCompat = e.message === 'compat:thinking-disabled' || isEffortAdjusted || isHideSkipped || isPassback || isReasoningRemoved;
  const isFallback = e.message === 'router:fallback';
  const isQuotaModel = e.message === 'router:quota-model';
  const isQuotaSelected = e.message === 'router:quota-selected';
  const isPolicyResult = e.message.startsWith('policy:result:') && Array.isArray(e.details?.routing);
  const isDecisionCall = e.message === 'decision:ok' || e.message === 'decision:error';
  const isDecisionPolicy = e.message === 'decision-policy:result';
  const isLlmPolicy = e.message === 'llm-policy:result' || e.message === 'llm-policy:unavailable';
  // Accessory request (ROUT-1110): how it was recognised, and the policy that stayed out of it.
  const isAuxiliary = e.message === 'request:auxiliary';
  const isAuxiliaryAbstention = e.message === 'policy:semantic-intent:abstained' && e.details?.reason === 'accessory_request';
  const toolLoop = toolLoopText(t, e.message, e.details);
  const isAuxiliaryRule = e.message === 'router:auxiliary' || (e.message === 'router:result' && e.details?.note === 'auxiliary_request');
  const cacheAffinity = cacheAffinityText(t, e.message, e.details);
  const isForwardedUnread = e.message === 'passthrough:forwarded-unread';
  const isForwardedEntry = FORWARDED_ENTRIES.includes(e.message);
  // Events that draw their own titled box: the generic message header would repeat it.
  const isSelfTitled = isRecap || isCacheEmbedding || isCacheHit || isCacheMiss || isGuardrailTriggered
    || isGuardrailEvaluated || isGuardrailInjected || isPiiScrubbed || isPiiEvaluated
    || isOptimizerStep || isOptimizerCache || isCompactorCheck || isCompactorStep || isRewrite || isBudgetChecked || isEgressSent || isCallConfig
    || isResilienceBlocked || isResilienceExcluded || isResilienceExhausted
    || isPrivacyRouter || isPrivacyChecked || isPrivacyBlocked || isQuotaReserve || isDemotes || isCompat || isFallback || isQuotaModel || isQuotaSelected || isPolicyResult || isDecisionCall || isDecisionPolicy || isLlmPolicy || toolLoop !== null || cacheAffinity !== null || isPromotionGuard
    || isAuxiliary || isAuxiliaryAbstention || isAuxiliaryRule || isForwardedUnread || isForwardedEntry;

  const labelColor = isError ? 'var(--danger)' : isGuardrailTriggered ? '#ef4444' : isGuardrailEvaluated ? '#fb923c' : isPiiScrubbed ? '#f97316' : isPiiEvaluated ? '#34d399' : isThinking ? '#a78bfa' : isModelPrompt ? '#c4b5fd' : isRecap ? '#34d399' : isCacheEmbedding ? '#38bdf8' : isCacheHit ? '#10b981' : isCacheMiss ? '#f59e0b' : 'var(--accent)';
  const hasDetails = e.details != null && Object.keys(e.details).length > 0;

  // Prompts and answers live in `content` (only present when the router opted in);
  // traces recorded before 0.4.0 still carry them inside `details`.
  const { systemPrompt, responseText, responseJSON, chunks, chunksTotal, messages: promptMessages, ...baseDetails } = { ...(e.details ?? {}), ...(e.content ?? {}) };
  const isContentSnapshot = e.message.startsWith('content:');
  const hasContent = e.content != null && Object.keys(e.content).length > 0;
  const thinkingText = String(e.content?.text ?? e.details?.text ?? '');

  const preStyle: React.CSSProperties = {
    margin: 0, padding: 10,
    background: 'var(--bg-surface)',
    border: isError ? '1px solid rgba(239,68,68,0.3)' : '1px solid var(--border)',
    borderRadius: 'var(--radius-sm)',
    fontSize: '0.85rem', overflowX: 'auto',
    color: isError ? 'var(--danger)' : 'var(--text-secondary)',
    whiteSpace: 'pre-wrap',
  };

  const rawDetails = hasDetails ? <DetailFacts data={e.details} /> : null;

  return (
    // overflowWrap is inherited: long unbroken values (ids, JSON, names) wrap at any width.
    <div style={{ marginBottom: 8, overflowWrap: 'anywhere' }}>
      {e.router?.name && <div style={{ marginBottom: 3 }}><Facts items={[[t('usage.record.fields.router'), e.router.name]]} /></div>}
      {!isSelfTitled && (
        <div style={{ fontSize: '0.75rem', color: labelColor, marginBottom: 3, fontWeight: 700, letterSpacing: '0.04em' }}>
          {e.message}
          {isModelPrompt && (
            <span style={{ fontWeight: 400, marginLeft: 6, color: 'var(--text-muted)' }}>
              {e.details.modelId}
            </span>
          )}
        </div>
      )}

      {isForwardedUnread ? (
        <Box color="#f59e0b" title={t('common.forwardedUnread.title')}>
          <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>{forwardedUnreadReason(t, String(e.details?.reason ?? ''))}</div>
          <div className="mono" style={{ fontSize: '0.8rem' }}>{String(e.details?.method ?? '')} {String(e.details?.path ?? '')}</div>
        </Box>

      ) : isForwardedEntry ? (
        <Box
          color={e.message === 'passthrough:unreadable' || e.details?.outcome === 'blocked' ? '#ef4444' : '#0ea5e9'}
          title={t(`common.trace.forwarded.title.${e.message.slice('passthrough:'.length)}`)}
        >
          <ForwardedTraceBody
            message={e.message}
            d={e.details ?? {}}
            blockedBy={e.details?.blockedBy ? errorCodeLabel(t, localizeRuleText(t, String(e.details.blockedBy))) : undefined}
          />
        </Box>

      ) : isModelPrompt ? (
        <pre className="trace-block" tabIndex={0} aria-label={e.message} style={{ ...preStyle, background: 'rgba(99,102,241,0.08)', border: '1px solid rgba(99,102,241,0.3)', color: '#c4b5fd' }}>
          {String(e.details.prompt ?? '')}
        </pre>

      ) : isThinking ? (
        <pre className="trace-block" tabIndex={0} aria-label={e.message} style={{ ...preStyle, border: '1px solid rgba(167,139,250,0.3)' }}>
          {thinkingText}
        </pre>

      ) : (isModelRequest || isModelSuccess) ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <DetailFacts data={baseDetails} omit={['callSettings']} />

          {isModelRequest && e.details?.callSettings && (
            <div style={{ fontSize: '0.8rem', color: 'var(--text-primary)', display: 'flex', flexWrap: 'wrap', gap: '2px 10px' }}>
              <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>{t('callConfig.title')}</span>
              <CallSettingsText settings={e.details.callSettings.applied ?? {}} />
              <CallSkippedText skipped={e.details.callSettings.skipped} />
            </div>
          )}

          {/* System prompt sempre espanso (solo chiamate routing) */}
          {systemPrompt != null && (
            <>
              <div style={{ fontSize: '0.75rem', color: 'var(--info-text)', fontWeight: 600, marginTop: 2 }}>{t('common.trace.systemPrompt')}</div>
              <pre style={{ ...preStyle, background: 'rgba(99,102,241,0.08)', border: '1px solid rgba(99,102,241,0.25)', color: '#c4b5fd' }}>
                {String(systemPrompt)}
              </pre>
            </>
          )}

          {/* Prompt of an extra call (routing, guardrail, judge) */}
          {Array.isArray(promptMessages) && <CapturedContent content={{ messages: promptMessages }} />}

          {/* Response text (extra calls and streamed answers); an answer made of tool calls has none */}
          {responseText != null && responseText !== '' && (
            <>
              <div style={{ fontSize: '0.75rem', color: 'color-mix(in srgb, var(--success) 55%, var(--text-primary))', fontWeight: 600, marginTop: 2 }}>{t('common.trace.responseText')}</div>
              <pre className="trace-block" tabIndex={0} aria-label={t('common.trace.responseText')} style={{ ...preStyle, background: 'rgba(34,197,94,0.07)', border: '1px solid rgba(34,197,94,0.25)', color: 'var(--text-primary)' }}>
                {String(responseText)}
              </pre>
            </>
          )}

          {/* The whole answer object (routing calls and verbatim forwards) */}
          {responseJSON != null && <ResponseObjectView response={responseJSON} {...chunkProps(Array.isArray(chunks) ? chunks as ReceivedChunk[] : undefined, chunksTotal, false, t)} />}
        </div>

      ) : isCacheEmbedding ? (
        <div style={{ background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.32)', borderRadius: 'var(--radius-sm)', padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#38bdf8', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{t('common.trace.cacheEmbeddingCall')}</span>
            {e.details?.fallback && (
              <span style={{ fontSize: '0.65rem', fontWeight: 600, color: '#7dd3fc', background: 'rgba(56,189,248,0.14)', padding: '1px 6px', borderRadius: 99 }}>
                {t('common.trace.fallbackAttempt', { attempt: String(e.details?.attempt ?? '—') })}
              </span>
            )}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontSize: '0.65rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{t('common.trace.embeddingModel')}</span>
              <span style={{ fontSize: '0.82rem', color: '#e0f2fe', fontFamily: 'monospace', fontWeight: 600 }}>{String(e.details?.modelId ?? '—')}</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontSize: '0.65rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{t('common.trace.upstreamModel')}</span>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', fontFamily: 'monospace' }}>{String(e.details?.upstreamModelId ?? '—')}</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontSize: '0.65rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{t('common.trace.provider')}</span>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', fontWeight: 600 }}>{String(e.details?.provider ?? '—')}</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontSize: '0.65rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{t('common.trace.source')}</span>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>{String(e.details?.source ?? '—')}</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontSize: '0.65rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{t('common.trace.endpoint')}</span>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', fontFamily: 'monospace', wordBreak: 'break-all' }}>{String(e.details?.endpoint ?? '—')}</span>
            </div>
          </div>
        </div>

      ) : isCacheHit ? (
        <div style={{ background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.35)', borderRadius: 'var(--radius-sm)', padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#10b981', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{t('common.trace.cacheHit')}</span>
            {e.details?.ttlExtended && (
              <span style={{ fontSize: '0.65rem', fontWeight: 600, color: '#6ee7b7', background: 'rgba(16,185,129,0.15)', padding: '1px 6px', borderRadius: 99 }}>{t('common.trace.ttlExtended')}</span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontSize: '0.65rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{t('common.trace.model')}</span>
              <span style={{ fontSize: '0.82rem', color: '#10b981', fontFamily: 'monospace', fontWeight: 600 }}>{e.details?.modelId ?? '—'}</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontSize: '0.65rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{t('common.trace.similarity')}</span>
              <ScoreBar value={e.details?.similarity} />
            </div>
            {e.details?.embeddingModel && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: '0.65rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{t('common.trace.embedding')}</span>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', fontFamily: 'monospace' }}>{e.details.embeddingModel}</span>
              </div>
            )}
          </div>
        </div>

      ) : isCacheMiss ? (
        <div style={{ background: 'rgba(245,158,11,0.07)', border: '1px solid rgba(245,158,11,0.3)', borderRadius: 'var(--radius-sm)', padding: '8px 12px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#f59e0b', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{t('common.trace.cacheMiss')}</span>
          {e.details?.embeddingModel && (
            <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', fontFamily: 'monospace' }}>{e.details.embeddingModel}</span>
          )}
        </div>

      ) : isIntake ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {/* The name the client sent, and the router's model(s) it resolved to (ROUT-1029); absent for no named model. */}
          <DetailFacts data={{
            model: e.details?.model,
            resolved: (e.details?.resolvedModels as string[] | undefined)?.join(', '),
            messageCount: e.details?.messageCount,
          }} />
          {(e.details?.excludedByLimits ?? []).length > 0 && (
            <div>
              <div style={{ fontSize: '0.75rem', color: '#f87171', fontWeight: 700, letterSpacing: '0.04em', marginBottom: 4 }}>{t('common.trace.excludedByLimits')}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
                {(e.details.excludedByLimits as any[]).map((exc: any, i: number) => (
                  <div key={i} style={{ background: 'rgba(239,68,68,0.07)', border: '1px solid rgba(239,68,68,0.25)', borderRadius: 'var(--radius-sm)', padding: '5px 10px' }}>
                    <div style={{ fontSize: '0.85rem', color: '#f87171', fontWeight: 600, marginBottom: exc.violated?.length ? 4 : 0 }}>{exc.model}</div>
                    <ViolatedLimits violated={exc.violated} />
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

      ) : isRecap ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {e.details?.rankingAlgorithm && (
            <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
              {t('common.trace.rankingAlgorithm')}: <span style={{ color: 'var(--text-primary)', fontFamily: 'monospace' }}>{t(`common.rankingAlgorithm.options.${e.details.rankingAlgorithm}.label`, { defaultValue: String(e.details.rankingAlgorithm) })}</span>
            </div>
          )}
          {e.details?.decision && (
            <div
              data-testid="trace-ranking-decision"
              style={{ fontSize: '0.8rem', color: e.details.decision.defaultApplied ? '#fbbf24' : 'var(--text-secondary)' }}
            >
              {e.details.decision.defaultApplied
                ? t('common.trace.decisionDefault', { reason: t(`common.trace.decisionReason.${e.details.decision.reason}`, { defaultValue: '', message: decisionCauseText(t, e.details.decision.code, e.details.decision.message, e.details.decision.max), confidence: Math.round((e.details.decision.confidence ?? 0) * 100) }) })
                : t('common.trace.decisionBy', { model: e.details.decision.model, confidence: Math.round((e.details.decision.confidence ?? 0) * 100), ms: e.details.decision.latencyMs })}
              {/* Which models were asked, in order: shows which reserve took over, or why none did. */}
              {Array.isArray(e.details.decision.attempts) && (e.details.decision.attempts.length > 1 || (e.details.decision.attempts[0] && e.details.decision.attempts[0].status !== 'ok')) && (
                <div data-testid="trace-ranking-decision-attempts" style={{ color: 'var(--text-muted)', marginTop: 2 }}>
                  {t('callConfig.trace.attempts')}: {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped trace payload */}
                  {e.details.decision.attempts.map((a: any) => decisionAttemptText(t, a)).join(' → ')}
                </div>
              )}
            </div>
          )}
          {/* Final ranking */}
          {e.details?.final?.length > 0 ? (
            <>
              <div style={{ fontSize: '0.8rem', color: '#34d399', fontWeight: 700, letterSpacing: '0.04em', marginBottom: 2 }}>{isOrchestratorRecap ? t('common.trace.orchestratorRecap') : t('common.trace.finalRanking')}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
                {e.details.final.map((f: any) => (
                  <div key={f.rank} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, background: 'var(--bg-surface)', border: f.rank === 1 ? '1px solid rgba(52,211,153,0.35)' : '1px solid var(--border)', borderRadius: 'var(--radius-sm)', padding: '4px 10px' }}>
                    <span style={{ fontSize: '0.8rem', color: f.rank === 1 ? '#34d399' : 'var(--text-muted)', fontWeight: f.rank === 1 ? 700 : 400, minWidth: 16 }}>#{f.rank}</span>
                    <span style={{ fontSize: '0.85rem', color: 'var(--text-primary)', flex: '1 1 12ch', minWidth: 0 }}>{f.model}</span>
                    {!e.details.noScore && <ScoreBar value={f.score ?? f.weight} />}
                  </div>
                ))}
              </div>
              {e.details.noScore && <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>{t('common.trace.noPolicyDecided')}</div>}
            </>
          ) : (
            <>
              <div style={{ fontSize: '0.8rem', color: '#34d399', fontWeight: 700, letterSpacing: '0.04em', marginBottom: 2 }}>{t('common.trace.finalRanking')}</div>
              <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)', padding: '8px 10px', background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }}>
                {t('common.trace.noRankingData')}
              </div>
            </>
          )}
          {(e.details?.failedPolicies ?? []).length > 0 && (
            <div style={{ background: 'rgba(251,191,36,0.08)', border: '1px solid rgba(251,191,36,0.4)', borderRadius: 'var(--radius-sm)', padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ fontSize: '0.8rem', color: '#fbbf24', fontWeight: 700 }}>{t('common.trace.policiesFailed')}</div>
              {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
              {e.details.failedPolicies.map((fp: any, i: number) => (
                <div key={i} style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                  <strong>{policyLabel(t, fp.type)}</strong>: {fp.error}
                </div>
              ))}
            </div>
          )}
          {/* Per-policy winner table */}
          <div style={{ fontSize: '0.8rem', color: '#34d399', fontWeight: 700, letterSpacing: '0.04em', marginBottom: 2, marginTop: 16 }}>{t('common.trace.policyScores')}</div>
          {(e.details?.policies ?? []).length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
              {e.details.policies.map((p: any, i: number) => (
                <div key={i} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', padding: '6px 10px' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', marginBottom: p.scores?.length > 1 ? 4 : 0 }}>
                    <span style={{ fontSize: '0.875rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                      {policyLabel(t, p.type)}
                    </span>
                    <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t('common.trace.weight', { value: p.weight?.toFixed(2) })}</span>
                  </div>
                  {p.scores?.length === 0 && <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>{t('common.trace.noScore')}</div>}
                  {p.winner && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: p.scores?.length > 1 ? 4 : 0 }}>
                    <span style={{ fontSize: '0.85rem', color: '#fbbf24', fontWeight: 600 }}>★ {p.winner.model}</span>
                    <ScoreBar value={p.winner.point ?? p.winner.score} />
                  </div>
                )}
                {p.scores?.length > 1 && (
                  <div>
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>{t('common.trace.allScores')}</div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginTop: 4 }}>
                      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
                      {p.scores.map((s: any, j: number) => (
                        <div key={j} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                          <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', flex: '1 1 12ch', minWidth: 0 }}>{s.model}</span>
                          <ScoreBar value={s.point ?? s.score} />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ))}
            </div>
          ) : (
            <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)', padding: '8px 10px', background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }}>
              {(e.details?.failedPolicies ?? []).length > 0 ? t('common.trace.noPolicyScores') : t('common.trace.noPolicyData')}
            </div>
          )}
        </div>

      ) : isGuardrailTriggered ? (
        <div style={{ background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.35)', borderRadius: 'var(--radius-sm)', padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#ef4444', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
              {e.details?.target === 'request'
                ? (e.details?.block === true ? t('common.trace.requestGuardrailBlocked') : t('common.trace.requestGuardrailTriggered'))
                : (e.details?.block === true ? t('common.trace.responseGuardrailBlocked') : t('common.trace.responseGuardrailTriggered'))}
            </span>
            <span style={{ fontSize: '0.72rem', fontWeight: 600, color: '#fca5a5', background: 'rgba(239,68,68,0.12)', padding: '1px 7px', borderRadius: 99, border: '1px solid rgba(239,68,68,0.25)' }}>
              {ruleSide(t, e.details?.target) || String(e.details?.target ?? '—')}
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 8 }}>
            <div>
              <div style={{ fontSize: '0.65rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 2 }}>{t('common.trace.rule')}</div>
              <div style={{ fontSize: '0.82rem', color: '#fca5a5', fontWeight: 600 }}>{errorCodeLabel(t, localizeRuleText(t, String(e.details?.rule ?? '—')))}</div>
            </div>
            <div>
              <div style={{ fontSize: '0.65rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 2 }}>{t('common.trace.action')}</div>
              <div style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>{[e.details?.block && 'block', e.details?.log && 'log'].filter(Boolean).join('+') || '—'}</div>
            </div>
          </div>
          {e.details?.blockMessage && (
            <div style={{ fontSize: '0.8rem', color: '#fca5a5', fontStyle: 'italic', paddingTop: 4, borderTop: '1px solid rgba(239,68,68,0.2)' }}>
              {String(e.details.blockMessage)}
            </div>
          )}
        </div>

      ) : isGuardrailEvaluated ? (
        <div style={{ background: 'rgba(251,146,60,0.07)', border: '1px solid rgba(251,146,60,0.3)', borderRadius: 'var(--radius-sm)', padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#fb923c', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
            {t('common.trace.guardrailsEvaluated', { target: (ruleSide(t, e.details?.target) || String(e.details?.target ?? '')).toUpperCase() })}
            {Array.isArray(e.details?.rules) && (
              <span style={{ fontWeight: 500, marginLeft: 6, color: 'var(--text-muted)' }}>
                {t('common.trace.ruleCount', { count: e.details.rules.length })}
              </span>
            )}
          </span>
          {/* Every configured rule, including the ones that never ran: a rule that
              judged nothing is exactly what an operator looks for when a guardrail
              "did nothing". Score next to threshold says how close a pass was. */}
          {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
          {Array.isArray(e.details?.rules) && (e.details.rules as Array<any>).map((r, i) => {
            const isInjection = r.rule === 'injection';
            const side = ruleSide(t, r.target);
            const outcomeColor = r.outcome === 'passed' ? '#4ade80' : r.outcome === 'triggered' ? '#f87171' : 'var(--text-secondary)';
            const outcomeBg   = r.outcome === 'passed' ? 'rgba(74,222,128,0.12)' : r.outcome === 'triggered' ? 'rgba(248,113,113,0.12)' : 'rgba(148,163,184,0.10)';
            const outcomeBorder = r.outcome === 'passed' ? 'rgba(74,222,128,0.3)' : r.outcome === 'triggered' ? 'rgba(248,113,113,0.3)' : 'rgba(148,163,184,0.2)';
            // A rule that did not run is a warning, whatever the rule: the check did not happen (RLY-641).
            const skipped = r.outcome === 'skipped';
            const noteColor = skipped ? 'var(--warning-text)' : 'var(--text-muted)';
            const boxed = skipped || isInjection;
            return (
              <div key={i} style={{
                display: 'flex', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap',
                padding: boxed ? '5px 8px' : '3px 0',
                background: skipped ? 'var(--warning-bg)' : isInjection ? 'rgba(239,68,68,0.07)' : undefined,
                border: skipped ? '1px solid var(--warning-border)' : isInjection ? '1px solid rgba(239,68,68,0.25)' : undefined,
                borderRadius: boxed ? 'var(--radius-sm)' : undefined,
              }}>
                <span style={{ fontSize: '0.82rem', color: isInjection && !skipped ? '#fca5a5' : 'var(--text-primary)', fontWeight: isInjection ? 700 : 400, flex: '1 1 12ch', minWidth: 0 }}>
                  {skipped && <AlertTriangle size={13} aria-hidden style={{ color: 'var(--warning-text)', marginInlineEnd: 6, verticalAlign: '-2px' }} />}
                  {isInjection ? t('common.trace.promptInjection') : ruleHeading(t, String(r.rule))}
                </span>
                {side && <Pill text={side} color="#94a3b8" warning={skipped} />}
                {typeof r.scope === 'string' && <Pill text={guardrailScopeLabel(t, r.scope)} color="#94a3b8" warning={skipped} />}
                {r.injects === true && <Pill text={t('common.trace.injects')} color="#a78bfa" warning={skipped} />}
                {typeof r.score === 'number' && (
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <ScoreBar value={r.score} />
                    {typeof r.threshold === 'number' && (
                      <span style={{ fontSize: '0.68rem', color: noteColor, fontVariantNumeric: 'tabular-nums' }}>
                        / {r.threshold.toFixed(2)}
                      </span>
                    )}
                  </span>
                )}
                {typeof r.ms === 'number' && (
                  <span style={{ fontSize: '0.68rem', color: noteColor, fontVariantNumeric: 'tabular-nums' }}>{t('common.trace.ms', { value: r.ms })}</span>
                )}
                {skipped ? <Pill text={String(r.outcome)} warning /> : (
                  <span style={{ fontSize: '0.68rem', fontWeight: 700, color: outcomeColor, background: outcomeBg, border: `1px solid ${outcomeBorder}`, padding: '1px 7px', borderRadius: 99, whiteSpace: 'nowrap' }}>
                    {r.outcome}
                  </span>
                )}
                {r.reason && (
                  <span style={{ fontSize: '0.75rem', color: noteColor, fontFamily: 'monospace', width: '100%', marginTop: 1, overflowWrap: 'anywhere' }}>
                    {r.reason === 'no-text' ? t('common.trace.guardrailNoText') : localizeRuleText(t, String(r.reason))}
                  </span>
                )}
                {r.judgeRaw && (() => {
                  let parsed: unknown = null;
                  try { parsed = JSON.parse(r.judgeRaw); } catch { /* non-JSON raw */ }
                  return (
                    <div style={{ width: '100%', marginTop: 2 }}>
                      <TextBlock titleColor={noteColor} title={t('common.trace.judgeResponse')} text={parsed != null ? JSON.stringify(parsed, null, 2) : r.judgeRaw} style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', fontFamily: 'monospace', background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', padding: '6px 8px', margin: 0 }} />
                    </div>
                  );
                })()}
              </div>
            );
          })}
        </div>

      ) : isPiiScrubbed ? (
        <div style={{ background: 'rgba(249,115,22,0.08)', border: '1px solid rgba(249,115,22,0.35)', borderRadius: 'var(--radius-sm)', padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#f97316', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{t(e.details?.mode === 'reversible' ? 'common.trace.piiMasked' : 'common.trace.piiScrubbed')}</span>
          {Array.isArray(e.details?.entities) && e.details.entities.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {(e.details.entities as string[]).map((entity: string, i: number) => (
                <span key={i} style={{ fontSize: '0.72rem', fontWeight: 600, color: '#fdba74', background: 'rgba(249,115,22,0.12)', padding: '2px 8px', borderRadius: 99, border: '1px solid rgba(249,115,22,0.25)' }}>
                  {piiEntityName(t, entity)}
                </span>
              ))}
            </div>
          )}
        </div>

      ) : isPiiEvaluated ? (() => {
        // "0 redacted" only means something next to what was looked for: which
        // policies were active, which entity types they cover, how much text they saw.
        const counts = (e.details?.counts ?? {}) as Record<string, number>;
        const redacted = Array.isArray(e.details?.redacted) ? (e.details.redacted as string[]) : [];
        const entities = Array.isArray(e.details?.entities) ? (e.details.entities as string[]) : [];
        const policies = e.details?.policies as { configured?: number; active?: number } | undefined;
        return (
          <Box
            color={redacted.length > 0 ? '#f97316' : '#34d399'}
            title={t('common.trace.piiScanned', { target: (ruleSide(t, e.details?.target ?? e.panel) || String(e.details?.target ?? e.panel ?? '')).toUpperCase() })}
            badge={e.details?.mode ? <Pill text={String(e.details.mode)} color="#94a3b8" /> : undefined}
          >
            <Facts items={[
              ...(policies ? [[t('common.trace.policies'), `${policies.active ?? 0}/${policies.configured ?? 0}`] as [string, React.ReactNode]] : []),
              [t('common.trace.entityTypes'), entities.length],
              ...(e.details?.customPatterns ? [[t('common.trace.customPatterns'), String(e.details.customPatterns)] as [string, React.ReactNode]] : []),
              ...(e.details?.scanned != null ? [[t('common.trace.scanned'), String(e.details.scanned)] as [string, React.ReactNode]] : []),
              [t('common.trace.redacted'), redacted.length],
              ...(e.details?.ms != null ? [[t('common.trace.took'), t('common.trace.ms', { value: String(e.details.ms) })] as [string, React.ReactNode]] : []),
            ]} />
            {redacted.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {redacted.map((entity: string, i: number) => (
                  <span key={i} style={{ fontSize: '0.72rem', fontWeight: 600, color: '#fdba74', background: 'rgba(249,115,22,0.12)', padding: '2px 8px', borderRadius: 99, border: '1px solid rgba(249,115,22,0.25)' }}>
                    {piiEntityName(t, entity)}{counts[entity] != null ? ` ×${counts[entity]}` : ''}
                  </span>
                ))}
              </div>
            )}
            {entities.length > 0 && (
              <div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{t('common.trace.entityTypesScanned')}</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                  {entities.map((entity: string, i: number) => (
                    <span key={i} style={{ fontSize: '0.7rem', color: 'var(--text-muted)', background: 'var(--bg-surface)', border: '1px solid var(--border)', padding: '1px 7px', borderRadius: 99 }}>
                      {piiEntityName(t, entity)}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </Box>
        );
      })()

      : isGuardrailInjected ? (
        <Box color="#a78bfa" title={t('common.trace.guardrailInjection')} badge={<Pill text={ruleSide(t, e.details?.target ?? 'request') || String(e.details?.target ?? 'request')} color="#94a3b8" />}>
          <Facts items={[
            [t('common.trace.rules'), Array.isArray(e.details?.rules) ? e.details.rules.length : 0],
            [t('common.trace.chars'), String(e.details?.chars ?? 0)],
          ]} />
          {Array.isArray(e.details?.rules) && e.details.rules.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {/* Since 0.4.0 each rule is `{ index, rule }`; older traces stored a bare string. */}
              {(e.details.rules as Array<string | { rule?: unknown }>).map((r, i) => (
                <Pill key={i} text={ruleHeading(t, String(typeof r === 'object' && r !== null ? r.rule ?? '' : r))} color="#a78bfa" />
              ))}
            </div>
          )}
          {/* The injected text itself is captured only for routers that opted in. */}
          {e.content?.injection != null && (
            <TextBlock title={t('common.trace.injectedText')} text={String(e.content.injection)} style={{ ...preStyle, background: 'rgba(167,139,250,0.08)', border: '1px solid rgba(167,139,250,0.3)', color: '#c4b5fd' }} />
          )}
        </Box>

      ) : isOptimizerCache ? (
        <Box
          color={e.details?.mode === 'rewrite' ? '#fb923c' : '#38bdf8'}
          title={t('common.trace.optimizerCache.title')}
          badge={<Pill text={t(`common.trace.optimizerCache.mode.${e.details?.mode === 'rewrite' ? 'rewrite' : 'protected'}`)} color={e.details?.mode === 'rewrite' ? '#fb923c' : '#38bdf8'} />}
        >
          {e.details?.mode === 'rewrite' ? (
            <div className="call-config-warning" role="note">{t('common.trace.optimizerCache.mayBeLost')}</div>
          ) : (
            <Facts items={[
              [t('common.trace.optimizerCache.reused'), String(e.details?.reusedMessages ?? 0)],
              [t('common.trace.optimizerCache.fresh'), String(e.details?.newMessages ?? 0)],
            ]} />
          )}
        </Box>

      ) : isOptimizerStep ? (
        <Box
          color={OPTIMIZER_COLORS[String(e.details?.outcome)] ?? '#94a3b8'}
          title={t('common.trace.optimizer', { id: optimizerLabel(String(e.details?.id ?? '')) })}
          badge={<>
            <Pill text={traceWord(t, 'optimizerOutcome', e.details?.outcome)} color={OPTIMIZER_COLORS[String(e.details?.outcome)] ?? '#94a3b8'} />
            {e.details?.klass && <Pill text={classWord(t, e.details.klass)} color="#94a3b8" />}
          </>}
        >
          <Facts items={[
            ...(e.details?.tokensBefore != null
              ? [[t('common.trace.tokens'), `${String(e.details.tokensBefore)} → ${String(e.details.tokensAfter ?? e.details.tokensBefore)}`] as [string, React.ReactNode]]
              : []),
            ...(e.details?.saved != null ? [[t('common.trace.saved'), t('common.trace.tok', { value: String(e.details.saved) })] as [string, React.ReactNode]] : []),
            ...(e.details?.ms != null ? [[t('common.trace.took'), t('common.trace.ms', { value: String(e.details.ms) })] as [string, React.ReactNode]] : []),
            ...(e.details?.reason ? [[t('common.trace.reason'), traceWord(t, 'optimizerReason', e.details.reason)] as [string, React.ReactNode]] : []),
          ]} />
        </Box>

      ) : isCompactorCheck ? (
        <Box
          color={COMPACTOR_COLORS[String(e.details?.outcome)] ?? '#94a3b8'}
          title={t('common.trace.compactor.check')}
          badge={<Pill text={traceWord(t, 'compactorOutcome', e.details?.outcome)} color={COMPACTOR_COLORS[String(e.details?.outcome)] ?? '#94a3b8'} />}
        >
          <Facts items={[
            ...(e.details?.modelId ? [[t('common.trace.compactor.model'), String(e.details.modelId)] as [string, React.ReactNode]] : []),
            ...(e.details?.contextWindow != null ? [[t('common.trace.compactor.window'), String(e.details.contextWindow)] as [string, React.ReactNode]] : []),
            ...(e.details?.target != null ? [[t('common.trace.compactor.target'), String(e.details.target)] as [string, React.ReactNode]] : []),
            ...(e.details?.tokensBefore != null
              ? [[t('common.trace.tokens'), `${String(e.details.tokensBefore)} → ${String(e.details.tokensAfter ?? e.details.tokensBefore)}`] as [string, React.ReactNode]]
              : e.details?.estimatedTokens != null ? [[t('common.trace.compactor.estimated'), String(e.details.estimatedTokens)] as [string, React.ReactNode]] : []),
            ...(e.details?.thinkingStripped ? [[t('common.trace.compactor.thinkingStripped'), t('callConfig.trace.yes')] as [string, React.ReactNode]] : []),
            ...(e.details?.promptCache
              ? [[t('common.trace.optimizerCache.title'), t(`common.trace.optimizerCache.mode.${e.details.promptCache === 'rewrite' ? 'rewrite' : 'protected'}`)] as [string, React.ReactNode]]
              : []),
            ...(e.details?.triggerTokens != null ? [[t('common.trace.compactor.triggerTokens'), String(e.details.triggerTokens)] as [string, React.ReactNode]] : []),
            ...(e.details?.reusedMessages ? [[t('common.trace.optimizerCache.reused'), String(e.details.reusedMessages)] as [string, React.ReactNode]] : []),
            ...(e.details?.cacheRewrite ? [[t('common.trace.compactor.cacheRewrite'), t('callConfig.trace.yes')] as [string, React.ReactNode]] : []),
            ...(e.details?.reason ? [[t('common.trace.reason'), traceWord(t, 'compactorReason', e.details.reason)] as [string, React.ReactNode]] : []),
          ]} />
          {e.details?.summary && (
            <Facts items={[
              [t('common.trace.compactor.summaryModel'), String(e.details.summary.modelId ?? '—')],
              ...(e.details.summary.costUsd != null ? [[t('common.trace.compactor.summaryCost'), `$${Number(e.details.summary.costUsd).toFixed(6)}`] as [string, React.ReactNode]] : []),
              ...(e.details.summary.cached ? [[t('common.trace.compactor.cached'), t('callConfig.trace.yes')] as [string, React.ReactNode]] : []),
            ]} />
          )}
        </Box>

      ) : isCompactorStep ? (
        <Box
          color={COMPACTOR_COLORS[String(e.details?.outcome)] ?? '#94a3b8'}
          title={t('common.trace.compactor.step', { id: policyWord(t, String(e.details?.id ?? '')) })}
          badge={<Pill text={traceWord(t, 'compactorOutcome', e.details?.outcome)} color={COMPACTOR_COLORS[String(e.details?.outcome)] ?? '#94a3b8'} />}
        >
          <Facts items={[
            ...(e.details?.tokensBefore != null
              ? [[t('common.trace.tokens'), `${String(e.details.tokensBefore)} → ${String(e.details.tokensAfter ?? e.details.tokensBefore)}`] as [string, React.ReactNode]]
              : []),
            ...(e.details?.cached ? [[t('common.trace.compactor.cached'), t('callConfig.trace.yes')] as [string, React.ReactNode]] : []),
            ...(e.details?.reason ? [[t('common.trace.reason'), traceWord(t, 'compactorReason', e.details.reason)] as [string, React.ReactNode]] : []),
          ]} />
        </Box>

      ) : isRewrite ? (
        <Box
          color={REWRITE_COLORS[e.message.slice('rewrite:'.length)] ?? '#94a3b8'}
          title={t('common.trace.rewrite.title')}
          badge={<Pill text={e.message.slice('rewrite:'.length)} color={REWRITE_COLORS[e.message.slice('rewrite:'.length)] ?? '#94a3b8'} />}
        >
          <Facts items={[
            ...(e.details?.modelId ? [[t('common.trace.rewrite.model'), String(e.details.modelId)] as [string, React.ReactNode]] : []),
            [t('common.trace.rewrite.version'), String(e.details?.version ?? '')],
            ...(e.details?.reason ? [[t('common.trace.reason'), traceWord(t, 'rewriteReason', e.details.reason)] as [string, React.ReactNode]] : []),
            ...(e.details?.inputTokens != null ? [[t('common.trace.tokens'), `${String(e.details.inputTokens)} → ${String(e.details.outputTokens ?? 0)}`] as [string, React.ReactNode]] : []),
            ...(e.details?.costUsd != null ? [[t('common.trace.rewrite.cost'), `$${Number(e.details.costUsd).toFixed(6)}`] as [string, React.ReactNode]] : []),
            ...(e.details?.latencyMs != null ? [[t('common.trace.took'), t('common.trace.ms', { value: String(e.details.latencyMs) })] as [string, React.ReactNode]] : []),
            [t('common.trace.rewrite.verification'), t('common.trace.rewrite.unavailable')],
          ]} />
        </Box>

      ) : isBudgetChecked ? (
        <Box
          color={e.details?.allowed === false ? '#ef4444' : '#4ade80'}
          title={e.details?.allowed === false ? t('common.trace.budgetBlocked') : t('common.trace.budgetOk')}
          badge={<Pill text={String(e.details?.model ?? '—')} color={e.details?.allowed === false ? '#ef4444' : '#4ade80'} />}
        >
          {e.details?.ms != null && <Facts items={[[t('common.trace.took'), t('common.trace.ms', { value: String(e.details.ms) })]]} />}
          <ViolatedLimits violated={e.details?.violated} />
        </Box>

      ) : isCallConfig && e.details?.inactive ? (
        <Box
          color="#8b5cf6"
          title={t('callConfig.trace.title')}
          badge={<Pill text={t(`callConfig.trace.source.${e.details?.source === 'profile' ? 'profile' : 'router'}`)} color="#94a3b8" />}
        >
          <div className="call-config-warning" role="note" data-testid="call-config-trace-inactive">{t(`callConfig.trace.inactive.${String(e.details.inactive)}`)}</div>
        </Box>
      ) : isCallConfig ? (
        <Box
          color="#8b5cf6"
          title={t('callConfig.trace.title')}
          badge={<>
            <Pill text={`${t('callConfig.trace.tier')} ${String(e.details?.tier ?? '—')}`} color="#8b5cf6" />
            <Pill text={t(`callConfig.trace.source.${e.details?.source === 'profile' ? 'profile' : 'router'}`)} color="#94a3b8" />
          </>}
        >
          <Facts items={[
            [t('callConfig.trace.inputTokens'), String(e.details?.signals?.estimatedInputTokens ?? '—')],
            [t('callConfig.trace.tools'), e.details?.signals?.hasTools ? t('callConfig.trace.yes') : t('callConfig.trace.no')],
            [t('callConfig.trace.messages'), String(e.details?.signals?.messageCount ?? '—')],
            [t('callConfig.trace.thresholds'), `${String(e.details?.thresholds?.mediumFromTokens ?? '—')} / ${String(e.details?.thresholds?.highFromTokens ?? '—')}`],
            ...(e.details?.signals?.requestedOutputTokens !== undefined
              ? [[t('callConfig.trace.outputTokens'), String(e.details.signals.requestedOutputTokens)] as [string, string]] : []),
            ...(e.details?.thresholds?.mediumFromOutputTokens !== undefined || e.details?.thresholds?.highFromOutputTokens !== undefined
              ? [[t('callConfig.trace.outputThresholds'), `${String(e.details.thresholds.mediumFromOutputTokens ?? '—')} / ${String(e.details.thresholds.highFromOutputTokens ?? '—')}`] as [string, string]] : []),
            ...(e.details?.effortReason
              ? [[t('callConfig.trace.fixedEffort'), t(`callConfig.effortReason.${String(e.details.effortReason)}`, { defaultValue: t('callConfig.effortReason.unknown') })] as [string, string]] : []),
          ]} />
          {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
          {(e.details?.policies as any[] | undefined)?.map((p: any, i: number) => (
            <div key={`p${i}`} data-testid="call-config-trace-policy" style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', fontSize: '0.8rem' }}>
              <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{t(`callConfig.policies.type.${String(p.type)}`)}</span>
              <span style={{ color: p.status === 'ok' ? 'var(--text-primary)' : p.status === 'skipped' ? 'var(--text-muted)' : 'var(--danger-text, #ef4444)' }}>
                {p.status === 'ok' ? t(`callConfig.tier.${String(p.tier)}`) : t(`callConfig.trace.policyStatus.${String(p.status)}`)}
              </span>
              <span style={{ color: 'var(--text-muted)' }}>{t('callConfig.trace.policyWeight', { weight: p.weight })}{p.mode === 'values' ? ` · ${t('callConfig.trace.modeValues')}` : ''}{p.model ? ` · ${String(p.model)}` : ''}{p.latencyMs ? ` · ${String(p.latencyMs)} ms` : ''}{typeof p.costUsd === 'number' ? ` · $${p.costUsd.toFixed(5)}` : ''}</span>
              {p.mode === 'values' && p.status === 'ok' && (
                <span data-testid="call-config-trace-proposal">
                  <span style={{ color: 'var(--text-muted)' }}>{t('callConfig.trace.proposal')}:</span>{' '}
                  <span style={{ color: 'var(--text-primary)' }}><CallSettingsText settings={p.proposed ?? {}} /></span>
                  {Object.keys(p.adjusted ?? {}).length > 0 && (
                    <span style={{ color: 'var(--text-muted)' }}>
                      {' '}({Object.entries(p.adjusted as Record<string, string>).map(([k, v]) => `${t(`callConfig.setting.${k}`)} ${t(`callConfig.trace.adjusted.${v}`)}`).join(', ')})
                    </span>
                  )}
                </span>
              )}
              {p.error && p.status !== 'skipped' && <span style={{ color: 'var(--text-muted)' }}>{String(p.error)}</span>}
              {Array.isArray(p.attempts) && p.attempts.length > 1 && (
                <div data-testid="call-config-trace-attempts" style={{ flexBasis: '100%', color: 'var(--text-muted)' }}>
                  {t('callConfig.trace.attempts')}: {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
                  {p.attempts.map((a: any) => `${String(a.model)} (${t(`callConfig.trace.attemptStatus.${String(a.status)}`)}${a.reason ? `: ${String(a.reason)}` : ''})`).join(' → ')}
                </div>
              )}
            </div>
          ))}
          {e.details?.fallback && <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{t('callConfig.trace.fallback')}</div>}
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }} data-testid="call-config-trace-desired">
            {t(e.details?.valuesCombined ? 'callConfig.trace.valuesCombined' : 'callConfig.trace.desired')} <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}><CallSettingsText settings={e.details?.desired ?? {}} /></span>
          </div>
          {(e.details?.warnings as string[] | undefined)?.map(w => (
            <div key={w} className="call-config-warning" role="note" data-testid="call-config-trace-warning">{t(`callConfig.trace.warning.${w}`)}</div>
          ))}
          {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
          {(e.details?.perModel as any[] | undefined)?.map((m: any, i: number) => (
            <div key={i} style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', padding: '4px 10px', fontSize: '0.8rem' }}>
              <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{String(m.model)}</span>
              <CallSettingsText settings={m.applied ?? {}} />
              <CallSkippedText skipped={m.skipped} />
            </div>
          ))}
        </Box>

      ) : isQuotaReserve ? (
        <Box color="#8b5cf6" title={policyLabel(t, 'quota-reserve')}>
          {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
          {(Array.isArray(e.details?.routing) ? e.details.routing as any[] : []).map((r, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', padding: '4px 10px', fontSize: '0.78rem' }}>
              <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{String(r.model)}</span>
              {r.quota_source == null ? (
                <span style={{ color: 'var(--text-muted)' }}>{t('common.trace.quota.noData')}</span>
              ) : (
                <>
                  <Pill text={r.demoted ? t('common.trace.quota.demoted') : t('common.trace.quota.kept')} color={r.demoted ? '#f59e0b' : '#4ade80'} />
                  {r.priority === true && <Pill text={t('common.trace.quota.priority')} color="#0d9488" />}
                  {r.stale === true && <Pill text={t('common.trace.quota.stale')} color="#f59e0b" />}
                  <Facts items={[
                    [t('common.trace.quota.source'), t(`common.trace.quota.source${String(r.quota_source).charAt(0).toUpperCase()}${String(r.quota_source).slice(1)}`, { defaultValue: String(r.quota_source) })],
                    [t('common.trace.quota.window'), quotaWindowLabel(t, String(r.window))],
                    [t('common.trace.quota.remaining'), `${r.remainingPercent} %`],
                    [t('common.trace.quota.reserve'), `${r.reservePercent} %`],
                    ...(r.demoted
                      ? [[t('common.trace.quota.extraCost'), r.extraCostPerMillion == null ? t('common.trace.quota.priceUnknown') : `${r.extraCostPerMillion} USD`] as [string, string]]
                      : []),
                  ]} />
                </>
              )}
            </div>
          ))}
        </Box>

      ) : isQuotaThrottle ? (
        <Box color="#8b5cf6" title={policyLabel(t, 'quota-throttle')}>
          {/* The policy never votes: every candidate is `unscored`, with the reason and the numbers in `detail` (ROUT-1373). */}
          {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
          {(Array.isArray(e.details?.unscored) ? e.details.unscored as any[] : []).map((u, i) => {
            const d = (u.detail ?? {}) as Record<string, unknown>;
            const judged = d.grant !== undefined;
            const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
            const share = (v: unknown) => { const n = num(v); return n === undefined ? undefined : `${Math.round(n * 100)} %`; };
            const used = num(d.used), cap = num(d.cap), rate = num(d.rate_ratio), left = num(d.hours_left);
            const word = (key: string) => t(`common.trace.quotaThrottle.${key}`);
            const facts: [string, string][] = [];
            if (typeof d.quota_source === 'string') facts.push([t('common.trace.quota.source'), t(`common.trace.quota.source${d.quota_source.charAt(0).toUpperCase()}${d.quota_source.slice(1)}`, { defaultValue: d.quota_source })]);
            if (typeof d.window === 'string') facts.push([t('common.trace.quota.window'), quotaWindowLabel(t, d.window)]);
            if (used !== undefined) facts.push([word('used'), `${Math.round(used * 10) / 10} %`]);
            if (cap !== undefined) facts.push([word('cap'), `${Math.round(cap * 10) / 10} %`]);
            if (share(d.ratio)) facts.push([word('level'), share(d.ratio)!]);
            if (share(d.grant)) facts.push([word('share'), share(d.grant)!]);
            if (rate !== undefined) facts.push([word('pace'), t('common.trace.quotaThrottle.paceValue', { value: Math.round(rate * 100) / 100 })]);
            if (left !== undefined) facts.push([word('hoursLeft'), t('common.trace.quotaThrottle.hours', { value: Math.round(left * 10) / 10 })]);
            return (
              <div key={i} data-testid="quota-throttle-row" style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', padding: '4px 10px', fontSize: '0.78rem' }}>
                <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{String(u.model)}</span>
                {judged ? (
                  <>
                    <Pill text={d.admitted === false ? t('common.trace.quota.demoted') : t('common.trace.quota.kept')} color={d.admitted === false ? '#f59e0b' : '#4ade80'} />
                    {d.held === true && <Pill text={word('held')} color="#94a3b8" />}
                    {d.stale === true && <Pill text={t('common.trace.quota.stale')} color="#f59e0b" />}
                    {d.config_invalid === true && <Pill text={word('invalid')} color="#f59e0b" />}
                    <Facts items={facts} />
                  </>
                ) : (
                  <span style={{ color: 'var(--text-muted)' }}>{t(`common.trace.policyDetail.reason.${String(u.reason)}`, { defaultValue: String(u.reason) })}</span>
                )}
              </div>
            );
          })}
        </Box>

      ) : isAuxiliaryRule ? (
        <AuxiliaryRuleBox message={e.message} d={e.details} />
      ) : cacheAffinity !== null ? (
        <Box color="#8b5cf6" title={policyLabel(t, 'inertia')}>
          <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }} data-testid="trace-cache-affinity">{cacheAffinity}</div>
        </Box>
      ) : toolLoop !== null ? (
        <Box color="#8b5cf6" title={t('routers.general.form.keepModelInToolLoop')}>
          <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }} data-testid="trace-tool-loop">{toolLoop}</div>
          {e.details?.task && <Facts items={[[t('common.trace.toolLoop.task'), String(e.details.task)]]} />}
        </Box>
      ) : isCompat ? (
        <Box color="#f59e0b" title={t(`common.trace.compat.${isEffortAdjusted ? 'effort.title' : isHideSkipped ? 'hideSkipped' : isPassback ? 'passback.title' : isReasoningRemoved ? 'removed.title' : 'title'}`)}>
          {isEffortAdjusted ? (
            <Facts items={[
              ...(e.details?.modelId ? [[t('common.trace.model'), String(e.details.modelId)] as [string, string]] : []),
              [t('common.trace.compat.effort.requested'), e.details?.requested != null ? String(e.details.requested) : t('common.trace.compat.effort.none')],
              [t('common.trace.compat.effort.sent'), e.details?.sent != null ? String(e.details.sent) : t('common.trace.compat.effort.removed')],
            ]} />
          ) : isPassback ? (
            <Facts items={[
              ...(e.details?.modelId ? [[t('common.trace.model'), String(e.details.modelId)] as [string, string]] : []),
              [t('common.trace.compat.passback.turns'), String(e.details?.turns ?? '')],
              [t('common.trace.compat.passback.source'), t(`common.trace.compat.passback.from.${String(e.details?.source)}`, { defaultValue: String(e.details?.source ?? '') })],
            ]} />
          ) : (
            e.details?.modelId && <Facts items={[[t('common.trace.model'), String(e.details.modelId)]]} />
          )}
          {!isPassback && (
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
              {t(`common.trace.compat.${isEffortAdjusted ? 'effortReason' : isReasoningRemoved ? 'removed.reason' : 'reason'}.${String(e.details?.reason)}`, { defaultValue: String(e.details?.reason ?? '') })}
            </div>
          )}
        </Box>

      ) : isAuxiliary ? (
        <Box color="#8b5cf6" title={t('common.trace.auxiliary.title')} badge={<Pill text={t(`usage.auxiliary.kinds.${String(e.details?.kind)}`)} color="#8b5cf6" />}>
          <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }} data-testid="trace-auxiliary">
            {t(`common.trace.auxiliary.${e.details?.via === 'header' ? 'byHeader' : 'bySignature'}`)}
          </div>
        </Box>

      ) : isAuxiliaryAbstention ? (
        <Box color="#8b5cf6" title={policyLabel(t, 'semantic-intent')}>
          <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }} data-testid="trace-auxiliary-abstained">
            {t('common.trace.auxiliary.semanticSkipped')}
          </div>
        </Box>

      ) : isFallback ? (
        <FallbackBox details={e.details} />

      ) : isDemotes ? (
        <Box color="#f59e0b" title={t('common.trace.quota.demotesTitle')}>
          {Object.entries((e.details?.demoted ?? {}) as Record<string, string[]>).map(([model, by]) => (
            <div key={model} style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', fontSize: '0.78rem' }}>
              <Pill text={model} color="#f59e0b" />
              <span style={{ color: 'var(--text-muted)' }}>{t('common.trace.quota.demotesBy')} {by.map(p => (p === 'resilience' ? t('models.page.health.columns.circuit') : p === 'quota-last-resort' ? t('common.trace.quota.lastResortLabel') : policyLabel(t, p))).join(', ')}</span>
            </div>
          ))}
        </Box>

      ) : isResilienceBlocked ? (
        <Box color="#f59e0b" title={t('resilience.trace.blockedTitle')} badge={<Pill text={String(e.details?.modelId ?? '—')} color="#f59e0b" />}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 8, fontSize: '0.78rem' }}>
            <span style={{ color: 'var(--text-muted)' }}>{t('resilience.trace.level')}</span>
            <Pill text={t(`resilience.trace.levels.${String(e.details?.level)}`)} color="#94a3b8" />
            {typeof e.details?.until === 'number' && (
              <span style={{ color: 'var(--text-muted)' }}>{t('resilience.trace.until')} <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{new Date(e.details.until).toLocaleTimeString()}</span></span>
            )}
            <LimitPills limit={e.details?.limit as { reason?: string; window?: string; origin?: string } | undefined} />
          </div>
        </Box>

      ) : isResilienceExcluded ? (
        <Box color="#f59e0b" title={t('resilience.trace.excludedTitle')}>
          {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
          {Array.isArray(e.details?.excluded) && (e.details.excluded as any[]).map((x: any, i: number) => (
            <div key={i} style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', fontSize: '0.78rem' }}>
              <Pill text={String(x.modelId)} color="#f59e0b" />
              <Pill text={t(`resilience.trace.levels.${String(x.level)}`)} color="#94a3b8" />
              {typeof x.until === 'number' && (
                <span style={{ color: 'var(--text-muted)' }}>{t('resilience.trace.until')} {new Date(x.until).toLocaleTimeString()}</span>
              )}
              <LimitPills limit={x.limit} />
            </div>
          ))}
        </Box>

      ) : isResilienceExhausted ? (
        <Box color="#ef4444" title={t('resilience.trace.exhaustedTitle')}>
          {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- trace details are untyped */}
          {Array.isArray(e.details?.paused) && (e.details.paused as any[]).map((p: any, i: number) => (
            <div key={i} style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', fontSize: '0.78rem' }}>
              <Pill text={String(p.connection)} color="#ef4444" />
              <Pill text={String(p.modelId)} color="#94a3b8" />
              {typeof p.until === 'number' && (
                <span style={{ color: 'var(--text-muted)' }}>{t('resilience.trace.resetsAt')} <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{new Date(p.until).toLocaleString()}</span></span>
              )}
              <LimitPills limit={{ window: p.window, origin: p.origin }} />
            </div>
          ))}
          {typeof e.details?.retryAfter === 'number' && (
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{t('resilience.trace.retryAfter', { seconds: String(e.details.retryAfter) })}</div>
          )}
          {typeof e.details?.message === 'string' && (
            <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t('resilience.trace.clientMessage')}: <span className="mono">{e.details.message}</span></div>
          )}
        </Box>

      ) : isPromotionGuard ? (
        <PromotionGuardBox details={e.details as unknown as PromotionGuardTrace} />

      ) : isQuotaModel ? (
        <Box color="#f59e0b" title={t('common.trace.quota.lastResortTitle')}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', fontSize: '0.78rem' }}>
            <Pill text={String(e.details?.model ?? '')} color="#f59e0b" />
            <span style={{ color: 'var(--text-muted)' }}>{t('common.trace.quota.lastResortBy', { reason: t(`common.trace.quota.reason.${String(e.details?.reason ?? '')}`) })}</span>
          </div>
        </Box>

      ) : isQuotaSelected ? (
        <Box color="#f59e0b" title={t('common.trace.quota.chosenTitle')}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', fontSize: '0.78rem' }}>
            <Pill text={String(e.details?.model ?? '')} color="#f59e0b" />
            <span style={{ color: 'var(--text-muted)' }}>{t('common.trace.quota.lastResortBy', { reason: t(`common.trace.quota.reason.${String(e.details?.reason ?? '')}`) })}</span>
          </div>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{t('common.trace.quota.chosenBecause', { cause: t(`common.trace.quota.cause.${String(e.details?.cause ?? '')}`) })}</div>
        </Box>

      ) : isPrivacyRouter ? (
        <Box color="#0d9488" title={t('privacy.trace.routerTitle')}>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
            {t('privacy.trace.required')} <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{privacyRequirementsText(t, e.details?.requirements)}</span>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{t('privacy.trace.eligible')}</span>
            {Array.isArray(e.details?.eligible) && e.details.eligible.length > 0
              ? (e.details.eligible as string[]).map(m => <Pill key={m} text={m} color="#4ade80" />)
              : <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{t('privacy.trace.none')}</span>}
          </div>
          {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
          {Array.isArray(e.details?.excluded) && (e.details.excluded as any[]).map((x: any, i: number) => (
            <div key={i} style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', fontSize: '0.78rem' }}>
              <Pill text={String(x.model)} color="#ef4444" />
              <span style={{ color: 'var(--text-muted)' }}>{(Array.isArray(x.reasons) ? x.reasons : []).map((r: string) => t(`privacy.reason.${r}`)).join(', ')}</span>
            </div>
          ))}
        </Box>

      ) : isPrivacyChecked || isPrivacyBlocked ? (
        <Box
          color={isPrivacyBlocked || e.details?.eligible === false ? '#ef4444' : '#0d9488'}
          title={t(isPrivacyBlocked ? 'privacy.trace.blockedTitle' : 'privacy.trace.checkedTitle')}
          badge={<>
            <Pill text={String((isPrivacyBlocked ? e.details?.modelId : e.details?.model) ?? '—')} color={isPrivacyBlocked || e.details?.eligible === false ? '#ef4444' : '#4ade80'} />
            {isPrivacyChecked && <Pill text={t(e.details?.eligible ? 'privacy.eligibility.eligible' : 'privacy.eligibility.excluded')} color={e.details?.eligible ? '#4ade80' : '#ef4444'} />}
            {isPrivacyBlocked && e.details?.callType && <Pill text={String(e.details.callType)} color="#94a3b8" />}
          </>}
        >
          {Array.isArray(e.details?.reasons) && e.details.reasons.length > 0 && (
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
              {(e.details.reasons as string[]).map(r => t(`privacy.reason.${r}`)).join(', ')}
            </div>
          )}
        </Box>

      ) : isPolicyResult ? (
        <Box
          color="#34d399"
          title={policyLabel(t, String(e.details?.type ?? e.message.slice('policy:result:'.length)))}
          badge={e.details?.weight != null ? <Pill text={t('common.trace.weight', { value: Number(e.details.weight).toFixed(2) })} color="#94a3b8" /> : undefined}
        >
          {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
          {(e.details.routing as any[]).map((r: any, i: number) => (
            <div key={i} data-testid="policy-result-row" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', flex: '1 1 12ch', minWidth: 0 }}>{r.model}</span>
                {r.priceUnknown === true && <Pill text={t('common.trace.policyDetail.priceUnknown')} color="#94a3b8" />}
                <ScoreBar value={r.point} />
              </div>
              <PolicyDetailFacts detail={{ ...Object.fromEntries(Object.entries(r).filter(([k]) => !POLICY_ROW_OWN.has(k))), ...(r.detail ?? {}) }} />
            </div>
          ))}
          {Array.isArray(e.details?.unscored) && e.details.unscored.length > 0 && (
            <div data-testid="policy-result-unscored" style={{ display: 'flex', flexDirection: 'column', gap: 2, borderTop: '1px solid var(--border)', paddingTop: 4 }}>
              <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontWeight: 600 }}>{t('common.trace.policyDetail.unscored')}</span>
              {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */}
              {(e.details.unscored as any[]).map((u: any, i: number) => (
                <div key={i} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                  <span style={{ flex: '1 1 12ch', minWidth: 0 }}>{u.model}</span>
                  {/* ROUT-995: the decision policy's abstention codes have their own texts (decisionPolicy.reason). */}
                  <span>{e.message === 'policy:result:decision'
                    ? t(`common.trace.decisionPolicy.reason.${String(u.reason)}`, { defaultValue: String(u.reason) })
                    : t(`common.trace.policyDetail.reason.${String(u.reason)}`, { defaultValue: String(u.reason) })}</span>
                </div>
              ))}
            </div>
          )}
          {(Array.isArray(e.details?.excludes) || Array.isArray(e.details?.demotes)) && (
            <DetailFacts data={{ excludes: e.details.excludes?.join(', '), demotes: e.details.demotes?.join(', ') }} />
          )}
        </Box>

      ) : isDecisionPolicy ? (() => {
        // The decision policy's own verdict (ROUT-896): the model, confidence against threshold, the intent it saw and the
        // reason it abstained in words. The per-candidate scores are the policy:result:decision rows above.
        const d = e.details ?? {};
        const abstained = d.abstained === true;
        const color = abstained ? '#94a3b8' : '#a78bfa';
        const intents: Array<{ intent: string; probability: number }> = Array.isArray(d.intents) ? d.intents : [];
        const attempts: unknown[] = Array.isArray(d.attempts) ? d.attempts : [];
        return (
          <Box color={color} title={t('common.routingPolicies.labels.decision')} badge={abstained ? undefined : <Pill text={t(d.mode === 'intents' ? 'common.routingPolicies.settings.modeIntents' : 'common.routingPolicies.settings.modeModels')} color={color} />}>
            <Facts items={[
              ...(abstained ? [[t('common.trace.decisionPolicy.abstained'), <span data-testid="trace-decision-policy-reason">{t(`common.trace.decisionPolicy.reason.${String(d.reason ?? 'unavailable')}`, { defaultValue: String(d.message ?? '') })}</span>] as [string, React.ReactNode]] : []),
              ...(d.model ? [[t('common.trace.model'), String(d.model)] as [string, React.ReactNode]] : []),
              ...(d.confidence != null ? [[t('common.trace.decisionPolicy.confidence'), `${PCT(d.confidence)} / ${PCT(d.minConfidence)}`] as [string, React.ReactNode]] : []),
              ...(d.intent ? [[t('common.trace.decisionPolicy.intent'), String(d.intent)] as [string, React.ReactNode]] : []),
              ...(Array.isArray(d.kept) ? [[t('common.trace.decisionPolicy.kept'), d.kept.join(', ')] as [string, React.ReactNode]] : []),
              ...(d.latencyMs != null ? [[t('usage.record.fields.latency'), t('common.trace.ms', { value: String(d.latencyMs) })] as [string, React.ReactNode]] : []),
            ]} />
            {intents.length > 0 && (
              <Facts items={intents.map(x => [x.intent, PCT(x.probability)] as [string, React.ReactNode])} />
            )}
            {attempts.length > 0 && (
              <div data-testid="trace-decision-policy-attempts" style={{ color: 'var(--text-muted)', marginTop: 2, fontSize: '0.78rem' }}>
                {attempts.map((a) => decisionAttemptText(t, a)).join(' → ')}
              </div>
            )}
          </Box>
        );
      })() : isLlmPolicy ? (() => {
        // The AI routing policy's verdict (ROUT-1120): which model decided (main or reserve N) and every model tried,
        // with the same words as the decision policy. The raw llm-policy:skip / error / fallback rows are left out by TraceLog.
        const d = e.details ?? {};
        const failed = e.message === 'llm-policy:unavailable';
        const color = failed ? '#ef4444' : '#a78bfa';
        const attempts: unknown[] = Array.isArray(d.attempts) ? d.attempts : [];
        const reserve = typeof d.reserve === 'number' ? d.reserve : 0;
        return (
          <Box color={color} title={t('common.routingPolicies.labels.llm')} badge={<Pill text={t(`callConfig.trace.attemptStatus.${failed ? 'failed' : 'ok'}`)} color={color} />}>
            {!failed && (
              <Facts items={[
                ...(d.model ? [[t('common.trace.model'), String(d.model)] as [string, React.ReactNode]] : []),
                [t('common.trace.llmPolicy.decidedBy'), reserve > 0 ? t('common.modelFallback.reserveLabel', { n: reserve }) : t('common.modelFallback.primary')] as [string, React.ReactNode],
              ]} />
            )}
            {failed && (
              <div data-testid="trace-llm-policy-failed" style={{ fontSize: '0.78rem', color: 'var(--danger)' }}>{t('common.trace.llmPolicy.unavailable')}</div>
            )}
            {attempts.length > 0 && (
              <div data-testid="trace-llm-policy-attempts" style={{ color: 'var(--text-muted)', marginTop: 2, fontSize: '0.78rem' }}>
                {attempts.map((a) => decisionAttemptText(t, a)).join(' → ')}
              </div>
            )}
          </Box>
        );
      })() : isDecisionCall ? (() => {
        // One call to a decision model (ROUT-299): the same words as the recap's "Models tried" line, never the raw runtime error.
        const failed = e.message === 'decision:error';
        const color = failed ? '#ef4444' : '#a78bfa';
        const status = failed ? (e.details?.timedOut || e.details?.code === 'timeout' ? 'timeout' : 'failed') : 'ok';
        const code = e.details?.code ?? (status === 'timeout' ? 'timeout' : undefined);
        return (
          <Box color={color} title={t('common.trace.decisionCall')} badge={<Pill text={t(`callConfig.trace.attemptStatus.${status}`)} color={color} />}>
            <Facts items={[
              ...(e.details?.model ? [[t('common.trace.model'), String(e.details.model)] as [string, React.ReactNode]] : []),
              ...(e.details?.purpose ? [[t('usage.summary.routingCalls.purpose'), routingPurposeLabel(t, String(e.details.purpose))] as [string, React.ReactNode]] : []),
              ...(e.details?.latencyMs != null ? [[t('usage.record.fields.latency'), t('common.trace.ms', { value: String(e.details.latencyMs) })] as [string, React.ReactNode]] : []),
              ...(e.details?.inputTokens != null ? [[t('usage.record.fields.inputTokens'), String(e.details.inputTokens)] as [string, React.ReactNode]] : []),
              ...(e.details?.outputTokens != null ? [[t('usage.record.fields.outputTokens'), String(e.details.outputTokens)] as [string, React.ReactNode]] : []),
              // Routing cost, never the client's spend (ROUT-246). Null = price not tracked: a dash, not a missing row.
              ...('totalCostUsd' in (e.details ?? {}) ? [[t('usage.record.fields.costUsd'), <CostValue usd={e.details?.totalCostUsd as number | null} billing={e.details?.billing === 'subscription' ? 'subscription' : undefined} />] as [string, React.ReactNode]] : []),
            ]} />
            {/* The badge already says "too slow"; any other failure gets its cause in words. */}
            {failed && status !== 'timeout' && e.details?.error && (
              <div data-testid="trace-decision-error" style={{ fontSize: '0.78rem', color: 'var(--danger)' }}>{decisionCauseText(t, code, e.details.error)}</div>
            )}
            {/* An error the provider answered with: its own words are what the operator needs to fix a key or a quota. */}
            {failed && code === 'upstream_error' && e.details?.error && (
              <Facts items={[[t('common.trace.providerError'), <span style={{ fontFamily: 'monospace' }}>{String(e.details.error)}</span>]]} />
            )}
          </Box>
        );
      })() : isEgressSent ? (
        <Box
          color={e.details?.error ? '#ef4444' : '#0ea5e9'}
          title={t('common.trace.egressSent')}
          badge={<>
            <Pill text={String(e.details?.kind ?? '')} color={e.details?.error ? '#ef4444' : '#0ea5e9'} />
            {e.details?.protocol && <Pill text={String(e.details.protocol)} color="#94a3b8" />}
          </>}
        >
          <Facts items={[
            ...(e.details?.status != null ? [[t('common.trace.status'), String(e.details.status)] as [string, React.ReactNode]] : []),
            ...(e.details?.encoding ? [[t('common.trace.encoding'), String(e.details.encoding)] as [string, React.ReactNode]] : []),
            ...(e.details?.frames != null ? [[t('common.trace.frames'), String(e.details.frames)] as [string, React.ReactNode]] : []),
            ...(e.details?.bytes != null ? [[t('common.trace.bytes'), String(e.details.bytes)] as [string, React.ReactNode]] : []),
          ]} />
          {e.details?.error && (
            <div style={{ fontSize: '0.78rem', color: 'var(--danger)', fontFamily: 'monospace' }}>{String(e.details.error)}</div>
          )}
        </Box>

      ) : isContentSnapshot ? (
        hasContent ? <CapturedContent content={e.content!} details={e.details} /> : rawDetails

      ) : (
        <>
          {rawDetails}
          {hasContent && <CapturedContent content={e.content!} />}
        </>
      )}
    </div>
  );
}
