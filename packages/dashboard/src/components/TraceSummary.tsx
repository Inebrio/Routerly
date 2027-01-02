/**
 * TraceSummary — the synthetic level of the trace.
 *
 * Renders the `trace:recap` entry the service emits at the end of every request:
 * one glance that says how the call went, what it cost, and which parts of the
 * pipeline had something to say. The detail lives one level below, in TraceLog.
 *
 * Everything here is read from the recap. Nothing is recomputed from the other
 * entries, so this card can never disagree with them.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { errorCodeLabel, localizeRuleText } from './TraceEntryRenderer';
import { AlertTriangle, CheckCircle2, ChevronRight, Minimize2, Route, ShieldAlert, ShieldCheck, Sparkles, XCircle } from 'lucide-react';
import type { TraceEntry } from '../api';
import { formatCost, formatDuration, formatTokens, formatTokensPerSec } from '../utils/traceUtils';
import { isCaptureMode } from '../utils/captureMode';
import { CostValue } from './CostValue';
import { traceWord } from '../utils/traceWords';

// Fixed placeholders shown instead of real measured timings while capturing documentation
// screenshots: the real values are wall-clock derived (measured round-trip to the provider)
// and differ between two runs of the same commit. See ../utils/captureMode.
const CAPTURE_DURATION_MS = 420;
const CAPTURE_LATENCY_MS = 380;
const CAPTURE_TTFT_MS = 140;
const CAPTURE_TOKENS_PER_SEC = 52;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const obj = (v: unknown): Record<string, unknown> | null =>
  v != null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

type Outcome = { key: 'ok' | 'blocked' | 'error' | 'incomplete'; color: string; icon: typeof CheckCircle2 };

/** A request that reached no outcome at all reads as incomplete, same as the recap. */
const INCOMPLETE: Outcome = { key: 'incomplete', color: '#f59e0b', icon: AlertTriangle };

const OUTCOMES: Record<string, Outcome> = {
  ok:         { key: 'ok',      color: '#10b981', icon: CheckCircle2 },
  blocked:    { key: 'blocked', color: '#ef4444', icon: ShieldAlert },
  error:      { key: 'error',   color: '#ef4444', icon: XCircle },
  incomplete: INCOMPLETE,
};

function Metric({ label, value, accent }: { label: string; value: string; accent?: string }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <span style={{ fontSize: '0.62rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)' }}>
        {label}
      </span>
      <span style={{ fontSize: '0.9rem', fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: accent ?? 'var(--text-primary)' }}>
        {value}
      </span>
    </div>
  );
}

/** One pipeline concern: an icon, a title, and the counters it reported. */
function Section({ icon: Icon, title, color, items }: {
  icon: typeof ShieldCheck; title: string; color: string; items: Array<[string, ReactNode]>;
}) {
  return (
    <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', padding: '8px 12px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
        <Icon size={12} style={{ color, flexShrink: 0 }} />
        <span style={{ fontSize: '0.65rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color }}>{title}</span>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px' }}>
        {items.map(([label, value]) => (
          <span key={label} style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
            {label} <span style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: 'var(--text-primary)' }}>{value}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

/** The counters of the pipeline concerns (guardrails, PII, optimizers, compactor, router overhead) and the errors, read from the recap. Shared by the Playground card and the call detail. */
export function TraceCounters({ d }: { d: Record<string, unknown> }) {
  const { t } = useTranslation();
  const guardrails = obj(d.guardrails);
  const pii = obj(d.pii);
  const optimizers = obj(d.optimizers);
  const compactor = obj(d.compactor);
  const overhead = obj(d.overhead);
  const errors = Array.isArray(d.errors) ? (d.errors as Array<Record<string, unknown>>) : [];
  return (
    <>
    {(guardrails || pii || optimizers || compactor || overhead) && (
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
        {guardrails && (
          <Section
            icon={guardrails.blockedBy ? ShieldAlert : ShieldCheck}
            title={t('common.trace.summary.guardrails')}
            color={guardrails.blockedBy ? '#ef4444' : '#fb923c'}
            items={[
              // No counters when nothing was evaluated (a judge over budget): not measured is not 0.
              ...(num(guardrails.rules) !== null ? [
                [t('common.trace.summary.rules'), String(guardrails.rules)] as [string, string],
                [t('common.trace.summary.triggered'), String(num(guardrails.triggered) ?? 0)] as [string, string],
                [t('common.trace.summary.skipped'), String(num(guardrails.skipped) ?? 0)] as [string, string],
              ] : []),
              ...((num(guardrails.injected) ?? 0) > 0 ? [[t('common.trace.summary.injected'), String(guardrails.injected)] as [string, string]] : []),
              // `true` = blocked by a rule the recap does not name.
              ...(guardrails.blockedBy ? [[t('common.trace.summary.blockedBy'), typeof guardrails.blockedBy === 'string' ? errorCodeLabel(t, localizeRuleText(t, guardrails.blockedBy)) : t('callConfig.trace.yes')] as [string, string]] : []),
            ]}
          />
        )}
        {pii && (
          <Section
            icon={ShieldCheck}
            title={t('common.trace.summary.pii')}
            color="#34d399"
            items={[
              [t('common.trace.summary.request'), String(num(pii.request) ?? 0)],
              [t('common.trace.summary.response'), String(num(pii.response) ?? 0)],
            ]}
          />
        )}
        {optimizers && (
          <Section
            icon={Sparkles}
            title={t('common.trace.summary.optimizers')}
            color="#a78bfa"
            items={[
              [t('common.trace.summary.steps'), String(num(optimizers.steps) ?? 0)],
              [t('common.trace.summary.applied'), String(num(optimizers.applied) ?? 0)],
              ...((num(optimizers.rolledBack) ?? 0) > 0 ? [[t('common.trace.summary.rolledBack'), String(optimizers.rolledBack)] as [string, string]] : []),
              [t('common.trace.summary.saved'), t('common.trace.tok', { value: formatTokens(num(optimizers.savedTokens) ?? 0) })],
            ]}
          />
        )}
        {compactor && (
          <Section
            icon={Minimize2}
            title={t('common.trace.summary.compactor')}
            color="#2dd4bf"
            items={[
              [t('common.trace.summary.outcome'), str(compactor.outcome) ? traceWord(t, 'compactorOutcome', compactor.outcome) : '—'],
              [t('common.trace.summary.model'), str(compactor.modelId) ?? '—'],
              [t('common.trace.summary.tokens'), `${formatTokens(num(compactor.tokensBefore) ?? 0)} → ${formatTokens(num(compactor.tokensAfter) ?? 0)}`],
              [t('common.trace.summary.steps'), `${num(compactor.applied) ?? 0}/${num(compactor.steps) ?? 0}`],
              [t('common.trace.summary.saved'), t('common.trace.tok', { value: formatTokens(num(compactor.savedTokens) ?? 0) })],
              ...((num(compactor.checks) ?? 0) > 1 ? [[t('common.trace.summary.checks'), String(compactor.checks)] as [string, string]] : []),
              ...(compactor.cacheRewrite === true ? [[t('common.trace.compactor.cacheRewrite'), t('callConfig.trace.yes')] as [string, string]] : []),
            ]}
          />
        )}
        {overhead && (
          <Section
            icon={Route}
            title={t('common.trace.summary.routerOverhead')}
            color="#8b5cf6"
            items={[
              [t('common.trace.summary.calls'), String(num(overhead.calls) ?? 0)],
              [t('common.trace.summary.cost'), <CostValue usd={num(overhead.costUsd)} billing={overhead.billing === 'subscription' ? 'subscription' : undefined} format={formatCost} />],
            ]}
          />
        )}
      </div>
    )}

    {errors.length > 0 && (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {errors.map((err, i) => (
          <div key={i} style={{
            display: 'flex', alignItems: 'flex-start', gap: 6,
            background: 'rgba(239,68,68,0.07)', border: '1px solid rgba(239,68,68,0.25)',
            borderRadius: 'var(--radius-sm)', padding: '6px 10px',
            fontSize: '0.78rem', color: 'var(--danger)', fontFamily: 'monospace',
          }}>
            <XCircle size={12} style={{ flexShrink: 0, marginTop: 2 }} />
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><strong>{str(err.model) ?? t('common.trace.summary.unknown')}</strong>: {str(err.error) ?? t('common.trace.summary.unknown')}</span>
          </div>
        ))}
      </div>
    )}
    </>
  );
}

/**
 * @param collapsible turn the card into the turn itself: the header stays visible
 *   and clicking it folds everything below, `children` included. A turn still
 *   streaming has no recap yet, and neither has a trace recorded before 0.4.0 —
 *   the card then shows what it knows and keeps the detail reachable.
 * @param defaultOpen whether it starts unfolded (the newest turn does).
 * @param children the detail of this turn, rendered inside the card.
 */
export function TraceSummary({ trace, turn, collapsible = false, defaultOpen = true, children }: {
  trace: TraceEntry[] | undefined;
  turn?: number;
  collapsible?: boolean;
  defaultOpen?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const recap = trace?.find(e => e.message === 'trace:recap');
  // Standalone, with nothing to summarise, the card has nothing to say.
  if (!recap && !collapsible) return null;

  const d = recap?.details ?? {};
  const status = OUTCOMES[str(d.outcome) ?? ''] ?? INCOMPLETE;
  const StatusIcon = status.icon;
  const tokens = obj(d.tokens);
  // Web providers report no usage: the recap marks it and the card says "n/a", never 0 (ROUT-663).
  const unknown = d.tokensUnknown === true ? t('usage.record.sections.tokensUnknown') : null;
  const subscription = d.billing === 'subscription';
  // No recap (a turn still streaming, or a trace older than 0.4.0): the cost is not known yet, so none is written.
  const usd = recap ? num(d.costUsd) : undefined;
  const cached = num(tokens?.cachedInput) ?? 0;
  const attempts = num(d.attempts) ?? 0;

  const frame = {
    background: 'var(--bg-elevated)',
    border: `1px solid ${status.color}55`,
    borderRadius: 8,
    overflow: 'hidden',
  };

  const header = (
      <div style={{
        display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
        padding: '10px 14px',
        background: `${status.color}14`,
        borderBottom: '1px solid var(--border)',
      }}>
        {collapsible && (
          <ChevronRight className="trace-turn-chevron" size={13} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
        )}
        {turn != null && (
          <span style={{ fontSize: '0.68rem', fontWeight: 700, letterSpacing: '0.04em', color: 'var(--text-muted)' }}>
            {t('common.trace.summary.turn', { n: turn })}
          </span>
        )}
        <StatusIcon size={15} style={{ color: status.color, flexShrink: 0 }} />
        <span style={{ fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em', color: status.color }}>
          {t(`common.trace.summary.status.${status.key}`)}
        </span>
        {str(d.model) && (
          <span style={{ fontSize: '0.82rem', fontFamily: 'monospace', fontWeight: 600, minWidth: 0, overflowWrap: 'anywhere', color: 'var(--text-primary)' }}>
            {str(d.model)}
          </span>
        )}
        {str(d.provider) && (
          <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{str(d.provider)}</span>
        )}
        {attempts > 1 && (
          <span style={{ fontSize: '0.68rem', fontWeight: 600, color: '#f59e0b', background: 'rgba(245,158,11,0.14)', border: '1px solid rgba(245,158,11,0.3)', padding: '1px 7px', borderRadius: 99 }}>
            {t('common.trace.summary.attempts', { n: attempts })}
          </span>
        )}
        <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
            {formatDuration(isCaptureMode() ? CAPTURE_DURATION_MS : num(d.durationMs))}
          </span>
          {/* An unknown cost reads n/a, never a green $0.000 (ROUT-986); a subscription says so (ROUT-1351). A turn with no recap shows no cost. */}
          <span
            style={{ fontSize: '0.78rem', fontWeight: 600, color: unknown || usd === undefined || usd === null || subscription ? 'var(--text-muted)' : '#4ade80', fontVariantNumeric: 'tabular-nums' }}
          >
            {unknown ?? <CostValue usd={usd} billing={subscription ? 'subscription' : undefined} format={formatCost} />}
          </span>
        </span>
      </div>
  );

  const body = (
      <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 12 }}>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 12 }}>
          <Metric
            label={t('common.trace.summary.tokens')}
            value={unknown ?? (tokens ? `${formatTokens(num(tokens.input))} / ${formatTokens(num(tokens.output))}` : '—')}
          />
          {cached > 0 && <Metric label={t('common.trace.summary.cached')} value={formatTokens(cached)} accent="#38bdf8" />}
          <Metric label={t('common.trace.summary.latency')} value={formatDuration(isCaptureMode() ? CAPTURE_LATENCY_MS : num(d.latencyMs))} />
          <Metric label={t('common.trace.summary.ttft')} value={formatDuration(isCaptureMode() ? CAPTURE_TTFT_MS : num(d.ttftMs))} />
          <Metric label={t('common.trace.summary.speed')} value={unknown ?? formatTokensPerSec(isCaptureMode() ? CAPTURE_TOKENS_PER_SEC : num(d.tokensPerSec))} />
        </div>

        <TraceCounters d={d} />

        {children}

      </div>
  );

  if (!collapsible) return <div style={frame}>{header}{body}</div>;

  return (
    <details className="trace-turn" open={defaultOpen} style={frame}>
      <summary>{header}</summary>
      {body}
    </details>
  );
}
