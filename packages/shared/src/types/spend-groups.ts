/**
 * Spend groups (ROUT-625): a ceiling shared by several routers.
 *
 * A group has its own limits, a list of member routers and an optional parent
 * group (organisation > team, any depth, no cycles). Its spend is the sum of
 * the successful usage records of its member routers and of every descendant
 * group's routers. When any limit of a group is exceeded, every router of that
 * group and of its descendants stops being routable until the window resets.
 * A router belongs to at most one group. Nothing here touches the wire format.
 */

import type { Limit, LimitMetric } from './config.js';
import type { UsageAggregateFigures } from './usage-aggregate.js';

/** Metrics a group limit may use. `provider_units` is per model, so a group (all models) cannot have it. */
export const SPEND_GROUP_METRICS = ['cost', 'calls', 'input_tokens', 'output_tokens', 'total_tokens'] as const satisfies readonly LimitMetric[];

export interface SpendGroupConfig {
  /** Stable id, fixed at creation. */
  id: string;
  /** Display name, unique (case-insensitive). */
  name: string;
  description?: string;
  /** Parent group, absent for a top-level one. */
  parentId?: string;
  /** Routers that belong directly to this group (a router is in at most one group). */
  routerIds: string[];
  limits: Limit[];
  createdAt: string;
}

/** A group limit with its current consumption (what `GET /api/spend-groups` returns next to the config). */
export interface SpendGroupUsage {
  metric: LimitMetric;
  window: string;
  value: number;
  current: number;
  remaining: number;
  resetsAt?: string;
}

/**
 * Pace of one limit (ROUT-1394): a linear estimate of where the window ends. `unknown` always carries `reason`, and
 * every figure that cannot be computed is null, never 0.
 */
export interface SpendGroupPace {
  status: 'on_track' | 'over_pace' | 'reached' | 'unknown';
  /** Why the status is `unknown`. */
  reason?: 'rolling_window' | 'no_active_session' | 'too_little_data' | 'not_measured';
  elapsedFraction: number | null;
  /** Consumption at the end of the window, in the limit's unit. */
  projected: number | null;
  projectedFraction: number | null;
  /** When the limit is hit at this pace; only with `over_pace`. */
  exhaustsAt: string | null;
}

export interface SpendGroupDashboardLimit extends SpendGroupUsage {
  /** Position in the group's limits: the `limit` query parameter. */
  index: number;
  kind: 'fixed' | 'rolling' | 'session';
  /** Null when nothing is counting: idle session, or a limit the group does not measure. */
  windowStart: string | null;
  usedFraction: number | null;
  /** Successful calls in the window. */
  calls: number;
  pace: SpendGroupPace;
}

export interface SpendGroupSeries {
  metric: LimitMetric;
  bucket: 'hour' | 'day';
  /** Null for a group with no limits. */
  limitValue: number | null;
  /** Cumulative from the window start (rolling: the sum of the window ending at each point). */
  points: { at: string; value: number }[];
  /** Where the current pace lands at the reset; null when the pace gives no estimate. */
  projection: { at: string; value: number } | null;
}

export type SpendGroupBreakdownRow = UsageAggregateFigures & {
  /** Router, model, token or group id; null for calls without a router token. */
  key: string | null;
  label?: string;
  /** No longer in the configuration. */
  deleted?: true;
  /** `byGroup` only: the spend of the routers that belong to the group itself. */
  direct?: true;
  /** Share of the total, in the unit of the selected limit (cost without limits), successful calls only. */
  share: number | null;
};

/** `GET /api/spend-groups/:id/dashboard`. */
export interface SpendGroupDashboard {
  group: { id: string; name: string; path: string[]; routerIds: string[]; childIds: string[] };
  limits: SpendGroupDashboardLimit[];
  selectedLimit: number | null;
  /** Window of the series and the breakdowns; null when nothing is counting. */
  window: { since: string; until: string } | null;
  series: SpendGroupSeries | null;
  totals: UsageAggregateFigures;
  breakdown: {
    byRouter: SpendGroupBreakdownRow[];
    byModel: SpendGroupBreakdownRow[];
    byToken?: SpendGroupBreakdownRow[];
    /** Set instead of `byToken` when the reader lacks the permission. */
    byTokenRequires?: 'report:read';
    byGroup: SpendGroupBreakdownRow[];
  };
  /** The reader is limited to some routers: breakdowns and totals count only those. */
  scoped: boolean;
}

/**
 * Spend limits (ROUT-1360): a ceiling on a user, a model for a user, or either of them inside a spend group.
 * Every limit that applies to a call must have budget left, together with model, router, token and group limits.
 * Allowed targets: user; user + model; user + group; user + group + model; group + model. A model alone is a model
 * limit and a group alone is a group limit, so both are refused. The (user, model, group) triple is the identity.
 */
export interface SpendLimitConfig {
  /** Stable id, fixed at creation. */
  id: string;
  userId?: string;
  modelId?: string;
  /** Spend group whose subtree of routers the limit counts. */
  spendGroupId?: string;
  limits: Limit[];
  createdAt: string;
}

/**
 * One entry of `GET /api/spend-limits`. `origin` + `id` say what to edit: a spend limit (`limit`), a spend group
 * (`group`, its own ceiling) or a model (`model`, its limits with the `global` scope). The last two only with `view=all`.
 */
export interface SpendLimitView {
  origin: 'limit' | 'group' | 'model';
  id: string;
  userId?: string;
  modelId?: string;
  spendGroupId?: string;
  /** Names of the targets, absent for a target that no longer exists. */
  userEmail?: string;
  modelName?: string;
  spendGroupName?: string;
  limits: Limit[];
  /** One item per limit; empty for an orphan, which measures nothing. */
  usage: SpendGroupUsage[];
  /** True when a named user, model or group no longer exists. */
  orphan: boolean;
  createdAt?: string;
}

/** Metrics a spend limit may use: those of a group limit. */
export const SPEND_LIMIT_METRICS = SPEND_GROUP_METRICS;
