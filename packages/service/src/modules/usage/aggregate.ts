/**
 * Usage grouped by hour, day, model, router token or router, with an optional comparison against another
 * window (ROUT-1100). Same sums as GET /api/usage: tokens by `addTokens` and cache by `cacheTotals` over every
 * call, cost by `knownCost` over the successful ones (as `summary.totalCost`), so a total here is the total there.
 */
import type { RouterConfig, UsageAggregateFigures, UsageAggregateResponse, UsageAggregateRow, UsageGroupBy, UsageRecord } from '@routerly/shared';
import { cacheTotals } from '@routerly/shared';
import { hourOf, tokenTotals } from './quota-consumption.js';
import { knownCost, subscriptionFields, unknownCostCalls, unpricedCalls } from './timeline.js';

/** 95th percentile of a numeric array (0 when empty). Nearest-rank method. */
export function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

/** Median of a numeric array (0 when empty). */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/** The figures of a set of calls. */
export function figures(records: UsageRecord[]): UsageAggregateFigures {
  const tokens = tokenTotals(records);
  const ok = records.filter(r => r.outcome === 'success');
  const latencies = records.map(r => r.latencyMs).filter((n): n is number => typeof n === 'number');
  const cache = cacheTotals(records);
  return {
    calls: tokens.calls,
    // A guardrail-blocked request is neither a success nor a model error (#77).
    errors: records.filter(r => r.outcome !== 'success' && r.outcome !== 'blocked').length,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    // Null when no call reported them: unknown is not 0.
    cachedInputTokens: cache.cachedInputTokens,
    cacheCreationInputTokens: cache.cacheCreationInputTokens,
    unknownCacheCalls: cache.unknownCacheCalls,
    unknownTokenCalls: tokens.unknownTokenCalls,
    latencyMedianMs: latencies.length ? median(latencies) : null,
    latencyP95Ms: latencies.length ? p95(latencies) : null,
    cost: knownCost(ok),
    unpricedCalls: unpricedCalls(ok),
    unknownCostCalls: unknownCostCalls(ok),
    ...subscriptionFields(ok),
  };
}

const diff = (a: number | null, b: number | null) => (a === null || b === null ? null : a - b);

function delta(cur: UsageAggregateFigures, prev: UsageAggregateFigures): NonNullable<UsageAggregateRow['delta']> {
  const out = {} as Record<string, number | null>;
  // `subscriptionOnly` is a yes/no, not a number: it has no difference.
  for (const k of Object.keys(cur) as Array<keyof UsageAggregateFigures>) {
    if (k !== 'subscriptionOnly') out[k] = diff(cur[k], prev[k]);
  }
  return out as NonNullable<UsageAggregateRow['delta']>;
}

/** Group key of a call; null is the group of calls without a router token. */
function keyOf(r: UsageRecord, groupBy: UsageGroupBy, shiftMs: number): string | null {
  switch (groupBy) {
    case 'hour': return hourOf(new Date(Date.parse(r.timestamp) + shiftMs)).toISOString();
    case 'day': return new Date(Date.parse(r.timestamp) + shiftMs).toISOString().slice(0, 10);
    case 'model': return r.modelId;
    case 'router': return r.routerId;
    case 'token': return r.tokenId ?? null;
  }
}

function groups(records: UsageRecord[], groupBy: UsageGroupBy, shiftMs: number): Map<string | null, UsageRecord[]> {
  const out = new Map<string | null, UsageRecord[]>();
  for (const r of records) {
    const key = keyOf(r, groupBy, shiftMs);
    const list = out.get(key);
    if (list) list.push(r); else out.set(key, [r]);
  }
  return out;
}

export interface AggregateInput {
  records: UsageRecord[];
  groupBy: UsageGroupBy;
  window: { since: Date; until: Date };
  /** Calls of the other window, already filtered; absent = no comparison. */
  previous?: { records: UsageRecord[]; window: { since: Date; until: Date } };
  routers: RouterConfig[];
}

export function aggregateUsage(input: AggregateInput): UsageAggregateResponse {
  const { groupBy, window, previous } = input;
  const timeGroup = groupBy === 'hour' || groupBy === 'day';
  // Time groups of the other window line up with the current one by position: its calls move forward by the distance between the windows.
  const shift = previous ? window.since.getTime() - previous.window.since.getTime() : 0;
  const current = groups(input.records, groupBy, 0);
  const before = previous ? groups(previous.records, groupBy, timeGroup ? shift : 0) : null;
  const names = new Map(input.routers.map(r => [r.id, r.name]));
  const keys = new Set([...current.keys(), ...(before?.keys() ?? [])]);
  const rows: UsageAggregateRow[] = [...keys].map(key => {
    const row: UsageAggregateRow = { key, ...figures(current.get(key) ?? []) };
    if (groupBy === 'router' && key !== null && names.has(key)) row.label = names.get(key)!;
    if (before) {
      row.previous = figures(before.get(key) ?? []);
      row.delta = delta(row, row.previous);
    }
    return row;
  });
  rows.sort(timeGroup
    ? (a, b) => String(a.key).localeCompare(String(b.key))
    : (a, b) => b.calls - a.calls || String(a.key ?? '').localeCompare(String(b.key ?? '')));
  const totals: UsageAggregateResponse['totals'] = figures(input.records);
  if (previous) {
    totals.previous = figures(previous.records);
    totals.delta = delta(totals, totals.previous);
  }
  const span = (w: { since: Date; until: Date }) => ({ from: w.since.toISOString(), to: w.until.toISOString() });
  return { groupBy, window: span(window), ...(previous ? { compareWindow: span(previous.window) } : {}), totals, rows };
}
