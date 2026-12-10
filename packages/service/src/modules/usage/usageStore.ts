import type { UsageRecord } from '@routerly/shared'
import { readConfig } from '../config/loader.js'
import { usageSince } from '../config/usageNdjson.js'
import { pendingRecords } from './pending.js'

// Single canonical usage read. All budget checks and usage-scanning routing policies
// go through here instead of each calling readConfig('usage') with its own cast.
// The read itself is served from an incrementally refreshed in-memory mirror
// (config/usageNdjson.ts), so its cost does not grow with the history. Pass
// `sinceMs` to get only the records at or after that epoch-ms instant: policies
// scoring a short window should do so, so the per-request work depends on the
// window and not on the whole history (ROUT-740).
// Records still held for an open trace (usage/pending.ts) are included: they are
// already accounted, so a limit or alert checked right after the call sees it (ROUT-683).
export async function readUsageRecords(opts?: { sinceMs?: number }): Promise<UsageRecord[]> {
  // Snapshot the held records BEFORE the file read: a record is always either in
  // the snapshot or already written when the read starts. One written during the
  // read can be in both, so it is dropped from the snapshot by id (ROUT-683).
  const held = pendingRecords()
  const all = (await readConfig('usage')) as UsageRecord[]
  const stored = opts?.sinceMs === undefined ? all : usageSince(all, opts.sinceMs)
  if (held.length === 0) return stored
  const missing = new Set(held.map(r => r.id))
  const oldest = Math.min(...held.map(r => Date.parse(r.timestamp)))
  for (let i = stored.length - 1; i >= 0 && missing.size > 0; i--) {
    const r = stored[i]!
    if (Date.parse(r.timestamp) < oldest) break
    missing.delete(r.id)
  }
  // Oldest first, like the file: the held list is not in call order while an
  // earlier record is being written and a later one still waits (ROUT-1069).
  const extra = held.filter(r => missing.has(r.id)).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
  if (extra.length === 0) return stored
  return stored.concat(opts?.sinceMs === undefined ? extra : usageSince(extra, opts.sinceMs))
}
