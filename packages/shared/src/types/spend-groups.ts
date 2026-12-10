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
