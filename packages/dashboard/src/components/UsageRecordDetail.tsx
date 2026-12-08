import { useTranslation } from 'react-i18next';
import { policyWord, traceWord } from '../utils/traceWords';
import { errorCodeLabel, localizeRuleText, piiEntityName } from './TraceEntryRenderer';
import { routingPurposeLabel } from './RoutingPoliciesEditor';
import { requestTypeLabel, uncachedInputTokens } from '@routerly/shared';
import { AuxiliaryBadge } from './AuxiliaryBadge';
import type { Router, UsageRecord } from '../api';
import { tokenLabel } from '../utils/tokenLabel';
import { TraceLog } from './TraceLog';
import { TraceCounters } from './TraceSummary';
import { CallSummaryCard } from './CallSummaryCard';
import { Field } from './DetailField';

/** One usage record in full: shared by the record page and the inline detail of the Usage list (ROUT-846). */
export function UsageRecordDetail({ record, routers }: { record: UsageRecord; routers: Router[] }) {
  const { t } = useTranslation();
  const router = routers.find(p => p.id === record.routerId);
  const isRouting = (record.callType ?? 'completion') === 'routing';
  const totalTokens = record.inputTokens + record.outputTokens;
  // A provider that reported no counts is unknown, not 0 (ROUT-663).
  const tokenValue = (n: number) => record.tokensUnknown ? t('usage.record.sections.tokensUnknown') : n.toLocaleString();
  // A cache value nobody reported is "n/a"; a reported 0 is 0 (ROUT-1135).
  const cacheValue = (n: number | undefined) => n === undefined ? t('usage.record.sections.tokensUnknown') : n.toLocaleString();
  const recap = record.trace?.find(e => e.message === 'trace:recap');
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, maxWidth: 900, overflowWrap: 'anywhere' }}>

      {/* Summary: what was asked, chosen, answered and spent, from the service (ROUT-1104) */}
      <CallSummaryCard record={record} />

      {/* Model change: the conversation's cached context was on another model and was written again here (ROUT-1108) */}
      {record.cacheSwitch && (
        <div className="card" style={{ padding: 24 }} data-testid="cache-switch-block">
          <h3 style={{ margin: '0 0 20px', fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            {t('usage.record.sections.cacheSwitch')}
          </h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(200px, 100%), 1fr))', gap: 20 }}>
            <Field label={t('usage.record.cacheSwitch.from')} value={record.cacheSwitch.fromModel} mono />
            <Field label={t('usage.record.cacheSwitch.context')} value={record.cacheSwitch.contextTokens.toLocaleString()} />
            <Field label={t('usage.record.cacheSwitch.rewritten')} value={record.cacheSwitch.rewrittenTokens == null ? t('usage.record.cacheSwitch.unknown') : record.cacheSwitch.rewrittenTokens.toLocaleString()} />
            <Field label={t('usage.record.cacheSwitch.cost')} value={record.cacheSwitch.cost == null ? t('usage.record.cacheSwitch.unknown') : `$${record.cacheSwitch.cost.toFixed(6)}`} />
            <Field label={t('usage.record.cacheSwitch.reason')} value={t('usage.record.cacheSwitch.reasonModelChange')} />
            {/* ROUT-1266: why the inertia hold ended before this call; a reason we do not know yet is n/a, never the raw key. */}
            {record.cacheSwitch.pinReleased && (
              <Field
                label={t('usage.record.cacheSwitch.pinReleased')}
                value={t(`usage.record.cacheSwitch.pinReleasedReasons.${record.cacheSwitch.pinReleased}`, { defaultValue: t('usage.record.cacheSwitch.unknown') })}
              />
            )}
          </div>
        </div>
      )}

      {/* Details: what the summary does not say, in one card */}
      <div className="card" style={{ padding: 24 }} data-testid="call-details">
        <h3 style={{ margin: '0 0 20px', fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
          {t('usage.record.sections.details')}
        </h3>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(200px, 100%), 1fr))', gap: 20 }}>
          <Field label={t('usage.record.fields.recordId')} value={record.id} mono />
          <Field label={t('usage.record.fields.router')} value={router ? router.name : <span className="mono" style={{ fontSize: '0.82rem' }}>{record.routerId}</span>} />
          {/* Which of the router's tokens the call came in on. Older records carry none. */}
          {record.tokenId && (
            <Field
              label={t('usage.record.fields.token')}
              value={(() => {
                const tk = router?.tokens?.find(x => x.id === record.tokenId);
                return tk ? tokenLabel(tk) : <span className="mono" style={{ fontSize: '0.82rem' }}>{record.tokenId}</span>;
              })()}
            />
          )}
          {/* Only a failed attempt has a status; one that failed without one says unknown, never a guess (ROUT-1098). */}
          {(record.errorStatus !== undefined || (record.outcome !== 'success' && record.outcome !== 'blocked')) && (
            <Field label={t('usage.record.fields.httpStatus')} value={record.errorStatus !== undefined ? <span className="mono" data-testid="record-http-status">{record.errorStatus}</span> : <span data-testid="record-http-status">{t('usage.record.fields.httpStatusUnknown')}</span>} />
          )}
          <Field label={t('usage.record.fields.callType')} value={<><span className={`badge ${isRouting ? 'badge-router' : 'badge-completion'}`}>{t(`usage.page.callerBadge.${record.callType ?? 'completion'}`)}</span>{isRouting && record.purpose && <> <span className="badge badge-neutral" data-testid="record-routing-purpose">{routingPurposeLabel(t, record.purpose)}</span></>}</>} />
          {/* Records written before requestType existed were all chat calls. */}
          <Field label={t('usage.record.fields.requestType')} value={requestTypeLabel(record.requestType ?? 'chat')} />
          {record.auxiliary && <Field label={t('usage.record.fields.auxiliary')} value={<AuxiliaryBadge kind={record.auxiliary} />} />}
          <Field label={t('usage.record.fields.timestamp')} value={new Date(record.timestamp).toISOString()} mono />
          <Field label={t('usage.record.fields.ttft')} value={record.ttftMs != null ? `${record.ttftMs} ms` : '—'} />
          <Field label={t('usage.record.fields.tokensPerSec')} value={record.tokensUnknown ? t('usage.record.sections.tokensUnknown') : record.tokensPerSec != null ? `${record.tokensPerSec} tok/s` : '—'} />
          <Field label={t('usage.record.fields.inputTokens')} value={tokenValue(record.inputTokens)} />
          <Field label={t('usage.record.fields.cacheRead')} value={cacheValue(record.cachedInputTokens)} />
          <Field label={t('usage.record.fields.cacheWrite')} value={cacheValue(record.cacheCreationInputTokens)} />
          <Field label={t('usage.record.fields.uncachedInput')} value={cacheValue(uncachedInputTokens(record))} />
          <Field label={t('usage.record.fields.outputTokens')} value={tokenValue(record.outputTokens)} />
          <Field label={t('usage.record.fields.totalTokens')} value={tokenValue(totalTokens)} />
          <Field label={t('usage.record.fields.costUsd')} value={<span className="mono">{record.cost != null ? `$${record.cost.toFixed(8)}`
            // No token count means no cost to compute: same "n/a" as the tokens and the summary (ROUT-663).
            : record.tokensUnknown ? t('usage.record.sections.tokensUnknown') : t('usage.record.fields.costUnknown')}</span>} />
          {record.guardrailTriggered && (
            <Field label={t('usage.record.fields.guardrailTriggered')} value={localizeRuleText(t, record.guardrailTriggered)} />
          )}
          {record.blockedBy && (
            <Field label={t('usage.record.fields.blockedBy')} value={localizeRuleText(t, record.blockedBy)} />
          )}
          {record.piiRedacted && record.piiRedacted.length > 0 && (
            <Field label={t('usage.record.fields.piiRedacted')} value={record.piiRedacted.map(e => piiEntityName(t, e)).join(', ')} />
          )}
          {record.sessionId && (
            <Field label={t('usage.record.fields.sessionId')} value={record.sessionId} mono />
          )}
          {record.endUserId && (
            <Field label={t('usage.record.fields.endUser')} value={record.endUserId} mono />
          )}
          {record.tags && Object.keys(record.tags).length > 0 && (
            <Field label={t('usage.record.fields.tags')} value={Object.entries(record.tags).map(([k, v]) => `${k}: ${v}`).join(', ')} />
          )}
        </div>
        {record.errorMessage && (
          <div style={{ marginTop: 20, padding: '12px 16px', background: 'rgba(239,68,68,0.07)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: 8 }}>
            <div style={{ fontSize: '0.72rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--danger)', marginBottom: 6 }}>
              {t('usage.record.errorMessage')}
            </div>
            <pre style={{ margin: 0, fontSize: '0.82rem', color: 'var(--danger)', whiteSpace: 'pre-wrap', fontFamily: 'monospace' }}>
              {errorCodeLabel(t, record.errorMessage)}
            </pre>
          </div>
        )}
        {/* The counters the old summary showed: guardrails, PII, optimizers, compactor, router overhead, attempt errors */}
        {recap && <div style={{ marginTop: 20, display: 'flex', flexDirection: 'column', gap: 12 }}><TraceCounters d={recap.details ?? {}} /></div>}
      </div>

      {/* Compactor: what the router did to fit the request into the model window */}
      {record.compactor && (
        <div className="card" style={{ padding: 24 }} data-testid="compactor-block">
          <h3 style={{ margin: '0 0 20px', fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            {t('usage.record.sections.compactor')}
          </h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(200px, 100%), 1fr))', gap: 20 }}>
            <Field label={t('usage.record.compactor.outcome')} value={traceWord(t, 'compactorOutcome', record.compactor.outcome)} />
            <Field label={t('usage.record.compactor.model')} value={record.compactor.modelId} mono />
            <Field label={t('usage.record.compactor.window')} value={record.compactor.contextWindow.toLocaleString()} />
            <Field label={t('usage.record.compactor.target')} value={record.compactor.target.toLocaleString()} />
            <Field label={t('usage.record.compactor.tokens')} value={`${record.compactor.tokensBefore.toLocaleString()} → ${record.compactor.tokensAfter.toLocaleString()}`} />
            {record.compactor.promptCache && (
              <Field label={t('common.trace.optimizerCache.title')} value={t(`common.trace.optimizerCache.mode.${record.compactor.promptCache}`)} />
            )}
            {record.compactor.cacheRewrite && (
              <Field label={t('usage.record.compactor.cacheRewrite')} value={t('callConfig.trace.yes')} />
            )}
            {record.compactor.summary && (
              <>
                <Field label={t('usage.record.compactor.summaryModel')} value={record.compactor.summary.modelId} mono />
                <Field
                  label={t('usage.record.compactor.summaryCost')}
                  value={record.compactor.summary.cached ? t('usage.record.compactor.summaryCached') : `$${record.compactor.summary.costUsd.toFixed(6)}`}
                />
              </>
            )}
          </div>
          {record.compactor.steps.length === 0 ? (
            <p style={{ margin: '20px 0 0', fontSize: '0.82rem', color: 'var(--text-muted)' }}>{t('usage.record.compactor.noSteps')}</p>
          ) : (
            <div className="table-wrap" style={{ marginTop: 20 }}>
              <table>
                <thead>
                  <tr>
                    <th>{t('usage.record.compactor.step')}</th>
                    <th>{t('usage.record.compactor.outcome')}</th>
                    <th style={{ textAlign: 'right' }}>{t('usage.record.compactor.tokens')}</th>
                  </tr>
                </thead>
                <tbody>
                  {record.compactor.steps.map((s, i) => (
                    <tr key={`${s.id}-${i}`}>
                      <td>{policyWord(t, s.id)}{s.cached ? ` (${t('usage.record.compactor.summaryCached')})` : ''}</td>
                      <td style={{ color: s.outcome === 'applied' ? 'var(--success)' : s.outcome === 'failed' ? 'var(--danger)' : 'var(--text-muted)' }}>{traceWord(t, 'compactorOutcome', s.outcome)}</td>
                      <td style={{ textAlign: 'right' }}>{s.tokensBefore.toLocaleString()} → {s.tokensAfter.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Trace Log */}
      <div className="card" style={{ padding: 24 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
          <h3 style={{ margin: 0, fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            {t('usage.record.sections.traceLog')}
          </h3>
          {record.trace && (
            <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
              {t('usage.record.eventCount', { count: record.trace.length })}
            </span>
          )}
        </div>

        {!record.trace || record.trace.length === 0 ? (
          <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--text-muted)', fontStyle: 'italic' }}>
            {t('usage.record.noTrace')}
          </p>
        ) : (
          <TraceLog entries={record.trace} />
        )}
      </div>

    </div>
  );
}
