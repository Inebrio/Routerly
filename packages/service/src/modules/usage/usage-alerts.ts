/**
 * Consumption alerts of a router (ROUT-1138): quota tokens of the last 60 minutes and cache write tokens per
 * message, judged every minute by the usage sweep on the measures of cache-metrics (one definition for the API,
 * the CLI, MCP and the dashboard). One event when an alert crosses its threshold; it is re-armed when the value
 * is measured under it again. The state lives in memory: after a restart an alert still over notifies once more.
 */
import { isCompletionCall, type CacheQuotaMetrics, type RouterConfig, type UsageAlertStatus, type UsageRecord } from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { emitEvent } from '../notifications/emitter.js';
import { cacheQuotaSummary } from './cache-metrics.js';
import type { QuotaConfig } from './quota-consumption.js';

/**
 * Cache writes per message are judged only over at least this many requests that reported writes: the first
 * request of a session writes the whole context, so a handful of requests says nothing about the average.
 */
export const CACHE_WRITES_MIN_REQUESTS = 5;
const WINDOW_MINUTES = 60;

const EVENTS = { quotaRate: 'budget.quota_rate_exceeded', cacheWrites: 'budget.cache_writes_exceeded' } as const;

const hasAlert = (r: RouterConfig) => (r.kind ?? 'router') === 'router'
  && (r.usageAlerts?.quotaRate?.enabled === true || r.usageAlerts?.cacheWrites?.enabled === true);

/** Status of the enabled alerts of a router, from its measures over the window (undefined: no calls). */
export function usageAlertStatus(router: RouterConfig, m: CacheQuotaMetrics | undefined): UsageAlertStatus[] {
  const out: UsageAlertStatus[] = [];
  const { quotaRate, cacheWrites } = router.usageAlerts ?? {};
  if (quotaRate?.enabled === true) {
    const threshold = quotaRate.maxTokensPerHour;
    const value = m?.quotaTokensLastHour ?? 0;
    // The measured sum is a minimum: over it is over even with missing calls, under it is not known.
    const missing = m ? m.unweightedCalls + m.unknownTokenCalls + m.unclassifiedCalls : 0;
    const state = value > threshold ? 'over' : missing > 0 ? 'unknown' : 'ok';
    out.push({ routerId: router.id, alert: 'quotaRate', threshold, value, requests: m?.requests ?? 0, state });
  }
  if (cacheWrites?.enabled === true) {
    const threshold = cacheWrites.maxTokensPerMessage;
    const requests = m?.requestsWithCacheWrites ?? 0;
    const value = requests >= CACHE_WRITES_MIN_REQUESTS ? m!.cacheWriteTokensPerMessage : null;
    const state = value === null ? 'unknown' : value > threshold ? 'over' : 'ok';
    out.push({ routerId: router.id, alert: 'cacheWrites', threshold, value, requests, state });
  }
  return out;
}

/** `routerId:alert` -> true while the alert is over and already notified. */
const over = new Map<string, boolean>();

/** Test hook: forgets the in-memory state, as a restart would. */
export function resetUsageAlertState(): void {
  over.clear();
}

/** The model that answered most client calls of the window (decision models left out), for the notification. */
function mainModel(records: UsageRecord[]): string | null {
  const counts = new Map<string, number>();
  for (const r of records) if (r.modelId && isCompletionCall(r.callType)) counts.set(r.modelId, (counts.get(r.modelId) ?? 0) + 1);
  let best: string | null = null;
  for (const [id, count] of counts) if (best === null || count > counts.get(best)!) best = id;
  return best;
}

/** One round over the routers with an alert on. `readUsage` is shared with the other alerts of the sweep. */
export async function evaluateUsageAlerts(
  now: Date = new Date(),
  readUsage: () => Promise<UsageRecord[]> = () => readConfig('usage'),
): Promise<UsageAlertStatus[]> {
  const allRouters = await readConfig('routers');
  const routers = allRouters.filter(hasAlert);
  // Alerts turned off or of deleted routers start armed if turned on again.
  const live = new Set(routers.flatMap(r => usageAlertStatus(r, undefined).map(s => `${r.id}:${s.alert}`)));
  for (const key of over.keys()) if (!live.has(key)) over.delete(key);
  // Nothing enabled: the usage history is not even read.
  if (routers.length === 0) return [];

  let records: UsageRecord[];
  let quotaConfig: QuotaConfig;
  try {
    const [usage, instances, connections] = await Promise.all([readUsage(), readConfig('instances'), readConfig('connections')]);
    const since = now.getTime() - WINDOW_MINUTES * 60_000;
    records = usage.filter(r => { const t = Date.parse(r.timestamp); return t > since && t <= now.getTime(); });
    quotaConfig = { instances, connections, routers: allRouters };
  } catch (err) {
    // Unknown for every router: no state changes.
    console.error('[usage] consumption alerts: the usage could not be read, nothing judged:', err);
    return [];
  }

  const statuses: UsageAlertStatus[] = [];
  for (const router of routers) {
    try {
      const mine = records.filter(r => r.routerId === router.id);
      const metrics = mine.length
        ? cacheQuotaSummary({ ...quotaConfig, records: mine, context: mine, lastHour: mine, allInWindow: null }).byRouter[router.id]
        : undefined;
      for (const s of usageAlertStatus(router, metrics)) {
        statuses.push(s);
        const key = `${router.id}:${s.alert}`;
        if (s.state === 'ok') over.set(key, false);
        if (s.state !== 'over' || over.get(key)) continue;
        over.set(key, true);
        await emitEvent(EVENTS[s.alert], 'warning', {
          routerId: router.id, routerName: router.name, value: s.value, threshold: s.threshold,
          windowMinutes: WINDOW_MINUTES, requests: s.requests, mainModelId: mainModel(mine),
        }, { routerId: router.id });
      }
    } catch (err) {
      console.error(`[usage] consumption alerts of router ${router.id} failed:`, err);
    }
  }
  return statuses;
}

let running = false;

/** The periodic entry point: never overlaps itself and never throws. */
export async function runUsageAlerts(readUsage?: () => Promise<UsageRecord[]>, now?: Date): Promise<void> {
  if (running) return;
  running = true;
  try {
    await evaluateUsageAlerts(now, readUsage);
  } catch (err) {
    console.error('[usage] consumption alerts failed:', err);
  } finally {
    running = false;
  }
}
