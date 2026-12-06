/**
 * TraceLog — the detail level of the trace.
 *
 * Every entry the pipeline emitted, grouped by the phase that emitted it, in the
 * order the phases ran. Dense on purpose: this is the level you open when the
 * summary above says something went wrong and you need to see why.
 *
 * Only `trace:recap` is excluded: it is the summary shown above. The routing recap
 * stays in the log, inside the phase that produced it.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { TraceEntry } from '../api';
import { TraceEntryRenderer } from './TraceEntryRenderer';

// Panel names are i18n keys under common.trace.panel (translated in every locale).
const PANEL_LABEL_KEYS: Record<string, string> = {
  'router-request':  'routerRequest',
  'router-response': 'routerResponse',
  'request':         'modelRequest',
  'response':        'modelResponse',
};

const PANEL_COLORS: Record<string, string> = {
  'router-request':  '#3d75f5',
  'router-response': '#8b5cf6',
  'request':         '#3b82f6',
  'response':        '#0ea5e9',
};

/** 'request.preprocess' → 'Request · Preprocess' */
function phaseLabel(phase: string): string {
  return phase.split('.').map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' · ');
}

/** What a pre/post-processing step changed in the text, versus the previous snapshot of the same side. */
interface SnapshotDiff { changed: boolean; removed: string[]; added: string[] }

const lines = (c: unknown): string[] => JSON.stringify(c, null, 2).split('\n');

/**
 * Consecutive `content:*` snapshots (prompt side, response side) are compared in
 * the order they were emitted; the first one of each side has nothing to compare to.
 * Two fallback candidates (ROUT-945) each publish their own snapshots: when the previous
 * snapshot came from another candidate, the base is the last snapshot with no router
 * on that side, so a candidate is not shown as changing what the previous one wrote.
 */
function snapshotDiffs(entries: TraceEntry[]): Map<TraceEntry, SnapshotDiff> {
  const out = new Map<TraceEntry, SnapshotDiff>();
  const prev: Record<string, TraceEntry> = {};
  const plain: Record<string, TraceEntry> = {};
  for (const e of entries) {
    if (!e.message.startsWith('content:') || !e.content) continue;
    let before = prev[e.panel];
    if (before?.router && e.router && before.router.id !== e.router.id) before = plain[e.panel];
    prev[e.panel] = e;
    if (!e.router) plain[e.panel] = e;
    if (!before?.content) continue;
    const a = lines(before.content), b = lines(e.content);
    const inA = new Set(a), inB = new Set(b);
    const removed = a.filter(l => !inB.has(l)), added = b.filter(l => !inA.has(l));
    out.set(e, { changed: removed.length + added.length > 0 || a.length !== b.length, removed, added });
  }
  return out;
}

function SnapshotDiffView({ diff }: { diff: SnapshotDiff | undefined }) {
  const { t } = useTranslation();
  if (!diff) return null;
  if (!diff.changed) return <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', margin: '2px 0 6px' }}>{t('common.trace.noChange')}</div>;
  return (
    <pre style={{ margin: '2px 0 6px', padding: 8, fontSize: '0.75rem', whiteSpace: 'pre-wrap', background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }} aria-label={t('common.trace.changesFromPrevious')}>
      {diff.removed.map((l, i) => <div key={`r${i}`} style={{ color: 'var(--danger)' }}>- {l}</div>)}
      {diff.added.map((l, i) => <div key={`a${i}`} style={{ color: '#10b981' }}>+ {l}</div>)}
    </pre>
  );
}

/**
 * The entries of one pipeline phase, in the order the modules emitted them, each
 * stamped with the module that spoke and how far into the request it was.
 */
function PhaseSection({ phase, entries, startedAt, foldable, diffs }: {
  phase: string; entries: TraceEntry[]; startedAt: number; foldable: boolean; diffs: Map<TraceEntry, SnapshotDiff>;
}) {
  const { t } = useTranslation();
  const [folded, setFolded] = useState(foldable);
  const open = !folded;
  const modules = [...new Set(entries.map(e => e.module).filter(Boolean))] as string[];
  const last = entries[entries.length - 1]?.at;
  const first = entries[0]?.at;
  const Head = foldable ? 'button' : 'div';
  const spanMs = first != null && last != null ? last - first : null;

  return (
    <div>
      <Head
        {...(foldable ? { type: 'button' as const, 'aria-expanded': open, onClick: () => setFolded(f => !f) } : {})}
        style={{
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, width: '100%', padding: 0,
          background: 'none', border: 'none', cursor: foldable ? 'pointer' : 'default', textAlign: 'left',
          fontSize: '0.68rem', fontWeight: 700, textTransform: 'uppercase',
          letterSpacing: '0.06em', marginBottom: 8, color: 'var(--text-secondary)',
        }}
      >
        {foldable && (open ? <ChevronDown size={12} /> : <ChevronRight size={12} />)}
        <span>{phaseLabel(phase)}</span>
        {modules.map(m => (
          <span key={m} style={{
            fontSize: '0.62rem', fontWeight: 600, letterSpacing: '0.04em',
            padding: '1px 6px', borderRadius: 4, textTransform: 'none',
            background: 'var(--bg-tertiary)', color: 'var(--text-muted)',
          }}>{m}</span>
        ))}
        <span style={{ marginLeft: 'auto', fontWeight: 500, textTransform: 'none', letterSpacing: 0, color: 'var(--text-muted)' }}>
          {t('usage.record.eventCount', { count: entries.length })}{spanMs ? ` · ${spanMs} ms` : ''}
        </span>
      </Head>
      {open && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 16, borderLeft: '2px solid var(--border)' }}>
          {entries.map((e, i) => (
            <div key={i}>
              {e.at != null && (
                <span style={{ fontSize: '0.62rem', color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                  +{e.at - startedAt} ms
                </span>
              )}
              <TraceEntryRenderer entry={e} />
              <SnapshotDiffView diff={diffs.get(e)} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * @param collapsed start every phase closed and let the user open them. Only the Playground uses it: its log
 * sits next to the conversation, where an open log would push the answer off screen. Usage never folds a
 * phase (ROUT-855): the header is plain text and every entry is visible.
 */
export function TraceLog({ entries, collapsed = false }: { entries: TraceEntry[]; collapsed?: boolean }) {
  const { t } = useTranslation();
  // The AI routing verdict lists every model tried: its raw skip / error / fallback rows would say it twice.
  // A trace recorded before the verdict carried the attempts still shows them.
  const llmVerdict = entries.some(e => (e.message === 'llm-policy:result' || e.message === 'llm-policy:unavailable') && Array.isArray(e.details?.attempts));
  const detail = entries.filter(e => e.message !== 'trace:recap' && !(llmVerdict && /^llm-policy:(skip|error|fallback|repair)$/.test(e.message)));
  if (detail.length === 0) return null;

  // Phases in the order the pipeline walked them. Traces recorded before 0.4.0
  // carry no phase, so those fall back to the panel grouping below.
  const phases = [...new Set(detail.map(e => e.phase).filter(Boolean))] as string[];
  if (phases.length > 0) {
    const diffs = snapshotDiffs(detail);
    const startedAt = detail.find(e => e.at != null)?.at ?? 0;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
        {phases.map(phase => (
          <PhaseSection
            key={phase}
            phase={phase}
            startedAt={startedAt}
            foldable={collapsed}
            diffs={diffs}
            entries={detail.filter(e => e.phase === phase)}
          />
        ))}
      </div>
    );
  }

  const panels = ['router-request', 'router-response', 'request', 'response'] as const;
  // An entry with neither phase nor a known panel would otherwise vanish, and a
  // log that hides entries is worse than an ugly one.
  const unpanelled = detail.filter(e => !panels.includes(e.panel as typeof panels[number]));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {panels.map(panel => {
        const panelEntries = detail.filter(e => e.panel === panel);
        if (panelEntries.length === 0) return null;
        /* v8 ignore next */ const color = PANEL_COLORS[panel] ?? '#6b7280';
        /* v8 ignore next */ const labelKey = PANEL_LABEL_KEYS[panel];
        /* v8 ignore next */ const label = labelKey ? t(`common.trace.panel.${labelKey}`) : panel;
        return (
          <div key={panel}>
            <div style={{
              fontSize: '0.68rem', fontWeight: 700, textTransform: 'uppercase',
              letterSpacing: '0.06em', marginBottom: 8,
              display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8,
            }}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: color, flexShrink: 0, display: 'inline-block' }} />
              <span style={{ color }}>{label}</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 16, borderLeft: `2px solid ${color}30` }}>
              {panelEntries.map((e, i) => <TraceEntryRenderer key={i} entry={e} />)}
            </div>
          </div>
        );
      })}
      {unpanelled.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 16, borderLeft: '2px solid var(--border)' }}>
          {unpanelled.map((e, i) => <TraceEntryRenderer key={i} entry={e} />)}
        </div>
      )}
    </div>
  );
}
