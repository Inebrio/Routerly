import { randomUUID } from 'node:crypto';
import { readConfig, writeConfig } from '../config/loader.js';
import type { AuditEntry } from '../config/loader.js';

export type { AuditEntry };

const MAX_ENTRIES = 10000;
const RETENTION_DAYS = 90;

// Writes are read-modify-write on one file: chain them so two audits fired
// back to back (e.g. router:update + trace:capture-enable) never lose one.
// ponytail: in-process queue, a cross-process lock if the service ever runs clustered
let queue: Promise<void> = Promise.resolve();

/** Resolves to the id of the entry once it is written (also when the write failed: callers must not depend on it). */
export function logAudit(entry: Omit<AuditEntry, 'id' | 'timestamp'>): Promise<string> {
  // fire-and-forget, never throws — audit must not block the request path
  const id = randomUUID();
  queue = queue.then(() => append(entry, id));
  return queue.then(() => id);
}

/** Over the cap, the oldest access_token:use entries go first: they are the noisiest and the least worth keeping. */
function prune(entries: AuditEntry[], room: number): AuditEntry[] {
  let excess = entries.length - room;
  if (excess <= 0) return entries;
  const kept = entries.filter(e => !(excess > 0 && e.action === 'access_token:use' && excess--));
  return kept.length > room ? kept.slice(kept.length - room) : kept;
}

async function append(entry: Omit<AuditEntry, 'id' | 'timestamp'>, id: string): Promise<void> {
  try {
    const existing = await readConfig('audit');
    const now = new Date().toISOString();
    const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400_000).toISOString();
    const pruned = prune(existing.filter(e => e.timestamp > cutoff), MAX_ENTRIES - 1);
    pruned.push({ id, timestamp: now, ...entry });
    await writeConfig('audit', pruned);
  } catch { /* never throw from audit */ }
}
