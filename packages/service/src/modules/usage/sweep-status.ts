import type { SweepStatus } from '@routerly/shared'
import { readConfig } from '../config/loader.js'
import { applyUsageRetention, stripStoredTraceContent } from '../config/usageNdjson.js'
import { applyActivityRetention } from './activity.js'

/** Hours captured prompt/response text lives in a stored trace when settings say nothing. */
export const DEFAULT_TRACE_CONTENT_RETENTION_HOURS = 24

// The sweep state lives in memory (ROUT-1243): after a restart it is null, "no round since boot".
let status: SweepStatus | null = null
let running = false
let warnedUnbounded = false

/** State of the retention sweep, or null before the first round of this process. */
export function getSweepStatus(): SweepStatus | null {
  return status ? { ...status, lastError: status.lastError ? { ...status.lastError } : null, removed: { ...status.removed } } : null
}

export function resetSweepStatusForTests(): void {
  status = null
  running = false
  warnedUnbounded = false
}

// An absolute path (POSIX or Windows) that is not part of a word: kept as its last segment only.
const ABSOLUTE_PATH = /(?<![\w.\-/\\])(?:[A-Za-z]:[\\/]|\/)(?:[^\s'"`<>|\\/]+[\\/])*([^\s'"`<>|\\/]*)/g

/**
 * The text an error shows to API clients: `<file>: <message>` with absolute paths cut to
 * their file name (the layout of the data folder is not for clients). The error code stays.
 */
export function sanitizeSweepError(err: unknown, file: string): string {
  let text = err instanceof Error ? err.message : String(err)
  const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined
  if (code && !text.includes(code)) text = `${code}: ${text}`
  text = text.replace(ABSOLUTE_PATH, (_m, last: string) => last)
  return `${file}: ${text.slice(0, 300)}`
}

/**
 * One round: remove old captured text, then apply the retention to both history files.
 * A round never overlaps the previous one (a big file can take minutes), never throws and
 * leaves its outcome in `getSweepStatus()`.
 */
export async function runRetentionSweep(): Promise<void> {
  if (running) return
  running = true
  const startedAt = new Date().toISOString()
  status = {
    running: true,
    lastStartedAt: startedAt,
    lastFinishedAt: status?.lastFinishedAt ?? null,
    lastSuccessAt: status?.lastSuccessAt ?? null,
    lastError: status?.lastError ?? null,
    removed: status?.removed ?? { usage: 0, activity: 0, traceContent: 0 },
  }
  const errors: string[] = []
  const removed = { usage: 0, activity: 0, traceContent: 0 }
  try {
    const { usageRetention, traceContentRetentionHours } = await readConfig('settings')
    // Captured text has its own, shorter life than the usage history (default 24h).
    const keepMs = (traceContentRetentionHours ?? DEFAULT_TRACE_CONTENT_RETENTION_HOURS) * 3_600_000
    try {
      removed.traceContent = await stripStoredTraceContent((r) => Date.now() - new Date(r.timestamp).getTime() >= keepMs)
    } catch (err) {
      console.error('[usage] removing old captured text from usage.ndjson failed:', err)
      errors.push(sanitizeSweepError(err, 'usage.ndjson'))
    }
    if (!usageRetention) {
      if (!warnedUnbounded) {
        warnedUnbounded = true
        console.warn('[usage] usageRetention is not set: usage.ndjson has no size or age limit and grows without bound. Set usageRetention in settings.json (a fresh install writes a default).')
      }
    } else {
      // Independent files: one failing sweep must not skip the other, and neither fails silently.
      const [usage, activity] = await Promise.allSettled([applyUsageRetention(usageRetention), applyActivityRetention(usageRetention)])
      if (usage.status === 'fulfilled') removed.usage = usage.value
      else { console.error('[usage] usage.ndjson retention sweep failed:', usage.reason); errors.push(sanitizeSweepError(usage.reason, 'usage.ndjson')) }
      if (activity.status === 'fulfilled') removed.activity = activity.value
      else { console.error('[usage] activity.ndjson retention sweep failed:', activity.reason); errors.push(sanitizeSweepError(activity.reason, 'activity.ndjson')) }
    }
  } catch (err) {
    // A sweep failure must never crash the server, but it is always logged.
    console.error('[usage] retention sweep failed:', err)
    errors.push(sanitizeSweepError(err, 'settings.json'))
  } finally {
    const finishedAt = new Date().toISOString()
    status = {
      running: false,
      lastStartedAt: startedAt,
      lastFinishedAt: finishedAt,
      lastSuccessAt: errors.length === 0 ? finishedAt : status?.lastSuccessAt ?? null,
      lastError: errors.length === 0 ? null : { at: finishedAt, message: [...new Set(errors)].join('; ') },
      removed,
    }
    running = false
  }
}
