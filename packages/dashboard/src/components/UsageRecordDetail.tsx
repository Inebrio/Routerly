import { useTranslation } from 'react-i18next';
import { policyWord, traceWord } from '../utils/traceWords';
import { localizeRuleText, piiEntityName } from './TraceEntryRenderer';
import { requestTypeLabel, uncachedInputTokens } from '@routerly/shared';
import { AuxiliaryBadge } from './AuxiliaryBadge';
import type { Router, UsageRecord } from '../api';
import { tokenLabel } from '../utils/tokenLabel';
import { TraceLog } from './TraceLog';
import { TraceSummary } from './TraceSummary';
import { CallSettingsText, CallSkippedText } from './CallConfigEditor';

function Field({ label, value, mono = false }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span style={{ fontSize: '0.72rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)' }}>
        {label}
      </span>
      <span style={{ fontSize: '0.9rem', color: 'var(--text-primary)', fontFamily: mono ? 'monospace' : 'inherit', overflowWrap: 'anywhere' }}>
        {value}
      </span>
    </div>
  );
}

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
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, maxWidth: 900, overflowWrap: 'anywhere' }}>

      {/* Summary: what the whole request did, in one card */}
      <TraceSummary trace={record.trace} />

      {/* Identity */}
      <div className="card" style={{ padding: 24 }}>
        <h3 style={{ margin: '0 0 20px', fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
          {t('usage.record.sections.identity')}
        </h3>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(260px, 100%), 1fr))', gap: 20 }}>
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
          <Field label={t('usage.record.fields.model')} value={record.modelId} mono />
          <Field
            label={t('usage.record.fields.callType')}
            value={
              <span style={{
                display: 'inline-block', fontSize: '0.78rem', fontWeight: 600,
                padding: '2px 10px', borderRadius: 99,
                background: isRouting ? 'rgba(99,102,241,0.12)' : 'rgba(59,130,246,0.12)',
                color: isRouting ? 'var(--accent)' : 'var(--primary)',
              }}>
                {t(`usage.page.callerBadge.${record.callType ?? 'completion'}`)}
              </span>
            }
          />
          {/* Records written before requestType existed were all chat calls. */}
          <Field label={t('usage.record.fields.requestType')} value={requestTypeLabel(record.requestType ?? 'chat')} />
          {record.auxiliary && <Field label={t('usage.record.fields.auxiliary')} value={<AuxiliaryBadge kind={record.auxiliary} />} />}
        </div>
      </div>

      {/* Tokens & Cost */}
      <div className="card" style={{ padding: 24 }}>
        <h3 style={{ margin: '0 0 20px', fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
          {t('usage.record.sections.tokensAndCost')}
        </h3>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(160px, 100%), 1fr))', gap: 20 }}>
          <Field label={t('usage.record.fields.inputTokens')} value={tokenValue(record.inputTokens)} />
          <Field label={t('usage.record.fields.cacheRead')} value={cacheValue(record.cachedInputTokens)} />
          <Field label={t('usage.record.fields.cacheWrite')} value={cacheValue(record.cacheCreationInputTokens)} />
          <Field label={t('usage.record.fields.uncachedInput')} value={cacheValue(uncachedInputTokens(record))} />
          <Field label={t('usage.record.fields.outputTokens')} value={tokenValue(record.outputTokens)} />
          <Field label={t('usage.record.fields.totalTokens')} value={tokenValue(totalTokens)} />
          <Field label={t('usage.record.fields.costUsd')} value={<span className="mono">{record.cost != null ? `$${record.cost.toFixed(8)}`
            // No token count means no cost to compute: same "n/a" as the tokens and the summary strip (ROUT-663).
            : record.tokensUnknown ? t('usage.record.sections.tokensUnknown') : t('usage.record.fields.costUnknown')}</span>} />
        </div>
      </div>

      {/* Performance & Outcome */}
      <div className="card" style={{ padding: 24 }}>
        <h3 style={{ margin: '0 0 20px', fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
          {t('usage.record.sections.performanceAndOutcome')}
        </h3>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(200px, 100%), 1fr))', gap: 20 }}>
          <Field label={t('usage.record.fields.latency')} value={`${record.latencyMs} ms`} />
          <Field label={t('usage.record.fields.ttft')} value={record.ttftMs != null ? `${record.ttftMs} ms` : '—'} />
          <Field label={t('usage.record.fields.tokensPerSec')} value={record.tokensUnknown ? t('usage.record.sections.tokensUnknown') : record.tokensPerSec != null ? `${record.tokensPerSec} tok/s` : '—'} />
          <Field
            label={t('usage.record.fields.outcome')}
            value={
              <span className={`badge ${record.outcome === 'success' ? 'badge-success' : record.outcome === 'blocked' ? 'badge-warning' : 'badge-error'}`}>
                {record.outcome}
              </span>
            }
          />
          <Field label={t('usage.record.fields.timestamp')} value={new Date(record.timestamp).toISOString()} mono />
          {record.callConfig && (
            <Field
              label={t('callConfig.title')}
              value={
                <span style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: '0.85rem' }}>
                  <span>
                    {t('callConfig.trace.tier')} <b>{record.callConfig.tier}</b> · {t(`callConfig.trace.source.${record.callConfig.source}`)}
                    {record.callConfig.valuesCombined && <> · <span data-testid="usage-call-config-combined">{t('callConfig.valuesCombined')}</span></>}
                  </span>
                  <CallSettingsText settings={record.callConfig.applied} />
                  <CallSkippedText skipped={record.callConfig.skipped} />
                </span>
              }
            />
          )}
          {record.routedBy === 'exception' && (
            <Field label={t('usage.record.fields.routedBy')} value={t('usage.record.routedByException')} />
          )}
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
              {record.errorMessage}
            </pre>
          </div>
        )}
      </div>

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
          </div>
        </div>
      )}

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
