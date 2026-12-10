import { quotaThrottleConfigIssues } from './quota-throttle.js';
import { windowPacingConfigIssues } from './window-pacing.js';

/** One problem of a policy config: `path` is inside the config (e.g. `dayCap` or `kinds[1]`, empty = the whole config). */
export interface PolicyConfigIssue {
  path: string;
  message: string;
}

/**
 * Field-by-field problems of the config of a routing policy whose contract is a flat set of optional fields
 * (`window-pacing`, `quota-throttle`). API (routers and profiles), CLI and MCP call this one function, so the same
 * config gets the same answer everywhere. `undefined` = the type has no flat validator (`inertia` has its own,
 * the others take no checked config); `[]` = valid.
 */
export function policyConfigIssues(type: string, config: unknown): PolicyConfigIssue[] | undefined {
  if (type === 'window-pacing') return windowPacingConfigIssues(config).map(({ path, message }) => ({ path, message }));
  if (type === 'quota-throttle') return quotaThrottleConfigIssues(config).map(({ path, message }) => ({ path, message }));
  return undefined;
}
