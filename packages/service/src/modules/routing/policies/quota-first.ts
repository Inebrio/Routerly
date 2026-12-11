import type { PolicyFn } from './types.js';
import { quotaRemainingShare, type QuotaWindowStatus } from '@routerly/shared';
import { getConnectionQuotaWindows } from '../../budget/budget.js';
import { readConfig } from '../../config/loader.js';

/**
 * Policy: quota-first (ROUT-571)
 *
 * Consumes the free allowance of a connection before anything else. The free allowance is the
 * window named by `connection.quota.freeWindow`; its value comes from the quota source chain of
 * ROUT-570 (header > declared > measured, with expiry and `stale`).
 *
 * Score per model:
 *  - free window with remaining quota → 0.9 + 0.1 × remaining/limit (so, on a tie, the larger
 *    residual wins; a full window scores 1.0)
 *  - free window exhausted            → `baseScore`; with `onExhausted: "last-resort"` also demoted (last resort)
 *  - no free window, or no valid reading → `baseScore` (default 0.5): missing data never penalises
 *    nor excludes a model.
 *
 * "last-resort" uses the engine `demotes` outcome: the model stays servable after all the others, so it never empties the pool.
 * Config: { onExhausted?: 'base' | 'last-resort', baseScore?: number (0–1) }. Inactive unless listed.
 * The reading is taken at call time, so a window reset (new `resetsAt`) gives the quota back.
 */
export const quotaFirstPolicy: PolicyFn = async ({ candidates, config }) => {
  const baseScore = typeof config?.baseScore === 'number' ? Math.max(0, Math.min(1, config.baseScore)) : 0.5;
  const lastResort = config?.onExhausted === 'last-resort';
  const connections = await readConfig('connections');
  const now = new Date();
  const windows = new Map<string, Promise<QuotaWindowStatus[]>>();

  const rows = await Promise.all(candidates.map(async ({ model }) => {
    const connectionId = (model as { connectionId?: string }).connectionId;
    const freeWindow = connectionId ? connections.find(c => c.id === connectionId)?.quota?.freeWindow : undefined;
    if (!connectionId || !freeWindow) return { model: model.id, point: baseScore, quota_state: 'none' as const };
    if (!windows.has(connectionId)) windows.set(connectionId, getConnectionQuotaWindows(connectionId, now));
    const w = (await windows.get(connectionId)!).find(x => x.window === freeWindow);
    if (!w) return { model: model.id, point: baseScore, quota_state: 'unknown' as const };
    const trace = { quota_source: w.origin, ...(w.stale ? { stale: true } : {}), remaining: w.remaining, limit: w.limit, ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}) };
    if (w.remaining <= 0) return { model: model.id, point: baseScore, quota_state: 'exhausted' as const, ...trace };
    return { model: model.id, point: Math.min(1, Math.max(baseScore, 0.9 + 0.1 * (quotaRemainingShare(w) ?? 1))), quota_state: 'available' as const, ...trace };
  }));

  const exhausted = rows.filter(r => r.quota_state === 'exhausted');
  // "last-resort": demoted by the engine (ROUT-573), never removed, so no policy mix can empty the pool.
  const demotes = lastResort ? exhausted.map(r => r.model) : [];
  return { routing: rows, ...(demotes.length ? { demotes } : {}) };
};
