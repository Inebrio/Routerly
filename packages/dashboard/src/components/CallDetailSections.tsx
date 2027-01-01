/**
 * The sections of a call detail (ROUT-1298), under the summary: Request, Router decision, Provider call, Optimizations,
 * Cost and Technical data, each titled with the question it answers. Everything is read from `summary` (computed by the
 * service, ROUT-1103), the usage record and the stored recap of its trace; nothing is computed here. A figure the
 * service could not know says why, in words (`Unavailable`), never "—" and never 0. Each figure sits in one place only
 * and is wrapped in `Metric`, so the tests can count a quantity once and tie it to its label.
 */
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { requestTypeLabel, uncachedInputTokens } from '@routerly/shared';
import type { CallSettings, CallSummary, RoutingMemoryStat } from '@routerly/shared';
import type { MaskedExperiment, Router, UsageRecord } from '../api';
import { Facts as BaseFacts, type FactItem } from './Facts';
import { AuxiliaryBadge } from './AuxiliaryBadge';
import { ForwardedUnreadBadge, forwardedUnreadReason } from './ForwardedUnread';
import { CallSettingsText, CallSkippedText } from './CallConfigEditor';
import { errorCodeLabel, localizeRuleText, piiEntityName } from './TraceEntryRenderer';
import { policyLabel, routingPurposeLabel } from './RoutingPoliciesEditor';
import { quotaWindowLabel } from './QuotaSourcesEditor';
import { policyWord, traceWord } from '../utils/traceWords';
import { tokenLabel } from '../utils/tokenLabel';
import { formatCallCost, formatDuration, formatTokens } from '../utils/traceUtils';
import { CostValue } from './CostValue';
import { useRowLink } from '../hooks/useRowLink';

const n = (v: number | null | undefined): string => (v == null ? '' : v.toLocaleString());
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Facts with sentence-case labels: some labels are shared with the trace, where they read lower case inside a line. */
function Facts({ items }: { items: FactItem[] }) {
  const { i18n } = useTranslation();
  return <BaseFacts items={items.map(([label, ...rest]) => [label.charAt(0).toLocaleUpperCase(i18n.language) + label.slice(1), ...rest] as FactItem)} />;
}

/** One figure of the page: `name` is the quantity it measures, listed in the tests of the page. */
export const Metric = ({ name, children }: { name: string; children: ReactNode }) => <span data-metric={name}>{children}</span>;

/** A figure that cannot be told, with the reason in words. */
export function Unavailable({ code }: { code: string }) {
  const { t } = useTranslation();
  return <span data-unavailable={code} style={{ fontWeight: 400, color: 'var(--text-muted)' }}>{t(`usage.detail.unavailable.${code}`)}</span>;
}

const headingStyle = { margin: '0 0 8px', fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' } as const;
const subHeadingStyle = { fontSize: '0.72rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)', marginBottom: 6 } as const;

/** A card of the call detail: its title is the question it answers; always open, nothing to expand. */
export function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <div className="card" id={id} data-testid={id} style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <h3 style={headingStyle}>{title}</h3>
      {children}
    </div>
  );
}

const Block = ({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) => (
  <div data-testid={testId}><div style={subHeadingStyle}>{title}</div><div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>{children}</div></div>
);
const Sentence = ({ children, muted }: { children: ReactNode; muted?: boolean }) => (
  <span style={{ fontSize: '0.85rem', color: muted ? 'var(--text-muted)' : 'var(--text-primary)', overflowWrap: 'anywhere' }}>{children}</span>
);
const Mono = ({ children }: { children: ReactNode }) => <span className="mono">{children}</span>;

/** The quota windows the provider reported, as one phrase. */
function quotaText(t: TFunction, quota: NonNullable<CallSummary['cost']['quota']>): string {
  return quota.map(q => {
    const pct = q.limit > 0 ? Math.round((q.used / q.limit) * 100) : null;
    const reset = q.resetsAt ? ` (${t('usage.summary.resets', { at: new Date(q.resetsAt).toLocaleString() })})` : '';
    return `${quotaWindowLabel(t, q.window)} ${pct != null ? `${pct}%` : `${n(q.used)}/${n(q.limit)}`}${reset}`;
  }).join(', ');
}

/**
 * Where the routing memory of the session stood on a routing call (ROUT-1301), as one sentence. The number of logged
 * turns is the register entries sent with the call; the cache read is the call's own, left out when the provider
 * reported none (never "0 tokens"). Without an identity there is no register, so no numbers.
 */
export function routingMemoryText(t: TFunction, m: RoutingMemoryStat, cachedInputTokens?: number | null): string {
  if (m.state === 'no_identity') return t('usage.record.routingMemory.noIdentity');
  const logged = t('usage.record.routingMemory.logged', { count: m.loggedTurns, value: n(m.loggedTurns) });
  const cache = cachedInputTokens ? t('usage.record.routingMemory.cacheRead', { count: cachedInputTokens, value: n(cachedInputTokens) }) : '';
  return t(`usage.record.routingMemory.${m.state}`, { turn: m.turn, logged }) + cache;
}

/** The routing calls' table, or the sentence that there were none. Rows open the call they point to. */
function RoutingCalls({ calls }: { calls: CallSummary['cost']['routing']['calls'] }) {
  const { t } = useTranslation();
  const rowLink = useRowLink();
  const memoryCalls = calls.filter(c => c.routingMemory);
  return (
    <>
    <div className="table-wrap" data-testid="summary-routing-calls">
      <table>
        <thead>
          <tr>
            <th>{t('usage.summary.routingCalls.purpose')}</th><th>{t('usage.record.fields.model')}</th>
            <th style={{ textAlign: 'right' }}>{t('usage.summary.routingCalls.tokens')}</th>
            <th style={{ textAlign: 'right' }}>{t('usage.record.fields.latency')}</th>
            <th style={{ textAlign: 'right' }}>{t('usage.summary.routingCalls.cost')}</th>
            <th>{t('usage.record.fields.outcome')}</th>
          </tr>
        </thead>
        <tbody>
          {calls.map(c => (
            <tr key={c.recordId} data-metric-scope="routing-call" {...rowLink(`/dashboard/usage/${c.recordId}`)}>
              <td>{c.purpose ? routingPurposeLabel(t, c.purpose) : t('usage.summary.notRecorded')}</td>
              <td className="mono" style={{ whiteSpace: 'nowrap' }}>{c.modelId}</td>
              <td style={{ textAlign: 'right' }}>{c.inputTokens == null && c.outputTokens == null ? t('usage.detail.unavailable.tokens_unknown') : `${formatTokens(c.inputTokens)} / ${formatTokens(c.outputTokens)}`}</td>
              <td style={{ textAlign: 'right' }}>{formatDuration(c.latencyMs)}</td>
              <td style={{ textAlign: 'right' }}>{c.costUsd == null ? t('usage.detail.unavailable.cost_unknown') : formatCallCost(c.costUsd)}</td>
              <td>{t(`timeline.outcomes.${c.outcome}`, { defaultValue: c.outcome })}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    {memoryCalls.length > 0 && (
      <div data-testid="summary-routing-memory" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {memoryCalls.map(c => (
          <Sentence key={c.recordId} muted>{memoryCalls.length > 1 && <><span className="mono">{c.modelId}</span>: </>}{routingMemoryText(t, c.routingMemory!, c.cachedInputTokens)}</Sentence>
        ))}
      </div>
    )}
    </>
  );
}

/** Request: what the client sent. The model it asked for is in the summary. */
export function RequestSection({ s }: { s: CallSummary }) {
  const { t } = useTranslation();
  const r = s.request;
  // Said also when nothing else of the request was recorded, and when it was the response that left unread.
  const unread = s.response.forwardedUnread;
  const items: FactItem[] = [];
  if (r) {
    if (r.auto === true) items.push([t('usage.detail.summary.model'), t('usage.summary.auto')]);
    if (r.messages != null) items.push([t('usage.summary.messages'), n(r.messages)]);
    if (r.tools != null) items.push([t('usage.summary.tools'), n(r.tools)]);
    if (r.effort) items.push([t('callConfig.setting.effort'), r.effort]);
    if (r.verbosity) items.push([t('callConfig.setting.verbosity'), r.verbosity]);
    if (r.maxOutputTokens != null) items.push([t('usage.summary.maxOutput'), n(r.maxOutputTokens)]);
    if (r.thinking) items.push([t('usage.summary.thinking'), r.thinking]);
    if (r.stream != null) items.push([t('usage.detail.request.stream'), t(r.stream ? 'callConfig.trace.yes' : 'callConfig.trace.no')]);
  }
  return (
    <Section id="call-request" title={t('usage.detail.sections.request')}>
      {!r ? <Sentence>{t('usage.summary.notRecorded')}</Sentence> : (
        <>
          {items.length > 0 && <Facts items={items} />}
        </>
      )}
      {unread && (
        <div data-testid="request-forwarded-unread">
          <Facts items={[[t('common.forwardedUnread.checks'), (
            <span key="u" style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 8 }}>
              <ForwardedUnreadBadge />
              <span>{forwardedUnreadReason(t, unread)}</span>
            </span>
          )]]} />
        </div>
      )}
    </Section>
  );
}

/**
 * Experiment (ROUT-1305): which experiment and variant served the request, and why that variant. Only for calls an
 * experiment routed; the router's own choice of model is the section after. The names come filtered by the service
 * (`experiments:read`), so a missing name with the experiment still alive means the viewer may not read experiments.
 */
export function ExperimentSection({ s, routers }: { s: CallSummary; routers: Router[] }) {
  const { t } = useTranslation();
  const e = s.experiment;
  if (!e) return null;
  const noPermission = !e.deleted && e.name === undefined;
  const items: FactItem[] = [];
  items.push([t('usage.page.filters.experiment'), e.deleted
    ? <span key="e" title={e.id}>{t('usage.detail.experiment.deleted')}</span>
    : noPermission ? <Unavailable key="e" code="no_permission" />
      : <Link key="e" to={`/dashboard/routers/experiments/${encodeURIComponent(e.id)}`}>{e.name}</Link>]);
  items.push([t('usage.detail.experiment.variant'), e.variantId === undefined
    ? t('usage.detail.experiment.variantNotRecorded')
    : e.variantDeleted ? <span key="v" title={e.variantId}>{t('usage.detail.experiment.variantDeleted')}</span>
      : e.variantName !== undefined ? e.variantName : noPermission ? <Unavailable key="v" code="no_permission" /> : <Mono key="v">{e.variantId}</Mono>]);
  const router = routers.find(r => r.id === e.routerId);
  items.push([t('usage.detail.experiment.variantRouter'), router
    ? <Link key="r" to={`/dashboard/routers/${encodeURIComponent(router.id)}`}>{router.name}</Link>
    : <Mono key="r">{e.routerId}</Mono>]);
  items.push([t('usage.detail.decision.reason'), e.pick ? t(`usage.detail.experiment.pick.${e.pick}`, { defaultValue: e.pick }) : t('usage.summary.notRecorded')]);
  items.push([t('usage.detail.experiment.model'), <a key="m" href="#call-decision">{s.decision?.servedModel ?? s.response.modelId ?? t('usage.summary.notRecorded')}</a>]);
  return <Section id="call-experiment" title={t('usage.detail.sections.experiment')}><Facts items={items} /></Section>;
}

/** Router decision: why this model, which settings, which attempts failed, the routing calls it made. */
export function DecisionSection({ s, record }: { s: CallSummary; record: UsageRecord }) {
  const { t } = useTranslation();
  const d = s.decision;
  const recap = obj(record.trace?.find(e => e.message === 'trace:recap')?.details);
  const allErrors = Array.isArray(recap?.errors) ? (recap!.errors as Array<Record<string, unknown>>) : [];
  // When the call failed, its last attempt is the provider call's error, said there: here only the earlier ones.
  const last = allErrors[allErrors.length - 1];
  const errors = record.outcome !== 'success' && last && (str(last.model) === record.modelId || str(last.error) === (record.errorMessage ?? s.response.error)) ? allErrors.slice(0, -1) : allErrors;
  const calls = s.cost.routing.calls;
  let body: ReactNode;
  if (!d) body = <Sentence>{t('usage.summary.notRecorded')}</Sentence>;
  else if (d.reason === 'not_served') body = <Sentence>{t('usage.summary.notServed', { cause: s.response.error ? errorCodeLabel(t, s.response.error) : t('usage.summary.notRecorded') })}</Sentence>;
  else {
    const policy = d.decisivePolicy ? policyLabel(t, d.decisivePolicy.type) : '';
    const items: FactItem[] = [[t('usage.detail.decision.reason'), t(`usage.summary.reason.${d.reason}`, { policy })]];
    if (d.attempts > 1) items.push([t('usage.summary.attempts'), n(d.attempts)]);
    // One routing call: its row in the table already says its time.
    if (s.response.routingMs != null && calls.length !== 1) items.push([t('usage.summary.routingTime'), <Metric name="latency.routing">{formatDuration(s.response.routingMs)}</Metric>]);
    if (d.tie) items.push([t('usage.summary.tie'), d.tie.models.join(', ')]);
    if (d.tier) items.push([t('usage.detail.decision.tier'), `${t(`usage.detail.decision.tierLevel.${d.tier}`, { defaultValue: d.tier })}${record.callConfig?.source ? ` (${t(`usage.detail.decision.tierSource.${record.callConfig.source}`)})` : ''}`]);
    // Fixed effort per task (ROUT-1251): the effort sent and where it came from; an unknown code reads as a generic text.
    if (d.effortReason) items.push([t('usage.detail.decision.effort'), `${d.applied?.effort ?? t('usage.summary.notRecorded')} · ${t(`callConfig.effortReason.${d.effortReason}`, { defaultValue: t('callConfig.effortReason.unknown') })}`]);
    if (d.applied || d.skipped?.length) {
      items.push([t('usage.summary.applied'), (
        <>
          <CallSettingsText settings={(d.applied ?? {}) as CallSettings} /> <CallSkippedText skipped={d.skipped as never} />
          {record.callConfig?.valuesCombined && <> · <span data-testid="usage-call-config-combined">{t('callConfig.valuesCombined')}</span></>}
        </>
      )]);
    }
    body = (
      <>
        <Facts items={items} />
        {errors.length > 0 && (
          <Block title={t('usage.detail.decision.failedAttempts')} testId="decision-errors">
            {errors.map((e, i) => (
              <span key={i} style={{ fontSize: '0.78rem', color: 'var(--danger)', fontFamily: 'monospace', overflowWrap: 'anywhere' }}>
                <strong>{str(e.model) ?? t('usage.summary.notRecorded')}</strong>: {str(e.error) ? errorCodeLabel(t, str(e.error)!) : t('usage.summary.notRecorded')}
              </span>
            ))}
          </Block>
        )}
        <Block title={t('usage.detail.decision.routingCalls')}>
          {calls.length > 0 ? <RoutingCalls calls={calls} /> : <Sentence muted>{t('usage.detail.decision.noRoutingCalls')}</Sentence>}
        </Block>
      </>
    );
  }
  return <Section id="call-decision" title={t('usage.detail.sections.decision')}>{body}</Section>;
}

/** A reason for a figure the service could not tell, or its value. */
function maybe(code: string | undefined, value: ReactNode): ReactNode {
  return code ? <Unavailable code={code} /> : value;
}

/**
 * The reasoning of the model (ROUT-1336), apart from the answer: from the `model:thinking` entries of the trace (kept
 * only when the router captures contents). Without the text but with reasoning tokens, it says why there is none.
 * Nothing at all when the call did not reason.
 */
export function ReasoningSection({ s, record }: { s: CallSummary; record: UsageRecord }) {
  const { t } = useTranslation();
  const steps = (record.trace ?? []).filter(e => e.message === 'model:thinking')
    .map(e => ({ model: str(e.details?.modelId), text: String(e.content?.text ?? e.details?.text ?? '') }))
    .filter(x => x.text !== '');
  const tokens = s.response.reasoningTokens ?? 0;
  if (steps.length === 0 && tokens === 0) return null;
  const several = new Set(steps.map(x => x.model)).size > 1;
  return (
    <Section id="call-reasoning" title={t('usage.detail.sections.reasoning')}>
      {steps.length === 0
        ? <Sentence muted>{t('usage.detail.reasoning.notStored', { tokens })}</Sentence>
        : steps.map((x, i) => (
          <div key={i} data-testid="call-reasoning-text">
            {several && x.model && <div style={subHeadingStyle}>{x.model}</div>}
            <pre className="trace-block" tabIndex={0} style={{ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontFamily: 'inherit', fontSize: '0.85rem', color: 'var(--text-primary)' }}>{x.text}</pre>
          </div>
        ))}
      {steps.length > 0 && <Sentence muted>{t('usage.detail.reasoning.hint')}</Sentence>}
    </Section>
  );
}

/** Provider call: how the provider answered, in tokens, time and speed. Without summary figures the reason is said. */
export function ProviderSection({ s, record }: { s: CallSummary; record: UsageRecord }) {
  const { t } = useTranslation();
  const r = s.response;
  const notCalled = s.decision?.reason === 'not_served';
  // A provider that reported no counts is unknown, not 0 (ROUT-663); a cache value nobody reported is unknown, a reported 0 is 0 (ROUT-1135).
  const tokens = (v: number | undefined, key: string) => v === undefined ? <Unavailable code="cache_not_reported" /> : <Metric name={key}>{v.toLocaleString()}</Metric>;
  const items: FactItem[] = [];
  if (r.provider) items.push([t('usage.detail.provider.name'), r.provider]);
  // Only a failed attempt has a status; one that failed without one says unknown, never a guess (ROUT-1098).
  if (!notCalled && (record.errorStatus !== undefined || (record.outcome !== 'success' && record.outcome !== 'blocked'))) {
    items.push([t('usage.record.fields.httpStatus'), record.errorStatus !== undefined ? <span className="mono" data-testid="record-http-status">{record.errorStatus}</span> : <span data-testid="record-http-status">{t('usage.record.fields.httpStatusUnknown')}</span>]);
  }
  // No provider call: no tokens, cache or timings to tell; the sentence above says why.
  if (notCalled) { /* nothing measured */ } else if (record.tokensUnknown) {
    items.push([t('usage.detail.provider.tokens'), <Unavailable key="u" code="tokens_unknown" />]);
  } else {
    items.push([t('usage.summary.inputProvider'), <Metric name="tokens.input">{record.inputTokens.toLocaleString()}</Metric>]);
    const uncached = uncachedInputTokens(record);
    if (record.cachedInputTokens === undefined && record.cacheCreationInputTokens === undefined && uncached === undefined) {
      // Nothing about the prompt cache was reported: one fact, not three.
      items.push([t('usage.detail.provider.cache'), <Unavailable key="c" code="cache_not_reported" />]);
    } else {
      items.push([t('usage.record.fields.cacheRead'), tokens(record.cachedInputTokens, 'tokens.cacheRead')]);
      items.push([t('usage.record.fields.cacheWrite'), tokens(record.cacheCreationInputTokens, 'tokens.cacheWrite')]);
      items.push([t('usage.record.fields.uncachedInput'), tokens(uncached, 'tokens.uncached')]);
    }
    items.push([t('usage.record.fields.outputTokens'), <Metric name="tokens.output">{record.outputTokens.toLocaleString()}</Metric>]);
    // A subset of the output tokens (ROUT-1330); absent = not measured, never 0.
    items.push([t('usage.detail.provider.reasoningTokens'), r.reasoningTokens === undefined ? <Unavailable key="rt" code="not_measured" /> : <Metric name="tokens.reasoning">{r.reasoningTokens.toLocaleString()}</Metric>,
      r.reasoningTokensSource === 'estimate' ? t('usage.detail.provider.estimateHint') : undefined]);
  }
  if (r.stopReason) items.push([t('usage.summary.stopReason'), t(`usage.summary.stopReasons.${r.stopReason}`, { defaultValue: r.stopReason })]);
  if (r.toolCalls != null) items.push([t('usage.summary.toolCalls'), n(r.toolCalls)]);
  if (!notCalled) items.push([t('usage.detail.provider.latency'), <Metric name="latency.provider">{formatDuration(r.providerMs)}</Metric>, t('usage.detail.provider.latencyHint')]);
  if (!notCalled) {
    const timing = (name: string, ms: number | undefined, code: string | undefined) =>
      maybe(code ?? (ms === undefined ? 'not_measured' : undefined), <Metric name={name}>{formatDuration(ms ?? null)}</Metric>);
    items.push([t('usage.detail.provider.firstToken'), timing('ttft', r.ttftMs, r.ttftUnavailable), t('usage.detail.provider.ttftHint')]);
    items.push([t('usage.detail.provider.firstAnswerToken'), timing('ttft.answer', r.answerTtftMs, r.answerTtftUnavailable), t('usage.detail.provider.answerTtftHint')]);
    items.push([t('usage.detail.provider.reasoningTime'), timing('reasoning.time', r.reasoningMs, r.reasoningMsUnavailable)]);
  }
  if (!notCalled) items.push([t('usage.detail.provider.speed'), maybe(r.tokensPerSec == null ? (r.tokensPerSecUnavailable ?? 'not_measured') : undefined, <Metric name="speed">{`${Math.round((r.tokensPerSec ?? 0) * 10) / 10} tok/s`}</Metric>), t('usage.detail.provider.speedHint')]);
  const failure = record.errorMessage ?? r.error;
  return (
    <Section id="call-provider" title={t('usage.detail.sections.provider')}>
      {notCalled && <Sentence>{t('usage.detail.provider.notCalled', { cause: failure ? errorCodeLabel(t, failure) : t('usage.summary.notRecorded') })}</Sentence>}
      {items.length > 0 && <Facts items={items} />}
      {failure && !notCalled && (
        <div style={{ padding: '12px 16px', background: 'rgba(239,68,68,0.07)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: 8 }}>
          <div style={{ fontSize: '0.72rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--danger)', marginBottom: 6 }}>{t('usage.record.errorMessage')}</div>
          <pre style={{ margin: 0, fontSize: '0.82rem', color: 'var(--danger)', whiteSpace: 'pre-wrap', fontFamily: 'monospace' }}>{errorCodeLabel(t, failure)}</pre>
        </div>
      )}
    </Section>
  );
}

/** The compactor's tokens before → after; one number when it changed nothing. */
const tokensFact = (t: TFunction, before: number, after: number): FactItem => before === after
  ? [t('usage.detail.provider.tokens'), n(before)]
  : [t('usage.record.compactor.tokens'), `${n(before)} → ${n(after)}`];

const savedText = (t: TFunction, savedTokens: number, percent: number | null) => `${n(savedTokens)} ${t('usage.summary.tokens')}${percent != null ? ` (${percent}%)` : ''}`;

/** Optimizations: guardrails, PII, optimizers, compactor and Routerly's own token estimates. A block shows only if it has data. */
export function OptimizationsSection({ s, record }: { s: CallSummary; record: UsageRecord }) {
  const { t } = useTranslation();
  const recap = obj(record.trace?.find(e => e.message === 'trace:recap')?.details);
  const guardrails = obj(recap?.guardrails);
  const pii = obj(recap?.pii);
  const optimizers = obj(recap?.optimizers);
  const recapCompactor = obj(recap?.compactor);
  const comp = record.compactor;
  const est = s.request?.estimate;
  const blocks: ReactNode[] = [];
  const shown = new Set<number>(); // token counts the compactor block already says

  if (guardrails || record.guardrailTriggered || record.blockedBy) {
    const items: FactItem[] = [];
    // No counters when nothing was evaluated (a judge over budget): not measured is not 0.
    if (guardrails && num(guardrails.rules) !== undefined) {
      items.push([t('common.trace.summary.rules'), String(num(guardrails.rules))], [t('common.trace.summary.triggered'), String(num(guardrails.triggered) ?? 0)], [t('common.trace.summary.skipped'), String(num(guardrails.skipped) ?? 0)]);
      if ((num(guardrails.injected) ?? 0) > 0) items.push([t('common.trace.summary.injected'), String(guardrails.injected)]);
    }
    if (record.guardrailTriggered) items.push([t('usage.record.fields.guardrailTriggered'), localizeRuleText(t, record.guardrailTriggered)]);
    // `true` in the recap = blocked by a rule it does not name; the record names it when it can.
    if (record.blockedBy) items.push([t('usage.record.fields.blockedBy'), errorCodeLabel(t, localizeRuleText(t, record.blockedBy))]);
    else if (guardrails?.blockedBy) items.push([t('usage.record.fields.blockedBy'), typeof guardrails.blockedBy === 'string' ? errorCodeLabel(t, localizeRuleText(t, guardrails.blockedBy)) : t('callConfig.trace.yes')]);
    blocks.push(<Block key="guardrails" title={t('common.trace.summary.guardrails')} testId="opt-guardrails"><Facts items={items} /></Block>);
  }
  if (pii || (record.piiRedacted && record.piiRedacted.length > 0)) {
    const items: FactItem[] = [];
    if (pii) items.push([t('common.trace.summary.request'), String(num(pii.request) ?? 0)], [t('common.trace.summary.response'), String(num(pii.response) ?? 0)]);
    if (record.piiRedacted && record.piiRedacted.length > 0) items.push([t('usage.record.fields.piiRedacted'), record.piiRedacted.map(e => piiEntityName(t, e)).join(', ')]);
    blocks.push(<Block key="pii" title={t('common.trace.summary.pii')} testId="opt-pii"><Facts items={items} /></Block>);
  }
  if (optimizers || s.cost.optimizers) {
    const items: FactItem[] = [];
    if (optimizers) {
      items.push([t('common.trace.summary.steps'), String(num(optimizers.steps) ?? 0)], [t('common.trace.summary.applied'), String(num(optimizers.applied) ?? 0)]);
      if ((num(optimizers.rolledBack) ?? 0) > 0) items.push([t('common.trace.summary.rolledBack'), String(optimizers.rolledBack)]);
    }
    if (s.cost.optimizers) items.push([t('usage.summary.optimizersSaved'), <Metric name="tokens.optimizersSaved">{savedText(t, s.cost.optimizers.savedTokens, s.cost.optimizers.percent)}</Metric>]);
    blocks.push(<Block key="optimizers" title={t('common.trace.summary.optimizers')} testId="opt-optimizers"><Facts items={items} /></Block>);
  }
  if (comp || s.cost.compactor || recapCompactor) {
    const items: FactItem[] = [];
    if (comp) {
      items.push([t('usage.record.compactor.outcome'), traceWord(t, 'compactorOutcome', comp.outcome)]);
      // Named only when it differs from the model that answered (after a fallback): otherwise it repeats the summary.
      if (comp.modelId !== record.modelId) items.push([t('usage.record.compactor.model'), <Mono key="m">{comp.modelId}</Mono>]);
      items.push([t('usage.record.compactor.window'), n(comp.contextWindow)], [t('usage.record.compactor.target'), n(comp.target)], tokensFact(t, comp.tokensBefore, comp.tokensAfter));
      shown.add(comp.tokensBefore).add(comp.tokensAfter);
      if ((num(recapCompactor?.checks) ?? 0) > 1) items.push([t('common.trace.summary.checks'), String(recapCompactor!.checks)]);
      if (comp.promptCache) items.push([t('common.trace.optimizerCache.title'), t(`common.trace.optimizerCache.mode.${comp.promptCache}`)]);
      if (comp.cacheRewrite) items.push([t('usage.record.compactor.cacheRewrite'), t('callConfig.trace.yes')]);
      if (comp.summary) items.push([t('usage.record.compactor.summaryModel'), <Mono key="s">{comp.summary.modelId}</Mono>]);
    }
    // A trace whose record carries no compactor stat: what the recap kept of it.
    if (!comp && recapCompactor) {
      if (str(recapCompactor.outcome)) items.push([t('usage.record.compactor.outcome'), traceWord(t, 'compactorOutcome', recapCompactor.outcome)]);
      if (str(recapCompactor.modelId) && recapCompactor.modelId !== record.modelId) items.push([t('usage.record.compactor.model'), <Mono key="rm">{str(recapCompactor.modelId)}</Mono>]);
      const before = num(recapCompactor.tokensBefore), after = num(recapCompactor.tokensAfter);
      if (before != null && after != null) { items.push(tokensFact(t, before, after)); shown.add(before).add(after); }
      items.push([t('common.trace.summary.steps'), `${num(recapCompactor.applied) ?? 0}/${num(recapCompactor.steps) ?? 0}`]);
      if ((num(recapCompactor.checks) ?? 0) > 1) items.push([t('common.trace.summary.checks'), String(recapCompactor.checks)]);
    }
    if (s.cost.compactor) items.push([t('usage.summary.compactorSaved'), <Metric name="tokens.compactorSaved">{savedText(t, s.cost.compactor.savedTokens, s.cost.compactor.percent)}</Metric>]);
    blocks.push(
      <Block key="compactor" title={t('common.trace.summary.compactor')} testId="compactor-block">
        <Facts items={items} />
        {comp && (comp.steps.length === 0 ? <Sentence muted>{t('usage.record.compactor.noSteps')}</Sentence> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>{t('usage.record.compactor.step')}</th><th>{t('usage.record.compactor.outcome')}</th><th style={{ textAlign: 'right' }}>{t('usage.record.compactor.tokens')}</th></tr></thead>
              <tbody>
                {comp.steps.map((st, i) => (
                  <tr key={`${st.id}-${i}`} data-metric-scope="compactor-step">
                    <td>{policyWord(t, st.id)}{st.cached ? ` (${t('usage.record.compactor.summaryCached')})` : ''}</td>
                    <td style={{ color: st.outcome === 'applied' ? 'var(--success)' : st.outcome === 'failed' ? 'var(--danger)' : 'var(--text-muted)' }}>{traceWord(t, 'compactorOutcome', st.outcome)}</td>
                    <td style={{ textAlign: 'right' }}>{n(st.tokensBefore)} → {n(st.tokensAfter)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </Block>,
    );
  }
  // An estimate step that changed nothing, or that the compactor block already says, is not repeated.
  const estItems: FactItem[] = [];
  let prev: number | null = null;
  for (const [key, label, v] of [['estimateBefore', 'usage.summary.estimateBefore', est?.before], ['estimateAfterOptimizers', 'usage.summary.estimateAfterOptimizers', est?.afterOptimizers], ['estimateAfterCompactor', 'usage.summary.estimateAfterCompactor', est?.afterCompactor]] as const) {
    if (v == null) continue;
    if (v !== prev && !shown.has(v)) estItems.push([t(label), <Metric name={`tokens.${key}`}>{n(v)}</Metric>]);
    prev = v;
  }
  if (estItems.length > 0) {
    const items = estItems;
    blocks.push(
      <Block key="estimate" title={t('usage.detail.optimizations.estimate')} testId="opt-estimate">
        <Facts items={items} />
        {est?.partial === true && <Sentence muted>{t('usage.detail.optimizations.partial')}</Sentence>}
      </Block>,
    );
  }
  return (
    <Section id="call-optimizations" title={t('usage.detail.sections.optimizations')}>
      {blocks.length === 0 ? <Sentence muted>{t('usage.detail.optimizations.none')}</Sentence> : blocks}
    </Section>
  );
}

/** Cost: the parts of what the request cost, the savings and the cache rewrite of a model change. The total is in the summary. */
export function CostSection({ s, record }: { s: CallSummary; record: UsageRecord }) {
  const { t } = useTranslation();
  const c = s.cost;
  const own = !!s.parent;
  const notCalled = s.decision?.reason === 'not_served';
  const items: FactItem[] = [];
  if (!own) {
    let call: ReactNode;
    if (c.billing === 'subscription') {
      call = (
        <span data-testid="summary-quota">
          <CostValue usd={c.costUsd} billing="subscription" /> · {c.quota && c.quota.length > 0 ? quotaText(t, c.quota) : <Unavailable code="quota_not_reported" />}
        </span>
      );
    } else if (c.costUsd != null) call = <CostValue usd={c.costUsd} />;
    else call = <Unavailable code={notCalled ? 'not_called' : record.tokensUnknown ? 'tokens_unknown' : 'cost_unknown'} />;
    items.push([t('usage.detail.cost.call'), <Metric name="cost.call">{call}</Metric>]);
    // Records written before the price was kept have no priceInput: the item is left out (ROUT-1328).
    if (record.priceInput != null && record.priceOutput != null) {
      items.push([t('usage.detail.cost.appliedPrice'), <span data-testid="applied-price">
        {t('usage.detail.cost.appliedPriceValue', { input: formatCallCost(record.priceInput), output: formatCallCost(record.priceOutput) })}
        {' · '}{record.priceWindow ? t('usage.detail.cost.priceWindow', { window: record.priceWindow }) : t('usage.detail.cost.basePrice')}
      </span>]);
    }
  }
  if (c.routing.calls.length > 1) items.push([t('usage.detail.cost.routing', { count: c.routing.calls.length }), <Metric name="cost.routing">{c.routing.costUsd != null ? formatCallCost(c.routing.costUsd) : <Unavailable code="cost_unknown" />}</Metric>]);
  if (c.compactor) items.push([t('usage.summary.compactorSummaryCost'), <Metric name="cost.compactorSummary">{record.compactor?.summary?.cached ? t('usage.record.compactor.summaryCached') : formatCallCost(c.compactor.summaryCostUsd)}</Metric>]);
  if (c.optimizers?.costSavedUsd != null) items.push([t('usage.summary.optimizersCost'), <Metric name="cost.optimizersSaved">{formatCallCost(c.optimizers.costSavedUsd)}</Metric>]);
  if (c.cache?.savedUsd != null) items.push([t('usage.summary.cacheSaved'), <Metric name="cost.cacheSaved">{formatCallCost(c.cache.savedUsd)}</Metric>]);
  const sw = record.cacheSwitch;
  const cmp = c.comparison;
  if (own && items.length === 0 && !sw && !cmp) return null;
  return (
    <Section id="call-cost" title={t('usage.detail.sections.cost')}>
      {items.length > 0 && <Facts items={items} />}
      {c.requestTotalExcludes.length > 0 && !own && <Sentence muted>{t(`usage.detail.cost.partial.${c.requestTotalExcludes.includes('subscription') ? 'subscription' : 'cost_unknown'}`)}</Sentence>}
      {/* Model change: the conversation's cached context was on another model and was written again here (ROUT-1108) */}
      {sw && (
        <Block title={t('usage.detail.cost.cacheSwitch')} testId="cache-switch-block">
          <Facts items={[
            [t('usage.record.cacheSwitch.from'), <Mono key="f">{sw.fromModel}</Mono>],
            [t('usage.record.cacheSwitch.context'), n(sw.contextTokens)],
            [t('usage.record.cacheSwitch.rewritten'), sw.rewrittenTokens == null ? t('usage.record.cacheSwitch.unknown') : n(sw.rewrittenTokens)],
            [t('usage.record.cacheSwitch.cost'), <Metric name="cost.cacheRewrite">{sw.cost == null ? t('usage.record.cacheSwitch.unknown') : formatCallCost(sw.cost)}</Metric>],
            [t('usage.record.cacheSwitch.reason'), t('usage.record.cacheSwitch.reasonModelChange')],
            // ROUT-1266: why the inertia hold ended before this call; an unknown reason is n/a, never the raw key.
            ...(sw.pinReleased ? [[t('usage.record.cacheSwitch.pinReleased'), t(`usage.record.cacheSwitch.pinReleasedReasons.${sw.pinReleased}`, { defaultValue: t('usage.record.cacheSwitch.unknown') })] as FactItem] : []),
          ]} />
        </Block>
      )}
      {cmp && (
        <Facts items={[[t('usage.summary.comparisonTitle'), 'gap' in cmp
          ? <span style={{ fontWeight: 400 }}>{t(`usage.summary.gap.${cmp.gap}`)}</span>
          : (
            <span data-testid="summary-comparison">
              <Metric name="cost.comparison">
                {t('usage.summary.comparison', { model: cmp.modelId, cost: formatCallCost(cmp.costUsd), delta: formatCallCost(Math.abs(cmp.deltaUsd)), percent: Math.round(Math.abs(cmp.deltaPercent) * 10) / 10 })}{' '}
                {t(cmp.deltaUsd >= 0 ? 'usage.summary.cheaper' : 'usage.summary.dearer')}{/* savings.ts: positive delta = served traffic cheaper */}
              </Metric>
            </span>
          )]]} />
      )}
    </Section>
  );
}

/** Technical data: identifiers and context of the call, small and always visible, at the bottom. */
export function TechnicalSection({ s, record, routers, experiments = [] }: { s: CallSummary; record: UsageRecord; routers: Router[]; experiments?: MaskedExperiment[] }) {
  const { t } = useTranslation();
  const router = routers.find(p => p.id === record.routerId);
  const isRouting = (record.callType ?? 'completion') === 'routing';
  // A call an experiment routed came in on the experiment's own token, read with experiments:read.
  const token = record.tokenId ? (router?.tokens?.find(x => x.id === record.tokenId) ?? experiments.find(x => x.id === record.experimentId)?.tokens?.find(x => x.id === record.tokenId)) : undefined;
  const items: FactItem[] = [
    [t('usage.record.fields.recordId'), <Mono key="id">{record.id}</Mono>],
  ];
  if (s.traceId) items.push([t('usage.detail.technical.traceId'), <Mono key="tr">{s.traceId}</Mono>]);
  items.push([t('usage.record.fields.router'), router ? router.name : <Mono key="rt">{record.routerId}</Mono>]);
  // Which of the router's tokens the call came in on. Older records carry none.
  if (record.tokenId) items.push([t('usage.record.fields.token'), token ? tokenLabel(token) : <Mono key="tk">{record.tokenId}</Mono>]);
  items.push([t('usage.record.fields.callType'), <>
    <span className={`badge ${isRouting ? 'badge-router' : 'badge-completion'}`}>{t(`usage.page.callerBadge.${record.callType ?? 'completion'}`)}</span>
    {isRouting && record.purpose && <> <span className="badge badge-neutral" data-testid="record-routing-purpose">{routingPurposeLabel(t, record.purpose)}</span></>}
  </>]);
  // Records written before requestType existed were all chat calls.
  items.push([t('usage.record.fields.requestType'), requestTypeLabel(record.requestType ?? 'chat')]);
  if (record.auxiliary) items.push([t('usage.record.fields.auxiliary'), <AuxiliaryBadge key="aux" kind={record.auxiliary} />]);
  if (record.sessionId) items.push([t('usage.record.fields.sessionId'), <Mono key="se">{record.sessionId}</Mono>]);
  if (record.endUserId) items.push([t('usage.record.fields.endUser'), <Mono key="eu">{record.endUserId}</Mono>]);
  if (record.tags && Object.keys(record.tags).length > 0) items.push([t('usage.record.fields.tags'), Object.entries(record.tags).map(([k, v]) => `${k}: ${v}`).join(', ')]);
  return (
    <Section id="call-details" title={t('usage.detail.sections.technical')}>
      <Facts items={items} />
    </Section>
  );
}

/** A routing or accessory call of Routerly's own: it points to the client request it belongs to instead of Request and Decision. */
export function ParentSection({ s, record }: { s: CallSummary; record: UsageRecord }) {
  const { t } = useTranslation();
  if (!s.parent) return null;
  return (
    <Section id="call-parent" title={t('usage.detail.sections.parent')}>
      <Sentence>{t('usage.summary.ownCall')}{' '}<Link to={`/dashboard/usage/${s.parent.recordId ?? s.parent.traceId}`}>{t('usage.summary.openRequest')}</Link></Sentence>
      {record.routingMemory && <span data-testid="record-routing-memory"><Sentence>{routingMemoryText(t, record.routingMemory, record.cachedInputTokens)}</Sentence></span>}
    </Section>
  );
}
