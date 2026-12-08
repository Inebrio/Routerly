import type { ModelConfig, ResilienceEntry, ResilienceLevel, ResilienceLimitInfo, ResilienceStore } from '@routerly/shared';
import { resilienceKeys } from './keys.js';

/**
 * The one resilience rule for every call Routerly makes for itself (routing model, call configuration, decision
 * models, ranking, embeddings): a model whose connection or instance is cooling down or locked out is not called;
 * a model whose connection breaker is open goes last, and one half-open probe may be granted. The rule lives here,
 * next to `filterAvailable` (the candidates of a request), so the two cannot drift apart (ROUT-1086, ROUT-999).
 */

/** A cooldown or lockout still running on a model. `until` is the epoch ms it ends (the furthest active one). */
export interface RoutingBlock {
  level: ResilienceLevel;
  /** `cooldown`: a rate limit or quota window is running (retriable); `lockout`: only a model lockout is. */
  reason: 'cooldown' | 'lockout';
  until: number;
  /** The cooldown the deciding entry describes, when it names a provider limit (ROUT-1200); absent otherwise. */
  limit?: ResilienceLimitInfo;
}

function entryFor(store: ResilienceStore, level: ResilienceLevel, id: string): ResilienceEntry | undefined {
  return store.snapshot().entries.find(e => e.key.level === level && e.key.id === id);
}

/**
 * Read-only: the cooldown or lockout still running on this model, connection first. Cooldowns and lockouts have
 * no probe: they expire when the clock passes `until`. An expired one does not count, even if the other is running.
 */
export function timedBlock(store: ResilienceStore | undefined, model: ModelConfig, now = Date.now()): RoutingBlock | undefined {
  if (!store) return undefined;
  const keys = resilienceKeys(model);
  for (const level of ['connection', 'model'] as const) {
    const entry = entryFor(store, level, keys[level].id);
    if (!entry) continue;
    const active = [entry.cooldownUntil, entry.lockoutUntil].filter((t): t is number => t !== undefined && t > now);
    if (active.length === 0) continue;
    const inCooldown = (entry.cooldownUntil ?? 0) > now;
    const reason = inCooldown ? 'cooldown' : 'lockout';
    // The limit describes the cooldown the deciding entry names, never the lockout and never an
    // entry from before ROUT-1199 (no reason): absent stays absent (L12).
    const limit: ResilienceLimitInfo | undefined =
      inCooldown && entry.reason
        ? {
            reason: entry.reason,
            ...(entry.window !== undefined ? { window: entry.window } : {}),
            ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
          }
        : undefined;
    return { level, reason, until: Math.max(...active), ...(limit ? { limit } : {}) };
  }
  return undefined;
}

/** What one routing chain yields: the models to call, in order, and the ones a cooldown or lockout keeps out. */
export interface RoutingChain<T> {
  callable: T[];
  blocked: { item: T; block: RoutingBlock }[];
}

/**
 * Orders a routing chain (the routing model, then its reserves) without calling anything.
 * - A model blocked by a cooldown or lockout is left out (`blocked`); the caller traces it.
 * - A model whose connection breaker is open is kept, last: it is called only when the models before it fail.
 * - One half-open probe is granted, to the first model that is not blocked by time (`tryProbe` is spent there only).
 * An item without a known model (`modelOf` undefined) is kept in place: it fails on its own, without a call.
 * Without a store nothing is blocked and the order is the input order.
 */
export function routingChain<T>(
  store: ResilienceStore | undefined,
  items: T[],
  modelOf: (item: T) => ModelConfig | undefined,
  now = Date.now(),
): RoutingChain<T> {
  if (!store) return { callable: [...items], blocked: [] };
  const callable: T[] = [];
  const demoted: T[] = [];
  const blocked: RoutingChain<T>['blocked'] = [];
  let probeSpent = false;
  for (const item of items) {
    const model = modelOf(item);
    if (!model) {
      callable.push(item);
      continue;
    }
    const block = timedBlock(store, model, now);
    if (block) {
      blocked.push({ item, block });
      continue;
    }
    const connection = resilienceKeys(model).connection;
    if (store.isAvailable(connection)) {
      callable.push(item);
      probeSpent = true;
      continue;
    }
    // Breaker open or half-open: the first model that reaches this point may take the probe.
    if (!probeSpent) {
      probeSpent = true;
      if (store.tryProbe(connection)) {
        callable.push(item);
        continue;
      }
    }
    demoted.push(item);
  }
  return { callable: [...callable, ...demoted], blocked };
}
