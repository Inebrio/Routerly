// ─── Resilience (circuit breaker) types ──────────────────────────────────────

/** Scope a circuit breaker key applies to. */
export type ResilienceLevel = 'connection' | 'model';

/** Circuit breaker state machine. */
export type ResilienceState = 'closed' | 'open' | 'half-open';

/** Classification of an upstream provider failure. */
export interface ResilienceFault {
  category:
    | 'auth'
    | 'rate-limit'
    | 'quota'
    | 'timeout'
    | 'server'
    | 'invalid-request'
    | 'model-not-found'
    | 'content-safety';
  /** Milliseconds to wait before retrying, derived from provider retry-after headers. */
  retryAfterMs?: number;
  /** Epoch ms when a quota/rate-limit window resets, if the provider communicated one. */
  resetAt?: number;
  /** Why the pause exists. Only set when the provider's own limit stops the account or model (ROUT-1199). */
  reason?: ResiliencePauseReason;
  /** Quota window that ends the pause (e.g. `unified-5h`), when the provider named one. */
  window?: string;
  /** Where the end of the pause comes from; `provider` = a quota window header (resetAt). */
  origin?: ResiliencePauseOrigin;
  /** `model`: the pause belongs to the called model, not to the connection (a family window such as `unified-7d_opus`). */
  scope?: 'model';
  /** Second pause on the called model's key, when a connection window and a family window are rejected together. */
  modelPause?: ResilienceFault;
}

export type ResiliencePauseReason = 'provider-limit';
export type ResiliencePauseOrigin = 'provider' | 'retry-after' | 'backoff';

/**
 * Why a pause exists, as it travels with a block or a trace exclusion (ROUT-1200): the cooldown the
 * deciding entry describes — not the lockout — with the quota window and the end's origin when known.
 * Absent when the pause is not a provider limit; consumers render it as absent, never as a default.
 */
export interface ResilienceLimitInfo {
  reason: ResiliencePauseReason;
  /** Quota window that ends the pause (e.g. `unified-5h`, `unified-7d_opus`), when the provider named one. */
  window?: string;
  /** Where the end of the pause comes from. */
  origin?: ResiliencePauseOrigin;
}

/** Identifies the breaker for a given connection or model. */
export interface ResilienceKey {
  level: ResilienceLevel;
  id: string;
}

/** Persisted state for a single resilience key. */
export interface ResilienceEntry {
  key: ResilienceKey;
  state: ResilienceState;
  lastFault?: ResilienceFault['category'];
  failureCount: number;
  openedAt?: number; // epoch ms when it left 'closed'
  cooldownUntil?: number; // epoch ms; connection cooldown / rate-limit
  lockoutUntil?: number; // epoch ms; model-instance lockout (longer)
  /** Of the current cooldown (ROUT-1199): why, which quota window ends it, and where the end comes from. */
  reason?: ResiliencePauseReason;
  window?: string;
  origin?: ResiliencePauseOrigin;
}

/** Point-in-time read of every tracked resilience entry. */
export interface ResilienceSnapshot {
  entries: ResilienceEntry[];
  generatedAt: number;
}

/** Tracks circuit-breaker / cooldown / lockout state across connection and model levels. */
export interface ResilienceStore {
  record(key: ResilienceKey, fault: ResilienceFault): void;
  recordSuccess(key: ResilienceKey): void; // closes a half-open probe; no-op otherwise
  snapshot(): ResilienceSnapshot;
  isAvailable(key: ResilienceKey): boolean;
  tryProbe(key: ResilienceKey): boolean; // atomic compare-and-set: exactly one half-open probe
  reset(key?: ResilienceKey): void; // key omitted -> reset all
  /** Ends only the provider-limit pause of a key; lockout and breaker stay. True when a pause was running (ROUT-1277). */
  clearCooldown(key: ResilienceKey): boolean;
}

/**
 * Provider-limit pause of a connection, derived from the resilience snapshot at read time and never
 * saved (ROUT-1277). `connection`: the account's own key is paused; `models`: only some of its models
 * (family windows such as `unified-7d_opus`), with `until` the farthest end.
 */
export interface ConnectionPause {
  /** ISO UTC end of the pause. */
  until: string;
  window?: string;
  source: ResiliencePauseOrigin;
  scope: 'connection' | 'models';
  modelIds?: string[];
}
