import type { Settings } from '@routerly/shared'
import { DEFAULT_TRACE_CONTENT_RETENTION_HOURS } from './sweep-status.js'

type Retention = Pick<Settings, 'usageRetention' | 'traceContentRetentionHours'>

/**
 * The retention fields a change makes stricter, as API paths (ROUT-1243). The one place of the
 * rule: a stricter retention deletes records within a minute, and undoing the setting does not
 * bring them back, so a write that narrows it needs `confirmDataLoss`.
 *
 * It compares EFFECTIVE values: an absent limit of `usageRetention` is no limit (infinite), an
 * absent `traceContentRetentionHours` is 24. Stricter = the new effective value is smaller. Removing
 * or widening a limit, and sending the same value again, is never stricter.
 */
export function narrowedRetentionFields(before: Retention, after: Retention): string[] {
  const out: string[] = []
  const axes = ['maxAgeDays', 'maxSizeMb'] as const
  for (const axis of axes) {
    const was = before.usageRetention?.[axis] ?? Number.POSITIVE_INFINITY
    const now = after.usageRetention?.[axis] ?? Number.POSITIVE_INFINITY
    if (now < was) out.push(`usageRetention.${axis}`)
  }
  const hoursBefore = before.traceContentRetentionHours ?? DEFAULT_TRACE_CONTENT_RETENTION_HOURS
  const hoursAfter = after.traceContentRetentionHours ?? DEFAULT_TRACE_CONTENT_RETENTION_HOURS
  if (hoursAfter < hoursBefore) out.push('traceContentRetentionHours')
  return out
}
