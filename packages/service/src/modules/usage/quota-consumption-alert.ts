/**
 * The hourly token alert on quota models (ROUT-1062). Evaluated every minute from the usage history, so it
 * sees every write point of the usage, whatever lane served the call. `budget.quota_consumption_high` is
 * emitted at most once per router and UTC hour: the last notified hour is claimed in
 * data/quota-alert-state.json before emitting, so a restart in the same hour does not repeat it.
 * An hour with missing data under the threshold is `unknown`: nothing is notified and nothing is claimed.
 */
import type { QuotaAlertStatus, UsageRecord } from '@routerly/shared';
import { readConfig, updateConfig } from '../config/loader.js';
import { emitEvent } from '../notifications/emitter.js';
import { classifyQuotaRecords, HOUR_MS, hourOf, quotaAlertStatus, routersWithAlert, type RouterWithAlert } from './quota-consumption.js';

/** Calls that ended after the last run of an hour are still judged in the first minutes of the next one. */
const CATCH_UP_MS = 5 * 60_000;

/** Claims `hour` for a router; false when that hour (or a later one) was already notified. */
async function claimHour(routerId: string, hour: string, routerIds: Set<string>): Promise<boolean> {
  let claimed = false;
  await updateConfig('quotaAlertState', (state) => {
    if ((state[routerId] ?? '') >= hour) return state;
    claimed = true;
    // Entries of deleted routers are dropped on the way.
    return { ...Object.fromEntries(Object.entries(state).filter(([id]) => routerIds.has(id))), [routerId]: hour };
  });
  return claimed;
}

async function readStatuses(routers: RouterWithAlert[], hours: Date[], readUsage: () => Promise<UsageRecord[]>): Promise<QuotaAlertStatus[]> {
  try {
    const [records, instances, connections, allRouters] = await Promise.all([
      readUsage(), readConfig('instances'), readConfig('connections'), readConfig('routers'),
    ]);
    const since = hours[0]!.getTime();
    const classified = classifyQuotaRecords(records.filter(r => Date.parse(r.timestamp) >= since), { instances, connections, routers: allRouters });
    return hours.flatMap(hour => routers.map(r => quotaAlertStatus(r, hour, classified)));
  } catch (err) {
    console.error('[usage] quota consumption could not be read, the alert state is unknown:', err);
    return hours.flatMap(hour => routers.map((r): QuotaAlertStatus => ({
      routerId: r.id, enabled: true, tokensPerHour: r.quotaConsumptionAlert.tokensPerHour, hour: hour.toISOString(),
      calls: 0, tokens: null, unknownTokenCalls: 0, unclassifiedCalls: 0, state: 'unknown',
    })));
  }
}

/**
 * One round: judges the current hour (and the previous one just after the turn of the hour) and notifies.
 * `readUsage` is shared with the other alerts of the sweep, so a round reads the usage history once.
 */
export async function evaluateQuotaAlerts(
  now: Date = new Date(),
  readUsage: () => Promise<UsageRecord[]> = () => readConfig('usage'),
): Promise<QuotaAlertStatus[]> {
  const allRouters = await readConfig('routers');
  const routers = routersWithAlert(allRouters).filter(r => r.quotaConsumptionAlert.enabled === true);
  // Nothing enabled: the usage history is not even read.
  if (routers.length === 0) return [];
  const current = hourOf(now);
  // Oldest first, so claiming the current hour never hides an unnotified previous one.
  const hours = now.getTime() - current.getTime() < CATCH_UP_MS ? [new Date(current.getTime() - HOUR_MS), current] : [current];
  const statuses = await readStatuses(routers, hours, readUsage);
  const routerIds = new Set(allRouters.map(r => r.id));
  for (const s of statuses.filter(status => status.state === 'high')) {
    try {
      if (!(await claimHour(s.routerId, s.hour, routerIds))) continue;
    } catch (err) {
      console.error('[usage] the quota alert state could not be saved, nothing notified:', err);
      continue;
    }
    await emitEvent('budget.quota_consumption_high', 'warning', {
      routerId: s.routerId, hour: s.hour, tokens: s.tokens, tokensPerHour: s.tokensPerHour,
      calls: s.calls, unknownTokenCalls: s.unknownTokenCalls,
    }, { routerId: s.routerId });
  }
  return statuses;
}

let running = false;

/** The periodic entry point: never overlaps itself and never throws. */
export async function runQuotaAlerts(readUsage?: () => Promise<UsageRecord[]>): Promise<void> {
  if (running) return;
  running = true;
  try {
    await evaluateQuotaAlerts(new Date(), readUsage);
  } catch (err) {
    console.error('[usage] quota consumption alert failed:', err);
  } finally {
    running = false;
  }
}
