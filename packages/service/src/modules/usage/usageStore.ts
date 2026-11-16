import type { UsageRecord } from '@routerly/shared'
import { readConfig } from '../config/loader.js'
import { usageSince } from '../config/usageNdjson.js'

// Single canonical usage read. All budget checks and usage-scanning routing policies
// go through here instead of each calling readConfig('usage') with its own cast.
// The read itself is served from an incrementally refreshed in-memory mirror
// (config/usageNdjson.ts), so its cost does not grow with the history. Pass
// `sinceMs` to get only the records at or after that epoch-ms instant: policies
// scoring a short window should do so, so the per-request work depends on the
// window and not on the whole history (ROUT-740).
export async function readUsageRecords(opts?: { sinceMs?: number }): Promise<UsageRecord[]> {
  const all = (await readConfig('usage')) as UsageRecord[]
  return opts?.sinceMs === undefined ? all : usageSince(all, opts.sinceMs)
}
