/**
 * CallSummaryCard — the top of the call detail (ROUT-1104): what was asked, what was chosen, how it went and what it cost,
 * in four rows of plain language. Everything is read from `record.summary`, computed by the service (ROUT-1103):
 * this card words the codes and numbers, it computes nothing. A figure the service could not know is said so, never 0.
 */
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { AlertTriangle } from 'lucide-react';
import type { CallSummary } from '@routerly/shared';
import type { UsageRecord } from '../api';
import { Facts } from './Facts';
import { policyLabel, routingPurposeLabel } from './RoutingPoliciesEditor';
import { quotaWindowLabel } from './QuotaSourcesEditor';
import { CallSettingsText, CallSkippedText } from './CallConfigEditor';
import type { CallSettings } from '@routerly/shared';
import { formatCallCost, formatDuration, formatTokens } from '../utils/traceUtils';
import { useRowLink } from '../hooks/useRowLink';
import { errorCodeLabel } from './TraceEntryRenderer';

const n = (v: number | null | undefined): string => (v == null ? '—' : v.toLocaleString());

function Row({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
  return (
    <div data-testid={testId} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 150px) minmax(0, 1fr)', gap: '4px 16px', padding: '12px 0', borderTop: '1px solid var(--border)' }}>
      <span style={{ fontSize: '0.72rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)' }}>{label}</span>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>{children}</div>
    </div>
  );
}

const Sentence = ({ children }: { children: ReactNode }) => <span style={{ fontSize: '0.9rem', color: 'var(--text-primary)', overflowWrap: 'anywhere' }}>{children}</span>;
const Model = ({ id }: { id: string }) => <span className="mono" style={{ fontWeight: 600 }}>{id}</span>;

function requestRow(t: TFunction, s: CallSummary) {
  const r = s.request;
  if (!r) return <Sentence>{t('usage.summary.notRecorded')}</Sentence>;
  const items: Array<[string, ReactNode]> = [];
  if (r.messages != null) items.push([t('usage.summary.messages'), n(r.messages)]);
  if (r.tools != null) items.push([t('usage.summary.tools'), n(r.tools)]);
  if (r.effort) items.push([t('callConfig.setting.effort'), r.effort]);
  if (r.maxOutputTokens != null) items.push([t('usage.summary.maxOutput'), n(r.maxOutputTokens)]);
  if (r.thinking) items.push([t('usage.summary.thinking'), r.thinking]);
  const tokens: Array<[string, ReactNode]> = [];
  if (r.inputTokens != null) tokens.push([t('usage.summary.inputProvider'), n(r.inputTokens)]);
  if (r.cachedInputTokens) tokens.push([t('usage.summary.fromCache'), n(r.cachedInputTokens)]);
  // Routerly's own count (about 4 characters a token): labelled as an estimate, never mixed with the provider's.
  if (r.estimate.before != null) tokens.push([t('usage.summary.estimateBefore'), n(r.estimate.before)]);
  if (r.estimate.afterOptimizers != null) tokens.push([t('usage.summary.estimateAfterOptimizers'), n(r.estimate.afterOptimizers)]);
  if (r.estimate.afterCompactor != null) tokens.push([t('usage.summary.estimateAfterCompactor'), n(r.estimate.afterCompactor)]);
  return (
    <>
      <Sentence>
        {r.model ? t('usage.summary.askedFor') : t('usage.summary.askedNone')}{' '}
        {r.model && <Model id={r.model} />}
        {r.auto === true && <span className="text-muted"> · {t('usage.summary.auto')}</span>}
      </Sentence>
      {items.length > 0 && <Facts items={items} />}
      {tokens.length > 0 && <Facts items={tokens} />}
    </>
  );
}

function decisionRow(t: TFunction, s: CallSummary, record: UsageRecord) {
  const d = s.decision;
  if (!d) return <Sentence>{t('usage.summary.notRecorded')}</Sentence>;
  // Refused before any model was called (ROUT-1089): nothing was served, the cause is the error code in words.
  if (d.reason === 'not_served') return <Sentence>{t('usage.summary.notServed', { cause: s.response.error ? errorCodeLabel(t, s.response.error) : '—' })}</Sentence>;
  const policy = d.decisivePolicy ? policyLabel(t, d.decisivePolicy.type) : '';
  const items: Array<[string, ReactNode]> = [];
  if (d.tier) items.push([t('callConfig.trace.tier'), d.tier]);
  // Fixed effort per task (ROUT-1251): the effort sent and where it came from; an unknown code reads as a generic text.
  if (d.effortReason) items.push([t('callConfig.setting.effort'), `${d.applied?.effort ?? '—'} · ${t(`callConfig.effortReason.${d.effortReason}`, { defaultValue: t('callConfig.effortReason.unknown') })}`]);
  if (d.attempts > 1) items.push([t('usage.summary.attempts'), n(d.attempts)]);
  if (d.tie) items.push([t('usage.summary.tie'), d.tie.models.join(', ')]);
  return (
    <>
      <Sentence>{t('usage.summary.served')} <Model id={d.servedModel} /> · {t(`usage.summary.reason.${d.reason}`, { policy })}</Sentence>
      {d.changed === true && s.request?.model && (
        <span className="badge badge-warning" data-testid="summary-changed" style={{ alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'normal' }}>
          <AlertTriangle size={12} aria-hidden /> {t('usage.summary.differs', { model: s.request.model })}
        </span>
      )}
      {(d.applied || d.skipped?.length) && (
        <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
          {t('usage.summary.applied')}: <CallSettingsText settings={(d.applied ?? {}) as CallSettings} /> <CallSkippedText skipped={d.skipped as never} />
          {record.callConfig?.valuesCombined && <> · <span data-testid="usage-call-config-combined">{t('callConfig.valuesCombined')}</span></>}
        </span>
      )}
      {items.length > 0 && <Facts items={items} />}
    </>
  );
}

function responseRow(t: TFunction, s: CallSummary) {
  const r = s.response;
  const items: Array<[string, ReactNode]> = [];
  if (r.outputTokens != null) items.push([t('usage.record.fields.outputTokens'), n(r.outputTokens)]);
  if (r.toolCalls != null) items.push([t('usage.summary.toolCalls'), n(r.toolCalls)]);
  if (r.stopReason) items.push([t('usage.summary.stopReason'), t(`usage.summary.stopReasons.${r.stopReason}`, { defaultValue: r.stopReason })]);
  items.push([t('usage.summary.providerTime'), formatDuration(r.providerMs)]);
  if (r.routingMs != null) items.push([t('usage.summary.routingTime'), formatDuration(r.routingMs)]);
  return (
    <>
      <Sentence>
        <span className={`badge ${r.outcome === 'success' ? 'badge-success' : r.outcome === 'blocked' ? 'badge-warning' : 'badge-error'}`}>{t(`timeline.outcomes.${r.outcome}`, { defaultValue: r.outcome })}</span>{' '}
        {r.provider && <span className="text-muted">{r.provider}</span>}
      </Sentence>
      {r.error && <span style={{ fontSize: '0.82rem', color: 'var(--danger)', fontFamily: 'monospace', overflowWrap: 'anywhere' }}>{errorCodeLabel(t, r.error)}</span>}
      <Facts items={items} />
    </>
  );
}

function costRows(t: TFunction, s: CallSummary, record: UsageRecord) {
  const c = s.cost;
  const items: Array<[string, ReactNode]> = [];
  if (c.optimizers) items.push([t('usage.summary.optimizersSaved'), `${n(c.optimizers.savedTokens)} ${t('usage.summary.tokens')}${c.optimizers.percent != null ? ` (${c.optimizers.percent}%)` : ''}`]);
  if (c.optimizers?.costSavedUsd != null) items.push([t('usage.summary.optimizersCost'), formatCallCost(c.optimizers.costSavedUsd)]);
  if (c.compactor) {
    const w = record.compactor;
    items.push([t('usage.summary.compactorSaved'), `${n(c.compactor.savedTokens)} ${t('usage.summary.tokens')}${c.compactor.percent != null ? ` (${c.compactor.percent}%)` : ''}`]);
    if (w) items.push([t('usage.summary.compactorWindow'), t('usage.summary.compactorWindowOf', { model: w.modelId, window: n(w.contextWindow) })]);
    items.push([t('usage.summary.compactorSummaryCost'), formatCallCost(c.compactor.summaryCostUsd)]);
  }
  if (c.cache) {
    items.push([t('usage.summary.cacheRead'), n(c.cache.readTokens)]);
    if (c.cache.savedUsd != null) items.push([t('usage.summary.cacheSaved'), formatCallCost(c.cache.savedUsd)]);
  }
  return (
    <>
      <Sentence>
        {c.billing === 'subscription'
          ? t('usage.summary.subscription')
          : c.costUsd != null ? <b className="mono">{formatCallCost(c.costUsd)}</b> : t('usage.summary.costUnknown')}
        {c.routing.costUsd != null && c.routing.calls.length > 0 && <span className="text-muted"> · {t('usage.summary.routingCost', { cost: formatCallCost(c.routing.costUsd) })}</span>}
      </Sentence>
      {c.quota && c.quota.length > 0 && (
        <span style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }} data-testid="summary-quota">
          {t('usage.summary.quotaAfter')}: {c.quota.map(q => {
            const pct = q.limit > 0 ? Math.round((q.used / q.limit) * 100) : null;
            const reset = q.resetsAt ? ` (${t('usage.summary.resets', { at: new Date(q.resetsAt).toLocaleString() })})` : '';
            return `${quotaWindowLabel(t, q.window)} ${pct != null ? `${pct}%` : `${n(q.used)}/${n(q.limit)}`}${reset}`;
          }).join(', ')}
        </span>
      )}
      {items.length > 0 && <Facts items={items} />}
      {c.comparison && ('gap' in c.comparison
        ? <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{t('usage.summary.comparisonTitle')}: {t(`usage.summary.gap.${c.comparison.gap}`)}</span>
        : (
          <span style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }} data-testid="summary-comparison">
            {t('usage.summary.comparison', { model: c.comparison.modelId, cost: formatCallCost(c.comparison.costUsd), delta: formatCallCost(Math.abs(c.comparison.deltaUsd)), percent: Math.round(Math.abs(c.comparison.deltaPercent) * 10) / 10 })}{' '}
            {t(c.comparison.deltaUsd >= 0 ? 'usage.summary.cheaper' : 'usage.summary.dearer')}{/* savings.ts: positive delta = served traffic cheaper */}
          </span>
        ))}
    </>
  );
}

function RoutingCalls({ calls }: { calls: CallSummary['cost']['routing']['calls'] }) {
  const { t } = useTranslation();
  const rowLink = useRowLink();
  if (calls.length === 0) return null;
  return (
    <div className="table-wrap" data-testid="summary-routing-calls" style={{ marginTop: 8 }}>
      <table>
        <thead>
          <tr>
            <th>{t('usage.summary.routingCalls.purpose')}</th><th>{t('usage.record.fields.model')}</th>
            <th style={{ textAlign: 'right' }}>{t('usage.summary.routingCalls.tokens')}</th>
            <th style={{ textAlign: 'right' }}>{t('usage.summary.routingCalls.cost')}</th>
            <th style={{ textAlign: 'right' }}>{t('usage.record.fields.latency')}</th>
            <th>{t('usage.record.fields.outcome')}</th>
          </tr>
        </thead>
        <tbody>
          {calls.map(c => (
            <tr key={c.recordId} {...rowLink(`/dashboard/usage/${c.recordId}`)}>
              <td>{c.purpose ? routingPurposeLabel(t, c.purpose) : '—'}</td>
              <td className="mono">{c.modelId}</td>
              <td style={{ textAlign: 'right' }}>{formatTokens(c.inputTokens)} / {formatTokens(c.outputTokens)}</td>
              <td style={{ textAlign: 'right' }}>{formatCallCost(c.costUsd)}</td>
              <td style={{ textAlign: 'right' }}>{formatDuration(c.latencyMs)}</td>
              <td>{t(`timeline.outcomes.${c.outcome}`, { defaultValue: c.outcome })}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CallSummaryCard({ record }: { record: UsageRecord }) {
  const { t } = useTranslation();
  const s = record.summary;
  if (!s) return null;
  return (
    <div className="card" style={{ padding: 24 }} data-testid="call-summary">
      <h3 style={{ margin: '0 0 12px', fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
        {t('usage.summary.title')}
      </h3>
      {s.parent ? (
        <Row label={t('usage.summary.rows.parent')} testId="summary-parent">
          <Sentence>
            {t('usage.summary.ownCall')}{' '}
            {s.parent.recordId ? <Link to={`/dashboard/usage/${s.parent.recordId}`}>{t('usage.summary.openRequest')}</Link> : <Link to={`/dashboard/usage/${s.parent.traceId}`}>{t('usage.summary.openRequest')}</Link>}
          </Sentence>
        </Row>
      ) : (
        <>
          <Row label={t('usage.summary.rows.request')} testId="summary-request">{requestRow(t, s)}</Row>
          <Row label={t('usage.summary.rows.decision')} testId="summary-decision">{decisionRow(t, s, record)}</Row>
        </>
      )}
      <Row label={t('usage.summary.rows.response')} testId="summary-response">{responseRow(t, s)}</Row>
      <Row label={t('usage.summary.rows.cost')} testId="summary-cost">
        {costRows(t, s, record)}
        <RoutingCalls calls={s.cost.routing.calls} />
      </Row>
    </div>
  );
}
