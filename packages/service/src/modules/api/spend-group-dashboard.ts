/**
 * The trend of one spend group (ROUT-1394). Pure: windows and sums are the budget module's, rows and figures are those
 * of GET /api/usage/aggregate, so nothing here can disagree with the block or with Usage.
 */
import type {
  ExperimentConfig, Limit, ModelInstance, ProviderConnection, RouterConfig, SpendGroupBreakdownRow, SpendGroupConfig,
  SpendGroupDashboard, SpendGroupDashboardLimit, SpendGroupSeries, UsageGroupBy, UsageRecord,
} from '@routerly/shared';
import { quotaWindowKind } from '@routerly/shared';
import { amountOf, limitTrend, paceOf, seriesPoints, snapshotSpendGroup } from '../budget/budget.js';
import { groupChain, subtreeRouterIds } from '../budget/spend-groups.js';
import { aggregateUsage, figures } from '../usage/aggregate.js';
import { withBilling } from '../usage/billing.js';
import { filterWindow } from '../usage/filter.js';
import { namesConfiguredModel } from '../usage/timeline.js';

/** What shares and the series count when the group has no limits. */
const COST: Limit = { metric: 'cost', windowType: 'period', period: 'monthly', value: 0 };

export interface SpendGroupDashboardInput {
  groups: SpendGroupConfig[];
  group: SpendGroupConfig;
  records: UsageRecord[];
  now: Date;
  /** Index of the limit to draw, null for a group without limits (then `range` is the window). */
  selected: number | null;
  range: { since: Date; until: Date };
  routers: RouterConfig[];
  experiments: ExperimentConfig[];
  instances: ModelInstance[];
  connections: ProviderConnection[];
  /** The reader is limited to some routers; `visible` says which. */
  scoped: boolean;
  visible: (routerId: string) => boolean;
  /** The reader may see per-token rows. */
  withTokens: boolean;
}

export function buildSpendGroupDashboard(i: SpendGroupDashboardInput): SpendGroupDashboard {
  const { groups, group, records, now, selected } = i;
  const subtree = subtreeRouterIds(groups, group.id);
  const counted = records.filter(r => r.outcome === 'success' && subtree.has(r.routerId));

  const trends = group.limits.map(lim => limitTrend(lim, counted, now));
  const limits: SpendGroupDashboardLimit[] = snapshotSpendGroup(groups, group, records, now).map((s, index) => {
    const lim = group.limits[index]!;
    const t = trends[index]!;
    const measured = !(lim.providerWindow && quotaWindowKind(lim.providerWindow) === 'balance');
    return {
      index, kind: t.kind, metric: s.metric, window: s.window, value: s.value, current: s.current, remaining: s.remaining,
      ...(s.resetsAt ? { resetsAt: s.resetsAt } : {}),
      windowStart: t.windowStart?.toISOString() ?? null,
      usedFraction: measured && s.value > 0 ? +(s.current / s.value).toFixed(6) : null,
      calls: t.calls,
      pace: measured
        ? paceOf({ kind: t.kind, current: s.current, value: s.value, windowStart: t.windowStart, windowEnd: t.windowEnd, calls: t.calls, now })
        : { status: 'unknown', reason: 'not_measured', elapsedFraction: null, projected: null, projectedFraction: null, exhaustsAt: null },
    };
  });

  // The window of the series and of the breakdowns; `until` null keeps every call since the start, as the block does.
  let window: { since: Date; until: Date } | null;
  let series: SpendGroupSeries;
  if (selected === null) {
    window = i.range;
    const inRange = counted.filter(r => i.visible(r.routerId) && Date.parse(r.timestamp) >= i.range.since.getTime() && Date.parse(r.timestamp) <= i.range.until.getTime());
    series = { metric: 'cost', limitValue: null, projection: null, ...seriesPoints(COST, inRange, i.range.since, i.range.until, i.range.until.getTime() - i.range.since.getTime()) };
  } else {
    const t = trends[selected]!;
    const l = limits[selected]!;
    window = t.windowStart ? { since: t.windowStart, until: t.windowEnd! } : null;
    series = {
      metric: l.metric, bucket: t.bucket, limitValue: l.value, points: t.points,
      projection: l.pace.projected === null ? null : { at: t.windowEnd!.toISOString(), value: l.pace.projected },
    };
  }

  // ─── Breakdowns ──────────────────────────────────────────────────────────────
  const until = selected === null ? i.range.until : new Date(8.64e15);
  const mine = window
    ? withBilling(
        filterWindow(records.filter(r => subtree.has(r.routerId) && i.visible(r.routerId)), { window: { since: window.since, until }, tags: {} }),
        { instances: i.instances, connections: i.connections },
      )
    : [];
  const unit = selected === null ? COST : group.limits[selected]!;
  const amount = (list: UsageRecord[]) => list.reduce((s, r) => (r.outcome === 'success' ? s + amountOf(unit, r) : s), 0);
  const total = amount(mine);
  const share = (value: number, cost: number | null) => (total === 0 || (unit.metric === 'cost' && cost === null) ? null : +(value / total).toFixed(6));

  const rows = (groupBy: Extract<UsageGroupBy, 'router' | 'model' | 'token'>, keyOf: (r: UsageRecord) => string | null): SpendGroupBreakdownRow[] => {
    const sums = new Map<string | null, number>();
    for (const r of mine) if (r.outcome === 'success') sums.set(keyOf(r), (sums.get(keyOf(r)) ?? 0) + amountOf(unit, r));
    return aggregateUsage({ records: mine, groupBy, window: { since: window?.since ?? now, until: now }, routers: i.routers })
      .rows.map(row => ({ ...row, share: share(sums.get(row.key) ?? 0, row.cost) }));
  };

  const routerIds = new Set(i.routers.map(r => r.id));
  const byRouter = rows('router', r => r.routerId).map(row => (routerIds.has(row.key!) ? row : { ...row, deleted: true as const }));

  const modelIds = new Set(i.instances.map(m => m.id));
  const named = new Set(mine.filter(namesConfiguredModel).map(r => r.modelId));
  const byModel = rows('model', r => r.modelId).map(row => ({
    ...row, label: row.key!, ...(!modelIds.has(row.key!) && named.has(row.key!) ? { deleted: true as const } : {}),
  }));

  const byToken = (): SpendGroupBreakdownRow[] => {
    const tokens = new Map([...i.routers, ...i.experiments].flatMap(o => o.tokens ?? []).map(t => [t.id, t]));
    return rows('token', r => r.tokenId ?? null).map(row => {
      if (row.key === null) return row;
      const token = tokens.get(row.key);
      if (!token) return { ...row, deleted: true as const };
      const label = token.labels?.[0] ?? token.tokenSnippet;
      return label ? { ...row, label } : row;
    });
  };

  const children = groups.filter(g => g.parentId === group.id);
  const direct = group.routerIds.filter(i.visible);
  const groupRow = (g: SpendGroupConfig, routers: Set<string>): SpendGroupBreakdownRow => {
    const list = mine.filter(r => routers.has(r.routerId));
    const f = figures(list);
    return { key: g.id, label: g.name, ...f, share: share(amount(list), f.cost) };
  };
  const byGroup = children.length === 0 ? [] : [
    ...children.map(c => groupRow(c, subtreeRouterIds(groups, c.id))),
    ...(direct.length ? [{ ...groupRow(group, new Set(direct)), direct: true as const }] : []),
  ];

  return {
    group: {
      id: group.id,
      name: group.name,
      path: groupChain(groups, group).map(g => g.name).reverse(),
      routerIds: direct,
      childIds: children.map(g => g.id),
    },
    limits,
    selectedLimit: selected,
    window: window ? { since: window.since.toISOString(), until: window.until.toISOString() } : null,
    series,
    totals: figures(mine),
    breakdown: {
      byRouter,
      byModel,
      ...(i.withTokens ? { byToken: byToken() } : { byTokenRequires: 'report:read' as const }),
      byGroup,
    },
    scoped: i.scoped,
  };
}
