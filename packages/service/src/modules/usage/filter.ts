/**
 * The filter of the usage records, shared by GET /api/usage and GET /api/usage/aggregate (ROUT-1100):
 * one definition of the window and of every filter, so the two routes read the same calls for the same query.
 * /api/usage applies the stages one by one because it counts calls between them (what the type filters would hide).
 */
import type { UsageRecord } from '@routerly/shared';
import { isCompletionCall, matchesAuxiliary } from '@routerly/shared';
import { startOfPeriod } from '../budget/budget.js';

function withZone(value: string): string {
  return value.length > 10 && /T\d{2}:\d{2}/.test(value) && !/(Z|[+-]\d{2}:?\d{2})$/i.test(value) ? `${value}Z` : value;
}

/**
 * The [since, until] window of a `period` query (daily|weekly|monthly|custom|anything else = all time).
 * Shared by /api/usage, /api/timeline and /api/usage/aggregate so all read the same window for the same query.
 */
export function periodWindow(period: string, from?: string, to?: string): { since: Date; until: Date } {
  const now = new Date();
  let since = new Date(0);
  let until = new Date(now.getTime() + 86400000); // tomorrow
  // Calendar periods: the budget's own UTC windows (one definition, budget.ts).
  if (period === 'daily' || period === 'weekly' || period === 'monthly') since = startOfPeriod(period, now);
  else if (period === 'custom') {
    if (from) {
      since = new Date(withZone(from));
      // Only normalize to day boundary for date-only strings (YYYY-MM-DD)
      if (from.length <= 10) since.setHours(0, 0, 0, 0);
    }
    if (to) {
      until = new Date(withZone(to));
      if (to.length <= 10) until.setHours(23, 59, 59, 999);
    }
  }
  return { since, until };
}

/** Comma-separated query value → set of trimmed non-empty items (null when absent). */
export const csvSet = (s?: string) => (s ? new Set(s.split(',').map(v => v.trim()).filter(Boolean)) : null);

/** What experimentFilter reads of an experiment: its id and the ids of its tokens. */
export type ExperimentTokens = readonly { id: string; tokens?: readonly { id: string }[] | undefined }[];

/**
 * Whether a call belongs to one of the experiments asked (ROUT-1021), null when none is asked. A call belongs to an
 * experiment when it carries its id or, for the records experiment-attribution-rout-1038 left without one (variant
 * not unique), came in on one of its tokens. A deleted experiment has no tokens left: only its attributed calls match.
 * One definition for /api/usage, /api/usage/aggregate, /api/timeline and /api/usage/quota-consumption.
 */
export function experimentFilter(
  experimentIds: Set<string> | null | undefined,
  experiments: ExperimentTokens,
): ((r: { experimentId?: string | undefined; tokenId?: string | undefined }) => boolean) | null {
  if (!experimentIds) return null;
  const experimentTokenIds = new Set(experiments.filter(e => experimentIds.has(e.id)).flatMap(e => (e.tokens ?? []).map(t => t.id)));
  return r => (r.experimentId !== undefined && experimentIds.has(r.experimentId))
    || (r.tokenId !== undefined && experimentTokenIds.has(r.tokenId));
}

/**
 * The experiment a call belongs to, by the rule of experimentFilter: its own id or, for a record the attribution
 * migration left without one, the experiment that owns the token it came in on (ROUT-1022). Undefined otherwise.
 */
export function experimentIdOf(r: { experimentId?: string | undefined; tokenId?: string | undefined }, experiments: ExperimentTokens): string | undefined {
  if (r.experimentId !== undefined || r.tokenId === undefined) return r.experimentId;
  return experiments.find(e => e.tokens?.some(t => t.id === r.tokenId))?.id;
}

/** The filters of GET /api/usage, as the query carries them. */
export interface UsageFilter {
  window: { since: Date; until: Date };
  routerId?: string | undefined;
  routerIds?: string | undefined;
  modelIds?: string | undefined;
  tokenIds?: string | undefined;
  /** Experiments whose token the call came in on (ROUT-1021). */
  experimentIds?: string | undefined;
  /** The configured experiments, read for their tokens when experimentIds is set (see experimentFilter). */
  experiments?: ExperimentTokens | undefined;
  callType?: string | undefined;
  requestType?: string | undefined;
  auxiliary?: string | undefined;
  outcome?: string | undefined;
  endUserId?: string | undefined;
  sessionId?: string | undefined;
  cacheSwitch?: string | undefined;
  /** `?tag[customer]=acme` → { customer: 'acme' } */
  tags: Record<string, string>;
}

/** The `tag[key]=value` entries of a query. */
export function tagFilters(query: Record<string, unknown>): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const [k, v] of Object.entries(query)) {
    const m = k.match(/^tag\[(.+)\]$/);
    if (m && typeof v === 'string' && v) tags[m[1]!] = v;
  }
  return tags;
}

/** Window, router, end user, session, tags. Legacy records carrying `model` instead of `modelId` get one (ROUT-461). */
export function filterWindow(records: UsageRecord[], f: UsageFilter): UsageRecord[] {
  const { since, until } = f.window;
  const routerIdSet = csvSet(f.routerIds);
  const tags = Object.entries(f.tags);
  return records
    .map(r => (r.modelId ? r : { ...r, modelId: (r as { model?: string }).model ?? 'unknown' }))
    .filter(r => {
      const ts = new Date(r.timestamp);
      return ts >= since && ts <= until
        && (!f.routerId || r.routerId === f.routerId)
        && (!f.endUserId || r.endUserId === f.endUserId)
        && (!f.sessionId || r.sessionId === f.sessionId)
        && (tags.length === 0 || (!!r.tags && tags.every(([k, v]) => r.tags![k] === v)))
        && (!routerIdSet || routerIdSet.has(r.routerId));
    });
}

/** Model, router token (which client the call came in on, T211), experiment (ROUT-1021) and outcome. */
export function filterModelTokenOutcome(records: UsageRecord[], f: UsageFilter): UsageRecord[] {
  const modelIdSet = csvSet(f.modelIds);
  const tokenIdSet = csvSet(f.tokenIds);
  const ofExperiment = experimentFilter(csvSet(f.experimentIds), f.experiments ?? []);
  return records.filter(r => {
    if (ofExperiment && !ofExperiment(r)) return false;
    if (modelIdSet && !modelIdSet.has(r.modelId)) return false;
    if (tokenIdSet && !(r.tokenId !== undefined && tokenIdSet.has(r.tokenId))) return false;
    if (!f.outcome || f.outcome === 'all') return true;
    // 'error' is any outcome that is neither success nor blocked.
    return f.outcome === 'error' ? r.outcome !== 'success' && r.outcome !== 'blocked' : r.outcome === f.outcome;
  });
}

/** Caller, request type, model-change and accessory filters. */
export function filterTypes(records: UsageRecord[], f: UsageFilter): UsageRecord[] {
  let out = records;
  if (f.callType && f.callType !== 'all') {
    // 'completion' covers legacy records that carry no callType.
    out = f.callType === 'completion' ? out.filter(r => isCompletionCall(r.callType)) : out.filter(r => r.callType === f.callType);
  }
  if (f.requestType && f.requestType !== 'all') {
    // 'chat' covers records written before requestType existed: everything the router tracked back then was a chat call (T60).
    out = f.requestType === 'chat'
      ? out.filter(r => (r.requestType ?? 'chat') === 'chat')
      : out.filter(r => r.requestType === f.requestType);
  }
  // Only calls that moved their conversation to another model and rewrote its cached context (ROUT-1108).
  if (f.cacheSwitch === 'true') out = out.filter(r => r.cacheSwitch !== undefined);
  if (f.auxiliary && f.auxiliary !== 'all') out = out.filter(r => matchesAuxiliary(r, f.auxiliary));
  return out;
}

/** Every filter in one go (what /api/usage/aggregate reads). */
export const filterUsage = (records: UsageRecord[], f: UsageFilter): UsageRecord[] =>
  filterTypes(filterModelTokenOutcome(filterWindow(records, f), f), f);
