/**
 * Fallback counter (ROUT-1063): how many requests were answered by a fallback model, per router
 * and per fallback model, and whether that model is billed against a subscription quota.
 *
 * In-process by design: a usage record cannot tell that a response is a fallback, so the count is
 * taken where the fallback is born (the lane that moves from a failed primary to the next model).
 * It starts at zero on every service start, like the other counters of the process; the usage
 * records remain the persistent history.
 */

export interface FallbackCount {
  routerId: string;
  fallbackModelId: string;
  /** The fallback model is on a provider billed against a subscription quota (`isQuotaProvider`). */
  quota: boolean;
  value: number;
}

const counts = new Map<string, FallbackCount>();

/** Counts one request answered by `fallbackModelId` after the primary failed. */
export function recordFallback(entry: { routerId: string; fallbackModelId: string; quota: boolean }): void {
  const key = JSON.stringify([entry.routerId, entry.fallbackModelId, entry.quota]);
  const current = counts.get(key);
  if (current) current.value += 1;
  else counts.set(key, { ...entry, value: 1 });
}

/** Snapshot of every counter, a copy: callers cannot change the counts. */
export function getFallbackCounts(): FallbackCount[] {
  return [...counts.values()].map((c) => ({ ...c }));
}

/** Test support only: clears every counter. */
export function resetFallbackCounts(): void {
  counts.clear();
}
