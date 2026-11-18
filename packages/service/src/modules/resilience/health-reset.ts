import type { ModelConfig, ResilienceKey } from '@routerly/shared';
import { resilienceKeys } from './keys.js';

// ponytail: in memoria, un restart del servizio rilegge la finestra health (20 min);
// persistere il timestamp solo se serve sopravvivere al restart.
let globalResetAt = 0;
const resetAt = new Map<string, number>();

const k = (key: ResilienceKey): string => `${key.level}:${key.id}`;

/** Chiamata da `resilience reset`: i record usage precedenti non contano piu' per la policy health. */
export function markHealthReset(key?: ResilienceKey): void {
  if (key) resetAt.set(k(key), Date.now());
  else { globalResetAt = Date.now(); resetAt.clear(); }
}

/** Timestamp (ms) dell'ultimo reset che copre il modello (globale, provider, connection o model). */
export function healthResetAtFor(model: ModelConfig): number {
  const keys = resilienceKeys(model);
  return Math.max(globalResetAt, resetAt.get(k(keys.provider)) ?? 0, resetAt.get(k(keys.connection)) ?? 0, resetAt.get(k(keys.model)) ?? 0);
}

export function _clearHealthReset(): void { globalResetAt = 0; resetAt.clear(); }
