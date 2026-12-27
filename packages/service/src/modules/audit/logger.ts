import { randomUUID } from 'node:crypto';
import { updateConfig } from '../config/loader.js';
import type { AuditEntry } from '../config/loader.js';

export type { AuditEntry };

const MAX_ENTRIES = 10000;
const RETENTION_DAYS = 90;

/**
 * Appends an entry and resolves to its id once it is written (also when the write failed: callers must not
 * depend on it). Never throws: audit must not block the request path. `updateConfig` is called before the
 * first await, so entries of one process are written in the order they were logged.
 */
export async function logAudit(entry: Omit<AuditEntry, 'id' | 'timestamp'>): Promise<string> {
  const id = randomUUID();
  try {
    await updateConfig('audit', (existing) => {
      const now = new Date().toISOString();
      const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400_000).toISOString();
      return [...prune(existing.filter(e => e.timestamp > cutoff), MAX_ENTRIES - 1), { id, timestamp: now, ...entry }];
    });
  } catch { /* never throw from audit */ }
  return id;
}

/** Over the cap, the oldest access_token:use entries go first: they are the noisiest and the least worth keeping. */
function prune(entries: AuditEntry[], room: number): AuditEntry[] {
  let excess = entries.length - room;
  if (excess <= 0) return entries;
  const kept = entries.filter(e => !(excess > 0 && e.action === 'access_token:use' && excess--));
  return kept.length > room ? kept.slice(kept.length - room) : kept;
}
