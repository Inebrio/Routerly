import { useTranslation } from 'react-i18next';
import type { CallSummary } from '@routerly/shared';
import type { MaskedExperiment, Router, UsageRecord } from '../api';
import { TraceLog } from './TraceLog';
import { CallSummaryCard } from './CallSummaryCard';
import { CostSection, DecisionSection, ExperimentSection, OptimizationsSection, ParentSection, ProviderSection, ReasoningSection, RequestSection, TechnicalSection } from './CallDetailSections';

/** What the record alone can tell when it has no summary: the sections then say "not recorded" for the rest. */
function legacySummary(record: UsageRecord): CallSummary {
  return {
    recordId: record.id, callType: record.callType ?? 'completion',
    response: {
      outcome: record.outcome, outputTokens: record.tokensUnknown ? null : record.outputTokens, providerMs: record.latencyMs,
      totalMs: null, totalUnavailable: 'no_trace', tokensPerSec: null, tokensPerSecUnavailable: 'not_recorded', routingMs: null, modelId: record.modelId,
    },
    cost: {
      billing: record.billing === 'subscription' ? 'subscription' : 'pay_per_use', costUsd: record.cost ?? null,
      routing: { calls: [], costUsd: null }, requestTotalUsd: null, requestTotalExcludes: [], requestTotalCalls: 1,
    },
  };
}

/**
 * One usage record in full, in levels (ROUT-1298): summary, then Request, Router decision, Provider call, Optimizations,
 * Cost and Technical data, then the trace. Shared by the record page and the side panel of the Usage list (ROUT-846, ROUT-991).
 */
export function UsageRecordDetail({ record, routers, experiments = [] }: { record: UsageRecord; routers: Router[]; experiments?: MaskedExperiment[] }) {
  const { t } = useTranslation();
  const s = record.summary ?? legacySummary(record);
  const own = !!s.parent;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, maxWidth: 900, overflowWrap: 'anywhere' }}>
      <CallSummaryCard summary={s} />
      {own ? <ParentSection s={s} record={record} /> : <><RequestSection s={s} /><ExperimentSection s={s} routers={routers} /><DecisionSection s={s} record={record} /></>}
      <ProviderSection s={s} record={record} />
      <ReasoningSection s={s} record={record} />
      {!own && <OptimizationsSection s={s} record={record} />}
      <CostSection s={s} record={record} />
      <TechnicalSection s={s} record={record} routers={routers} experiments={experiments} />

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
