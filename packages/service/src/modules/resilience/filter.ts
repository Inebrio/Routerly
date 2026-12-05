import type { ResilienceEntry, ResilienceKey, ResilienceLevel, ResilienceStore } from '@routerly/shared';
import type { CandidateModel } from '../routing/policies/types.js';
import { resilienceKeys } from './keys.js';

export interface ResilienceExclusion {
  modelId: string;
  level: ResilienceLevel;
  /** `cooldown`: a rate limit or quota window; `lockout`: a model locked after repeated faults. */
  reason: 'cooldown' | 'lockout';
  until?: number;
}

export interface FilterAvailableResult {
  /** Candidates that can be dispatched now; a connection whose breaker is open stays here marked `resilienceDemoted`. */
  available: CandidateModel[];
  excluded: ResilienceExclusion[];
}

function entryFor(store: ResilienceStore, key: ResilienceKey): ResilienceEntry | undefined {
  return store.snapshot().entries.find(e => e.key.level === key.level && e.key.id === key.id);
}

/**
 * Picks the single timestamp that best represents "when does this key recover", in the
 * priority order the brief specifies: cooldownUntil, then lockoutUntil, then openedAt.
 */
function untilFor(entry: ResilienceEntry | undefined): number | undefined {
  if (!entry) return undefined;
  return entry.cooldownUntil ?? entry.lockoutUntil ?? entry.openedAt;
}

/**
 * A cooldown or lockout still running on this entry. Cooldowns/lockouts have no probe: they simply
 * expire once the clock passes `until`. A connection entry can carry a breaker AND a cooldown at once.
 */
function hasTimedBlock(entry: ResilienceEntry | undefined, now: number): boolean {
  return entry !== undefined && ((entry.cooldownUntil ?? 0) > now || (entry.lockoutUntil ?? 0) > now);
}

/**
 * Resilience pre-filter. A candidate blocked by a cooldown or lockout is excluded until it expires.
 * A candidate blocked only by an open/half-open breaker is NOT removed: it is kept and marked
 * `resilienceDemoted`, so the router sends it last (ROUT-573 demotes). It is still dispatched when
 * the others fail, and a success closes its breaker. One half-open probe per breaker can make it
 * a normal candidate again. If nothing is passable, falls back to the single candidate closest to recovery.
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
    const now = Date.now();
    const timed = blockers.find(([, key]) => hasTimedBlock(entryFor(store, key), now));
    if (timed) {
      const [level, key] = timed;
      const entry = entryFor(store, key);
      const until = untilFor(entry);
      const reason = (entry?.cooldownUntil ?? 0) > now ? 'cooldown' : 'lockout';
      excluded.push({ modelId: candidate.model.id, level, reason, ...(until !== undefined ? { until } : {}) });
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

  if (available.length === 0 && excluded.length > 0) {
    const fallback = [...excluded].sort((a, b) => {
      const ua = a.until ?? Infinity;
      const ub = b.until ?? Infinity;
      if (ua !== ub) return ua - ub;
      return a.modelId.localeCompare(b.modelId);
    })[0]!;

    available.push(excludedCandidates.get(fallback.modelId)!);
  }

  return { available, excluded };
}
