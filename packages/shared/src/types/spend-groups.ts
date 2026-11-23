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
