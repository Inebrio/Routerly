import type { ResilienceExclusion } from '../resilience/filter.js';

/**
 * `all_models_excluded_by_policies` thrown by `scoreCandidates` (ROUT-1001), with what the answer to the
 * client needs: the cooldowns the resilience pre-filter removed, which policies removed which model, and
 * when the exclusions that end with time end. The message is unchanged: callers still match its prefix.
 */
export class RoutingExhaustedError extends Error {
  constructor(
    message: string,
    readonly resilienceExcluded: ResilienceExclusion[],
    /** Model id -> types of the policies that excluded it. */
    readonly excludedBy: Record<string, string[]>,
    /** Epoch ms at which a policy-excluded model is back on its own; only models every excluding policy releases in time. */
    readonly recoverAt: number[],
  ) {
    super(message);
    this.name = 'RoutingExhaustedError';
  }
}
