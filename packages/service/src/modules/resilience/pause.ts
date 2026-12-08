import type { ConnectionPause, ResilienceEntry, ResilienceSnapshot } from '@routerly/shared';

/** A provider-limit pause still running at `now`; breaker, lockout and reason-less cooldowns are not quota pauses. */
function running(e: ResilienceEntry, now: number): e is ResilienceEntry & { cooldownUntil: number } {
  return e.reason === 'provider-limit' && e.cooldownUntil !== undefined && e.cooldownUntil > now;
}

function shape(e: ResilienceEntry & { cooldownUntil: number }, scope: ConnectionPause['scope']): ConnectionPause {
  return {
    until: new Date(e.cooldownUntil).toISOString(),
    ...(e.window !== undefined ? { window: e.window } : {}),
    // recordCooldown always sets origin together with reason; `backoff` only covers a foreign entry
    source: e.origin ?? 'backoff',
    scope,
  };
}

/**
 * Provider-limit pause of a connection, derived from the snapshot (never saved, ROUT-1277).
 * The connection's own key wins; otherwise the paused models of the connection, with the farthest end.
 */
export function connectionPause(snapshot: ResilienceSnapshot, connectionId: string, modelIds: string[], now: number): ConnectionPause | null {
  const own = snapshot.entries.find((e) => e.key.level === 'connection' && e.key.id === connectionId);
  if (own && running(own, now)) return shape(own, 'connection');
  const ids = new Set(modelIds);
  const paused = snapshot.entries.filter((e): e is ResilienceEntry & { cooldownUntil: number } => e.key.level === 'model' && ids.has(e.key.id) && running(e, now));
  if (paused.length === 0) return null;
  const last = paused.reduce((a, b) => (b.cooldownUntil > a.cooldownUntil ? b : a));
  return { ...shape(last, 'models'), modelIds: paused.map((e) => e.key.id).sort() };
}
