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

export function logAudit(entry: Omit<AuditEntry, 'id' | 'timestamp'>): Promise<void> {
  // fire-and-forget, never throws — audit must not block the request path
  queue = queue.then(() => append(entry));
  return queue;
}

async function append(entry: Omit<AuditEntry, 'id' | 'timestamp'>): Promise<void> {
  try {
    const existing = await readConfig('audit');
    const now = new Date().toISOString();
    const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400_000).toISOString();
    const pruned = existing.filter(e => e.timestamp > cutoff).slice(-MAX_ENTRIES + 1);
    pruned.push({ id: randomUUID(), timestamp: now, ...entry });
    await writeConfig('audit', pruned);
  } catch { /* never throw from audit */ }
}
