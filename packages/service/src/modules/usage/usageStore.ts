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
  const all = (await readConfig('usage')) as UsageRecord[]
  const stored = opts?.sinceMs === undefined ? all : usageSince(all, opts.sinceMs)
  const held = pendingRecords()
  if (held.length === 0) return stored
  return stored.concat(opts?.sinceMs === undefined ? held : usageSince(held, opts.sinceMs))
}
