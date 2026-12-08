import { updateConfig, type StoredValue } from './loader.js';

/**
 * The one writer of `lastUsedAt`. Every credential that records its use lives in
 * one of these files: router tokens (routers), experiment tokens (experiments),
 * access tokens (users) and MCP gateway secrets (mcpGateways).
 */
export type LastUsedKey = 'routers' | 'experiments' | 'users' | 'mcpGateways';

const TOUCH_INTERVAL_MS = 60_000;

/** Last successful or attempted touch per credential, in this process. */
const lastTouch = new Map<string, number>();

/** Forgets the throttle state. Tests only: each test starts with every credential due for a touch. */
export function resetLastTouch(): void {
  lastTouch.clear();
}

/**
 * Sets `lastUsedAt` on one credential, at most once a minute per credential.
 *
 * `apply` receives the freshest copy of the file (read under the file lock, inside
 * `updateConfig`) and sets `lastUsedAt` on the credential it finds there. It returns
 * `false` when the credential or its parent is no longer present: then nothing is
 * written, so a revoked token or a deleted router never comes back.
 *
 * Never blocks and never throws: the caller is a request, which must not fail for a
 * timestamp. A failed write frees the slot, so the next use retries.
 */
export function touchLastUsed<K extends LastUsedKey>(
  key: K,
  credentialId: string,
  apply: (current: StoredValue<K>, at: string) => boolean,
): void {
  const slot = `${key}:${credentialId}`;
  const now = Date.now();
  if (now - (lastTouch.get(slot) ?? 0) < TOUCH_INTERVAL_MS) return;
  lastTouch.set(slot, now);
  const at = new Date(now).toISOString();
  // Async from the first line on: even a synchronous failure (a missing store) becomes a caught rejection.
  void (async () => {
    try {
      await updateConfig(key, (current) => {
        if (!apply(current, at)) return current;
        // A new array reference is what makes updateConfig publish the change.
        return (Array.isArray(current) ? [...current] : current) as StoredValue<K>;
      });
    } catch {
      lastTouch.delete(slot);
    }
  })();
}
