import type { ResilienceKey, ResilienceLevel, ResilienceLimitInfo, ResilienceStore } from '@routerly/shared';
import type { CandidateModel } from '../routing/policies/types.js';
import { resilienceKeys } from './keys.js';
import { timedBlock } from './routing.js';

export interface ResilienceExclusion {
  modelId: string;
  level: ResilienceLevel;
  /** `cooldown`: a rate limit or quota window; `lockout`: a model locked after repeated faults. */
  reason: 'cooldown' | 'lockout';
  until?: number;
  /** The cooldown's provider limit, when the pause names one (ROUT-1200); absent otherwise. */
  limit?: ResilienceLimitInfo;
}

/**
 * A cooldown whose end the provider declared (a quota window header or Retry-After, ROUT-1199): the account is out
 * until then, so it is never called as a last resort (ROUT-1089). A progressive wait, a lockout or a pause saved
 * without an origin is not declared (absent stays absent, L12).
 */
export function isDeclaredPause(e: Pick<ResilienceExclusion, 'reason' | 'limit'>): boolean {
  return e.reason === 'cooldown' && (e.limit?.origin === 'provider' || e.limit?.origin === 'retry-after');
}

export interface FilterAvailableResult {
  /** Candidates that can be dispatched now; a connection whose breaker is open stays here marked `resilienceDemoted`. */
  available: CandidateModel[];
  excluded: ResilienceExclusion[];
}

/**
 * Resilience pre-filter. A candidate blocked by a cooldown or lockout is excluded until it expires.
 * A candidate blocked only by an open/half-open breaker is NOT removed: it is kept and marked
 * `resilienceDemoted`, so the router sends it last (ROUT-573 demotes). It is still dispatched when
 * the others fail, and a success closes its breaker. One half-open probe per breaker can make it
 * a normal candidate again. If nothing is passable, falls back to the single candidate closest to recovery,
 * never one whose pause the provider declared (ROUT-1089): that account is out until the declared end.
 */
export function filterAvailable(candidates: CandidateModel[], store: ResilienceStore): FilterAvailableResult {
  const available: CandidateModel[] = [];
  const excluded: ResilienceExclusion[] = [];
  const excludedCandidates = new Map<string, CandidateModel>();

  for (const candidate of candidates) {
    const keys = resilienceKeys(candidate.model);
    const entries = Object.entries(keys) as [ResilienceLevel, ResilienceKey][];

    // Pass 1 — read-only: collect every key currently blocking this candidate. `isAvailable` has
    // no side effects, so this cannot spend a probe.
    const blockers = entries.filter(([, key]) => !store.isAvailable(key));

    if (blockers.length === 0) {
      available.push(candidate);
      continue;
    }

    // Pass 2 — mutate LAST, and only when it decides the outcome. A cooldown or lockout excludes
    // outright: its probe-less expiry is the only way back, and a probe must not be spent on a
    // candidate that stays excluded (it would wedge the breaker half-open).
    const timed = timedBlock(store, candidate.model);
    if (timed) {
      excluded.push({ modelId: candidate.model.id, level: timed.level, reason: timed.reason, until: timed.until, ...(timed.limit ? { limit: timed.limit } : {}) });
      excludedCandidates.set(candidate.model.id, candidate);
      continue;
    }

    // Only breaker keys block it: one probe may let it through as a normal candidate; otherwise it is demoted.
    const [, key] = blockers[0]!;
    if (blockers.length === 1 && store.tryProbe(key)) {
      available.push(candidate);
      continue;
    }
    available.push({ ...candidate, resilienceDemoted: true });
  }

  const lastResorts = excluded.filter(e => !isDeclaredPause(e));
  if (available.length === 0 && lastResorts.length > 0) {
    const fallback = [...lastResorts].sort((a, b) => {
      const ua = a.until ?? Infinity;
      const ub = b.until ?? Infinity;
      if (ua !== ub) return ua - ub;
      return a.modelId.localeCompare(b.modelId);
    })[0]!;

    available.push(excludedCandidates.get(fallback.modelId)!);
  }

  return { available, excluded };
}
