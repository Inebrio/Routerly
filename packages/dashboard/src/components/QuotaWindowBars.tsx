import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { quotaRemainingShare, type QuotaWindowStatus } from '@routerly/shared';
import { quotaWindowLabel } from './QuotaSourcesEditor';
import { isolated } from '../utils/isolated';
import { localTime } from '../utils/localTime';

const MUTED = { fontSize: '0.8rem', color: 'var(--text-muted)' } as const;
const SMALL = { fontSize: '0.72rem', color: 'var(--text-muted)' } as const;
/** A tick across the bar, taller than it so it stays visible over the fill. */
const MARK = { position: 'absolute', top: -3, bottom: -3, borderInlineStart: '2px solid var(--text-primary)', marginInlineStart: -1 } as const;

const tightness = (w: QuotaWindowStatus) => quotaRemainingShare(w) ?? Infinity;
/** The base window of a kind: the one of the whole account before a model family (`unified-7d_opus`). */
const baseOf = (windows: QuotaWindowStatus[], kind: QuotaWindowStatus['kind']) =>
  windows.find(w => w.kind === kind && !w.window.includes('_')) ?? windows.find(w => w.kind === kind);

/** The windows a one-row view keeps: session and week, plus a tighter third one; without them the two tightest. */
export function compactWindows(windows: QuotaWindowStatus[]): QuotaWindowStatus[] {
  const kept = pickWindows(windows);
  // A window the policy is reducing is why requests are refused: never left behind «+N more».
  return [...kept, ...windows.filter(w => !kept.includes(w) && (w.throttle?.grant ?? 1) < 1)];
}

function pickWindows(windows: QuotaWindowStatus[]): QuotaWindowStatus[] {
  const main = [baseOf(windows, 'session'), baseOf(windows, 'weekly')].filter((w): w is QuotaWindowStatus => !!w);
  const byTightness = [...windows].sort((a, b) => tightness(a) - tightness(b));
  if (!main.length) return byTightness.slice(0, 2);
  const first = byTightness[0]!;
  return !main.includes(first) && main.every(w => tightness(first) < tightness(w)) ? [...main, first] : main;
}

/** «in 3 hours», in the dashboard language; null once the time is past. */
function until(iso: string, lang: string): string | null {
  const minutes = Math.round((Date.parse(iso) - Date.now()) / 60_000);
  if (!(minutes > 0)) return null;
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'always' });
  if (minutes < 60) return rtf.format(minutes, 'minute');
  if (minutes < 48 * 60) return rtf.format(Math.round(minutes / 60), 'hour');
  return rtf.format(Math.round(minutes / 1440), 'day');
}

/**
 * Quota windows of a connection, one bar each (ROUT-1371): full cards, or `compact` rows for a list. No bar without a
 * known ceiling and no window at all draws nothing: unknown is never 0%.
 */
export function QuotaWindowBars({ windows, compact = false, moreHref }: {
  windows: QuotaWindowStatus[];
  compact?: boolean;
  /** Compact only: where the windows left out are read. */
  moreHref?: string;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  if (!windows.length) return null;
  const num = (n: number) => n.toLocaleString(lang, { maximumFractionDigits: 2 });
  const shown = compact ? compactWindows(windows) : windows;
  const more = windows.length - shown.length;

  const rows = shown.map(w => {
    const share = quotaRemainingShare(w);
    // A prepaid balance read as 0 from the start has no ceiling: it is used up, not unknown.
    const pct = share === null ? null : w.limit > 0 ? Math.min(100, Math.max(0, (w.used / w.limit) * 100)) : 100;
    // A declared balance is stored in `units` and is money in USD (ROUT-1366).
    const unit = t(`connections.form.quota.live.unit_${w.kind === 'balance' && w.unit === 'units' ? 'usd' : w.unit}`);
    const usage = w.unit === 'percent'
      ? isolated(t, 'connections.quota.usedPercent', { percent: num(w.used) })
      : pct === null
        ? isolated(t, 'connections.quota.usedOnly', { used: num(w.used), unit })
        : isolated(t, 'connections.quota.usedOf', { used: num(w.used), limit: num(w.limit), unit, percent: num(Math.round(pct)) });
    // Same signal as the other limit lists (LimitUsageList): no invented thresholds, a badge once nothing is left.
    const reached = pct !== null && (w.remaining <= 0 || pct >= 100);
    const left = isolated(t, 'connections.quota.remaining', { value: w.unit === 'percent' ? `${num(w.remaining)}%` : `${num(w.remaining)} ${unit}` });
    const balance = w.kind === 'balance';
    const relative = w.resetsAt ? until(w.resetsAt, lang) : null;
    const reset = w.resetsAt && (relative
      ? isolated(t, 'connections.quota.resetsIn', { relative, time: localTime(w.resetsAt, lang) })
      : isolated(t, 'connections.quota.resets', { time: localTime(w.resetsAt, lang) }));
    const label = quotaWindowLabel(t, w.window);
    const origin = (
      <>
        <span>{t(`connections.form.quota.live.origin_${w.origin}`)}</span>
        {w.stale
          ? <> <span className="badge badge-warning">{t('connections.form.quota.live.stale')}</span></>
          : <> · {t('connections.quota.fresh')}</>}
      </>
    );
    // What `quota-throttle` applies on the router being read (ROUT-1397): marks on the bar, said again in words.
    const throttle = pct !== null ? w.throttle : undefined;
    const bar = pct !== null && (
      <div style={{ position: 'relative', margin: compact ? '3px 0' : '10px 0 8px' }}>
        <div role="progressbar" aria-label={label} aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}
          style={{ height: compact ? 4 : 6, borderRadius: 3, background: 'var(--border)', overflow: 'hidden' }}>
          <div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent)' }} />
        </div>
        {throttle && <span aria-hidden="true" data-testid="quota-cap-mark" style={{ ...MARK, insetInlineStart: `${throttle.cap}%` }} />}
        {throttle?.paceMark !== undefined && <span aria-hidden="true" data-testid="quota-pace-mark" style={{ ...MARK, borderInlineStartStyle: 'dotted', insetInlineStart: `${throttle.paceMark}%` }} />}
      </div>
    );
    const policy = throttle && (
      <div data-testid="quota-throttle" style={{ ...(compact ? SMALL : MUTED), display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <span>{isolated(t, 'connections.quota.throttle.cap', { cap: num(throttle.cap) })}</span>
        {throttle.pacePerHour !== undefined && <span>· {isolated(t, 'connections.quota.throttle.pace', { pace: num(throttle.pacePerHour) })}</span>}
        {throttle.grant !== undefined && throttle.grant < 1 && (
          // Rounded down: a reduced router is never said to let 100% through.
          // The inner span keeps the sentence one flex item: the badge gap would split it around the value.
          <span className="badge badge-warning"><span>{isolated(t, 'connections.quota.throttle.reduced', { grant: num(Math.floor(throttle.grant * 100 + 1e-9)) })}</span></span>
        )}
      </div>
    );
    const lead = (
      <>
        {balance ? <strong data-testid="quota-balance">{left}</strong> : <span>{usage}</span>}
        {reached && <span className="badge badge-error">{t('common.limitRows.reached')}</span>}
      </>
    );

    if (compact) {
      return (
        <div key={w.window} style={{ fontSize: '0.75rem' }}>
          <div style={{ display: 'flex', gap: 6, justifyContent: 'space-between', flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontWeight: 600 }}><bdi>{label}</bdi></span>
            <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>{lead}</span>
          </div>
          {bar}
          {policy}
          <div style={SMALL}>{reset}{reset && ' · '}{origin}</div>
        </div>
      );
    }
    return (
      <div key={w.window} className="card" style={{ padding: 14 }}>
        <div style={{ fontWeight: 600, fontSize: '0.85rem' }}><bdi>{label}</bdi></div>
        <div style={{ ...MUTED, marginTop: 2 }}>{origin}</div>
        {bar}
        {policy}
        <div style={{ fontSize: '0.82rem', marginTop: bar ? 0 : 8, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>{lead}</div>
        {pct !== null && <div style={{ ...MUTED, marginTop: 2 }}>{balance ? usage : left}</div>}
        {reset && <div style={{ ...MUTED, marginTop: 2 }}>{reset}</div>}
      </div>
    );
  });

  return (
    <div style={compact
      ? { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 220 }
      : { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 12 }}>
      {rows}
      {more > 0 && moreHref && (
        <Link to={moreHref} className="inline-link" style={SMALL}>{t('connections.quota.more', { count: more })}</Link>
      )}
    </div>
  );
}
