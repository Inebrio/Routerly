import { isPeriodQuotaKind, quotaRemainingShare, QUOTA_RESERVE_DEFAULT_PERCENT, type QuotaWindowStatus } from '@routerly/shared';
import type { PolicyFn } from './types.js';
import { getConnectionQuotaWindows } from '../../budget/budget.js';
import { readConfig } from '../../config/loader.js';
import { averagePricePerMillion, ratesFor } from '../../../lib/cost.js';
import { estimateInputTokens } from '../request-content.js';

/**
 * Policy: quota-reserve (ROUT-573)
 *
 * Keeps the last share of a quota window for priority routers. A candidate is quota-based when its
 * connection has at least one quota window (session, daily, weekly, monthly); rate-limit windows
 * (requests/tokens per minute) and prepaid balances are not quota and are ignored.
 * Below `reservePercent` of the tightest quota window, a router without `quotaPriority` demotes
 * the candidate (it goes last, never excluded: the request is never blocked by this policy).
 *
 * The windows come from `getConnectionQuotaWindows` (ROUT-570): source chain, expiry and `stale` are
 * its job. No window or a failed read = unknown quota: the candidate is untouched (ARCHITECTURE 5).
 * Every point is 0.5, so the policy abstains from the weighted mean; its only effect is `demotes`.
 */
export const quotaReservePolicy: PolicyFn = async ({ request, candidates, config, routerId, log, at = new Date() }) => {
  const cfg = config as { reservePercent?: unknown } | undefined;
  const reserve = typeof cfg?.reservePercent === 'number' && Number.isFinite(cfg.reservePercent)
    ? Math.min(100, Math.max(0, cfg.reservePercent)) : QUOTA_RESERVE_DEFAULT_PERCENT;
  const router = (await readConfig('routers')).find(r => r.id === routerId);
  const priority = router?.quotaPriority === true;

  // One read per connection per call.
  const reads = new Map<string, Promise<QuotaWindowStatus[]>>();
  const windowsOf = (connectionId: string | undefined): Promise<QuotaWindowStatus[]> => {
    if (!connectionId) return Promise.resolve([]);
    if (!reads.has(connectionId)) {
      reads.set(connectionId, getConnectionQuotaWindows(connectionId).catch(err => {
        log?.warn({ connectionId, err: err instanceof Error ? err.message : String(err) }, 'quota-reserve: quota read failed, treated as unknown');
        return [] as QuotaWindowStatus[];
      }));
    }
    return reads.get(connectionId)!;
  };

  type Row = { model: (typeof candidates)[number]['model']; tight: QuotaWindowStatus | null; share: number | null };
  const rows: Row[] = await Promise.all(candidates.map(async (c): Promise<Row> => {
    const quota = (await windowsOf((c.model as { connectionId?: string }).connectionId)).filter(w => isPeriodQuotaKind(w.kind) && w.limit > 0);
    if (quota.length === 0) return { model: c.model, tight: null, share: null };
    const shares = quota.map(w => quotaRemainingShare(w)! * 100); // limit > 0: filtered above
    const i = shares.indexOf(Math.min(...shares));
    return { model: c.model, tight: quota[i]!, share: shares[i]! };
  }));

  const inputTokens = estimateInputTokens(request);
  const priceOf = (cost: Parameters<typeof ratesFor>[0] | undefined) => averagePricePerMillion(cost ? ratesFor(cost, inputTokens, at) : undefined, at);
  const isDemoted = (r: Row) => !priority && r.share !== null && r.share < reserve;
  // Cheapest pay-per-use candidate: what the call costs when it moves off the quota.
  const alt = rows.filter(r => r.tight === null).map(r => priceOf(r.model.cost)).filter((v): v is number => v !== null);
  const bestPay = alt.length ? Math.min(...alt) : null;

  const routing = rows.map(r => {
    const base = { model: r.model.id, point: 0.5 };
    if (!r.tight || r.share === null) return base;
    const demoted = isDemoted(r);
    const own = priceOf(r.model.cost);
    return {
      ...base,
      quota_source: r.tight.origin,
      ...(r.tight.stale ? { stale: true } : {}),
      window: r.tight.window,
      remainingPercent: +r.share.toFixed(2),
      reservePercent: reserve,
      priority,
      demoted,
      ...(demoted ? (own === null || bestPay === null
        ? { priceUnknown: true, extraCostPerMillion: null }
        : { quotaCostPerMillion: own, payPerUseCostPerMillion: bestPay, extraCostPerMillion: +(bestPay - own).toFixed(6) }) : {}),
    };
  });

  const demotes = rows.filter(isDemoted).map(r => r.model.id);
  return { routing, ...(demotes.length ? { demotes } : {}) };
};
