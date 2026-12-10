/**
 * Hysteresis memory of the `quota-throttle` policy (ROUT-1373): per connection, and per window and
 * effective settings (so routers with the same settings share it). Saved in `data/provider-limits.json`
 * with the readings (`resilience/limits-file.ts`), so a restart does not lift a reduction.
 */
export interface ThrottleState {
  /** Share of the requests the window grants, 0..1 */
  grant: number;
  /** When the grant last changed (epoch ms) */
  changedAt: number;
  /** Reset of the period the grant belongs to (epoch ms) */
  resetsAt: number;
  /** Last use, for pruning (epoch ms) */
  seenAt: number;
}

export const THROTTLE_KEEP_MS = 2 * 86_400_000;

const states = new Map<string, Map<string, ThrottleState>>();

export function getThrottle(connectionId: string, key: string): ThrottleState | undefined {
  return states.get(connectionId)?.get(key);
}

export function putThrottle(connectionId: string, key: string, state: ThrottleState): void {
  const cur = states.get(connectionId) ?? new Map<string, ThrottleState>();
  // Settings changes leave entries behind: they go when nobody uses them any more.
  for (const [k, s] of cur) if (state.seenAt - s.seenAt > THROTTLE_KEEP_MS) cur.delete(k);
  cur.set(key, state);
  states.set(connectionId, cur);
}

export function allThrottle(): ReadonlyMap<string, ReadonlyMap<string, ThrottleState>> {
  return states;
}

export function forgetThrottle(connectionId: string): void {
  states.delete(connectionId);
}

/** Test helper. */
export function clearThrottle(): void {
  states.clear();
}
