import type { ModelConfig, ResilienceFault, ResilienceStore } from '@routerly/shared';
import { resilienceKeys } from './keys.js';
import { onProviderLimitPause } from '../budget/connection-quota-alerts.js';

/**
 * Maps a classified fault to the resilience level it belongs to. This table is the SINGLE
 * authority for category→level; every fault-record call site routes through recordFault so the
 * mapping lives in exactly one place.
 *
 *   auth | server | timeout                 → connection (hard fault: trip this connection's breaker)
 *   rate-limit | quota                       → connection (cooldown: one connection is throttled)
 *   model-not-found                          → model      (lockout: a single model instance)
 *   invalid-request | content-safety         → model      (store no-ops it to lastFault only)
 */
const LEVEL: Record<ResilienceFault['category'], 'connection' | 'model'> = {
  auth: 'connection',
  server: 'connection',
  timeout: 'connection',
  'rate-limit': 'connection',
  quota: 'connection',
  'model-not-found': 'model',
  'content-safety': 'model',
  'invalid-request': 'model',
};

/**
 * Records a classified upstream fault at the correct resilience level. The ONE source of truth for
 * category→level: a per-model 404 locks out only that model instance, a rate-limit
 * cools down the connection, and a hard fault trips the connection breaker.
 *
 * // ponytail: LEVEL above is the single authority for category→level — change it there, nowhere else.
 */
export function recordFault(store: ResilienceStore | undefined, model: ModelConfig, fault: ResilienceFault): void {
  const keys = resilienceKeys(model);
  const { scope, modelPause, ...own } = fault;
  // A family-window pause (ROUT-1199) belongs to the called model; the level then comes from the provider's window name, not the category.
  store?.record(keys[scope === 'model' ? 'model' : LEVEL[fault.category]], own);
  if (modelPause) store?.record(keys.model, modelPause);
  // A pause the provider declared is an exhausted window for the connection's quota alerts (ROUT-1294), store or not.
  onProviderLimitPause(model, fault);
}
