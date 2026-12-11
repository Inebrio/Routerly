/**
 * CallSummaryCard — the top of the call detail (ROUT-1104, ROUT-1298): the four things to know at a glance, as labelled
 * facts: the model (asked → served), the outcome, the total latency and the total of the request. Each label links to
 * the section that breaks the figure down; the figures themselves live only here. Everything is read from `record.summary`,
 * computed by the service (ROUT-1103): this card words the codes and numbers, it computes nothing. A figure the service
 * could not know says why, never 0.
 */
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import type { CallSummary } from '@routerly/shared';
import { Facts, type FactItem } from './Facts';
import { Metric, Unavailable } from './CallDetailSections';
import { formatDuration } from '../utils/traceUtils';
import { CostValue } from './CostValue';

const Model = ({ id }: { id: string }) => <span className="mono">{id}</span>;

export function CallSummaryCard({ summary: s }: { summary: CallSummary }) {
  const { t } = useTranslation();
  const own = !!s.parent;
  const requested = s.request?.model;
  const notServed = s.decision?.reason === 'not_served';
  const served = s.decision?.servedModel ?? s.response.modelId;
  // The service says whether the served model is not the one asked for, also when the client named none this router serves.
  const differs = !own && !notServed && !!requested && s.decision?.changed === true;
  const r = s.response;

  const model = notServed
    ? <>{requested && <><Metric name="model.requested"><Model id={requested} /></Metric> → </>}{t('usage.detail.summary.noModelCalled')}</>
    : (
      <>
        {differs && <><Metric name="model.requested"><Model id={requested!} /></Metric> → </>}
        {!own && !requested && <><span style={{ fontWeight: 400 }}>{t('usage.detail.summary.chosenByRouter')}</span> → </>}
        <Metric name="model.served"><Model id={served} /></Metric>
        {differs && (
          <span className="badge badge-warning" data-testid="summary-changed" style={{ marginLeft: 8, display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'normal' }}>
            <AlertTriangle size={12} aria-hidden /> {t('usage.detail.summary.differs')}
          </span>
        )}
      </>
    );

  const total = r.totalMs != null
    ? <Metric name="latency.total">{formatDuration(r.totalMs)}</Metric>
    : (
      <Metric name="latency.total">
        <Unavailable code={r.totalUnavailable ?? 'no_trace'} />
        {s.parent && <> <Link to={`/dashboard/usage/${s.parent.recordId ?? s.parent.traceId}`}>{t('usage.summary.openRequest')}</Link></>}
      </Metric>
    );

  const c = s.cost;
  let money: ReactNode;
  let moneyLabel = t('usage.detail.summary.requestTotal');
  let moneyMetric = 'cost.requestTotal';
  if (own) { moneyLabel = t('usage.detail.summary.callCost'); moneyMetric = 'cost.call'; }
  const amount = own ? c.costUsd : c.requestTotalUsd;
  // A subscription adds quota, not dollars: the service total leaves it out, so it is said in words, never $0.
  const quota = own ? c.billing === 'subscription' : c.requestTotalExcludes.includes('subscription');
  if (quota && amount) money = <CostValue usd={amount} subscriptionCalls={1} />;
  else if (quota) money = <CostValue usd={amount ?? 0} billing="subscription" />;
  else if (amount != null) money = <CostValue usd={amount} />;
  else money = <Unavailable code="cost_unknown" />;

  const outcomeClass = r.outcome === 'success' ? 'badge-success' : r.outcome === 'blocked' ? 'badge-warning' : 'badge-error';
  const items: FactItem[] = [
    [t('usage.detail.summary.model'), model, undefined, own ? '#call-provider' : '#call-decision'],
    [t('usage.record.fields.outcome'), <Metric name="outcome"><span className={`badge ${outcomeClass}`}>{t(`timeline.outcomes.${r.outcome}`, { defaultValue: r.outcome })}</span></Metric>, undefined, '#call-provider'],
    [t('usage.detail.summary.totalLatency'), total, t('usage.detail.summary.totalLatencyHint'), '#call-provider'],
    [moneyLabel, <Metric name={moneyMetric}>{money}</Metric>, own ? undefined : t('usage.detail.summary.requestTotalHint'), own ? undefined : '#call-cost'],
  ];
  return (
    <div className="card" style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 12 }} data-testid="call-summary">
      <h3 style={{ margin: '0 0 8px', fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
        {t('usage.summary.title')}
      </h3>
      <Facts items={items} />
    </div>
  );
}
