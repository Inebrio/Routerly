import type { ResiliencePauseOrigin, ResilienceEntry, ResilienceFault, ResilienceKey, ResilienceSnapshot, ResilienceStore } from '@routerly/shared';

// ponytail: 5 hard faults / 60s rolling window is a guess, tune from real provider incident data.
const BREAKER_FAILURE_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 60_000;

// ponytail: 60s open duration before the first half-open probe (and the wait before an unused probe expires) is a guess, tune from real provider recovery times.
const BREAKER_OPEN_MS = 60_000;

// ponytail: 30s first step, doubled on each consecutive 429 without any provider data, capped at 15 min: a guess, tune from observed rate-limit windows.
const DEFAULT_COOLDOWN_MS = 30_000;
const MAX_BACKOFF_MS = 15 * 60_000;

// ponytail: 5 minute model-instance lockout (longer than the cooldown default, per brief) is a guess, tune from real 404/content-safety recurrence rates.
const MODEL_LOCKOUT_MS = 300_000;

/** Internal bookkeeping the public `ResilienceEntry` doesn't expose. */
interface InternalEntry extends ResilienceEntry {
  /** Compare-and-set flag for `tryProbe` — exactly one half-open probe in flight. */
  probeInFlight: boolean;
  /** Epoch ms the in-flight probe was granted; an unused probe expires after BREAKER_OPEN_MS. */
  probeStartedAt?: number;
  /** Epoch ms of hard faults still inside the rolling window (connection circuit breaker only). */
  faultTimestamps: number[];
  /** Consecutive 429s that arrived without any provider data (doubling step); a success resets it. */
  backoffStep: number;
}

/** A pause whose end the provider declared (reset or retry-after): the only state that survives a restart (ROUT-1092). */
export interface DeclaredPause {
  key: ResilienceKey;
  /** Epoch ms the pause ends */
  until: number;
  origin: 'provider' | 'retry-after';
  window?: string;
  fault: 'rate-limit' | 'quota';
}

function mapKey(key: ResilienceKey): string {
  return `${key.level}:${key.id}`;
}

function toPublicEntry(entry: InternalEntry): ResilienceEntry {
  const out: ResilienceEntry = {
    key: { ...entry.key },
    state: entry.state,
    failureCount: entry.failureCount,
  };
  if (entry.lastFault !== undefined) out.lastFault = entry.lastFault;
  if (entry.openedAt !== undefined) out.openedAt = entry.openedAt;
  if (entry.cooldownUntil !== undefined) out.cooldownUntil = entry.cooldownUntil;
  if (entry.lockoutUntil !== undefined) out.lockoutUntil = entry.lockoutUntil;
  if (entry.reason !== undefined) out.reason = entry.reason;
  if (entry.window !== undefined) out.window = entry.window;
  if (entry.origin !== undefined) out.origin = entry.origin;
  return out;
}

/**
 * In-memory implementation of the 2-level resilience store (connection circuit-breaker and
 * cooldown, model-instance lockout). One `Map<string, InternalEntry>` keyed by
 * `${level}:${id}`, no cross-key coordination.
 *
 * ponytail: `tryProbe`'s compare-and-set is a plain boolean read-then-write, not a real lock —
 * Node's single-threaded event loop makes it atomic within one microtask for this in-process
 * store. A per-key lock only matters once a shared/cluster store (e.g. Redis-backed) replaces
 * this behind the same `ResilienceStore` interface.
 */
export class InMemoryResilienceStore implements ResilienceStore {
  private readonly entries = new Map<string, InternalEntry>();

  private getOrCreate(key: ResilienceKey): InternalEntry {
    const mk = mapKey(key);
    let entry = this.entries.get(mk);
    if (!entry) {
      entry = { key: { ...key }, state: 'closed', failureCount: 0, probeInFlight: false, faultTimestamps: [], backoffStep: 0 };
      this.entries.set(mk, entry);
    }
    return entry;
  }

  record(key: ResilienceKey, fault: ResilienceFault): void {
    const entry = this.getOrCreate(key);
    entry.lastFault = fault.category;

    switch (fault.category) {
      // A client-request problem, not upstream unavailability: lastFault only, never trip/
      // extend/close any breaker, cooldown, or lockout.
      // A moderation refusal judges this prompt, not the model: same treatment, so one refused
      // prompt never locks the model out for every router.
      case 'invalid-request':
      case 'content-safety':
        return;

      case 'auth':
      case 'server':
      case 'timeout':
        this.recordHardFault(entry);
        return;

      case 'rate-limit':
      case 'quota':
        this.recordCooldown(entry, fault);
        return;

      case 'model-not-found':
        this.recordLockout(entry);
        return;
    }
  }

  /** A success closes the breaker from any state: demoted (open) connections are still dispatched as last resort. */
  recordSuccess(key: ResilienceKey): void {
    const entry = this.entries.get(mapKey(key));
    if (!entry) return;
    entry.backoffStep = 0; // the account answers: the next 429 without data starts again at 30s; a running pause stays
    if (entry.state === 'closed') return;
    entry.state = 'closed';
    entry.failureCount = 0;
    entry.faultTimestamps = [];
    delete entry.openedAt;
    entry.probeInFlight = false;
    delete entry.probeStartedAt;
  }

  private recordHardFault(entry: InternalEntry): void {
    const now = Date.now();

    if (entry.state === 'half-open') {
      // A hard fault during the single half-open probe is direct evidence the provider is still
      // down: reopen immediately rather than waiting for the full threshold again.
      entry.faultTimestamps = [now];
      entry.failureCount = 1;
      entry.state = 'open';
      entry.openedAt = now;
      entry.probeInFlight = false;
      return;
    }

    entry.faultTimestamps.push(now);
    entry.faultTimestamps = entry.faultTimestamps.filter((t) => now - t <= BREAKER_WINDOW_MS);
    entry.failureCount = entry.faultTimestamps.length;

    if (entry.state === 'closed' && entry.failureCount >= BREAKER_FAILURE_THRESHOLD) {
      entry.state = 'open';
      entry.openedAt = now;
    }
  }

  private recordCooldown(entry: InternalEntry, fault: ResilienceFault): void {
    const now = Date.now();
    const retryUntil = fault.retryAfterMs !== undefined ? now + fault.retryAfterMs : undefined;
    const providerUntil = fault.resetAt;
    let until: number;
    let origin: ResiliencePauseOrigin;
    if (retryUntil === undefined && providerUntil === undefined) {
      // No data from the provider. A pause already running keeps its end and the step (N simultaneous 429 = one step).
      if (entry.cooldownUntil !== undefined && now < entry.cooldownUntil) return;
      until = now + Math.min(DEFAULT_COOLDOWN_MS * 2 ** entry.backoffStep, MAX_BACKOFF_MS);
      entry.backoffStep++;
      origin = 'backoff';
    } else {
      until = Math.max(retryUntil ?? 0, providerUntil ?? 0);
      origin = fault.origin === 'provider' && providerUntil !== undefined && providerUntil >= (retryUntil ?? 0) ? 'provider' : 'retry-after';
    }
    // The longest cooldown wins: a shorter end from a later response never shortens a running one (ROUT-1086).
    if (entry.cooldownUntil !== undefined && until <= entry.cooldownUntil && now < entry.cooldownUntil) return;
    entry.cooldownUntil = until;
    entry.reason = 'provider-limit';
    entry.origin = origin;
    if (origin === 'provider' && fault.window !== undefined) entry.window = fault.window; else delete entry.window;
  }

  private recordLockout(entry: InternalEntry): void {
    entry.lockoutUntil = Date.now() + MODEL_LOCKOUT_MS;
  }

  isAvailable(key: ResilienceKey): boolean {
    const entry = this.entries.get(mapKey(key));
    if (!entry) return true;

    const now = Date.now();
    if (entry.state === 'open') return false;
    // Only the request granted by tryProbe() may pass during half-open; everything else waits.
    if (entry.state === 'half-open') return false;
    if (entry.cooldownUntil !== undefined && now < entry.cooldownUntil) return false;
    if (entry.lockoutUntil !== undefined && now < entry.lockoutUntil) return false;
    return true;
  }

  tryProbe(key: ResilienceKey): boolean {
    const entry = this.entries.get(mapKey(key));
    if (!entry) return true;

    const now = Date.now();
    if (entry.state === 'open') {
      // openedAt is always set in the same assignment that sets state='open' (recordHardFault).
      if (now < entry.openedAt! + BREAKER_OPEN_MS) return false;
      entry.state = 'half-open';
      entry.probeInFlight = true;
      entry.probeStartedAt = now;
      return true;
    }

    // `probeInFlight` is set when state becomes 'half-open' (above) and cleared by recordSuccess()
    // or a hard fault reopening it. A probe whose outcome never came back (candidate not chosen)
    // expires after BREAKER_OPEN_MS, so the breaker can never wedge half-open.
    if (entry.state === 'half-open') {
      if (now - (entry.probeStartedAt ?? 0) < BREAKER_OPEN_MS) return false; // atomic compare-and-set: single probe already out
      entry.probeStartedAt = now;
      return true;
    }

    return true; // closed: nothing to probe, already available
  }

  snapshot(): ResilienceSnapshot {
    return {
      entries: Array.from(this.entries.values()).map(toPublicEntry),
      generatedAt: Date.now(),
    };
  }

  clearCooldown(key: ResilienceKey): boolean {
    const entry = this.entries.get(mapKey(key));
    if (!entry) return false;
    const running = entry.cooldownUntil !== undefined && Date.now() < entry.cooldownUntil;
    delete entry.cooldownUntil;
    delete entry.reason;
    delete entry.window;
    delete entry.origin;
    entry.backoffStep = 0;
    return running;
  }

  /** Running pauses with a declared end; breakers, lockouts and doubling pauses stay in memory. */
  declaredPauses(now = Date.now()): DeclaredPause[] {
    const out: DeclaredPause[] = [];
    for (const e of this.entries.values()) {
      if (e.cooldownUntil === undefined || e.cooldownUntil <= now || (e.origin !== 'provider' && e.origin !== 'retry-after')) continue;
      out.push({
        key: { ...e.key }, until: e.cooldownUntil, origin: e.origin,
        ...(e.window !== undefined ? { window: e.window } : {}),
        fault: e.lastFault === 'quota' ? 'quota' : 'rate-limit',
      });
    }
    return out;
  }

  /** Puts back a pause read from the limits file at start. */
  restorePause(p: DeclaredPause): void {
    const entry = this.getOrCreate(p.key);
    entry.lastFault = p.fault;
    entry.cooldownUntil = p.until;
    entry.reason = 'provider-limit';
    entry.origin = p.origin;
    if (p.window !== undefined) entry.window = p.window; else delete entry.window;
  }

  reset(key?: ResilienceKey): void {
    if (!key) {
      this.entries.clear();
      return;
    }
    this.entries.delete(mapKey(key));
  }
}
