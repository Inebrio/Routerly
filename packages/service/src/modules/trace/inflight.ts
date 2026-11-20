/**
 * The requests being served right now, for the usage log.
 *
 * Derived from the open traces (no second record, nothing on disk): a request is
 * pending from ingress until its trace closes, and what the log shows is only what
 * the trace already knows. Cost and tokens are unknown until the call ends, so they
 * are left out rather than reported as 0. Prompt text never leaves the buffer.
 */
import type { InFlightRequest } from '@routerly/shared'
import { listOpenTraces } from './store.js'

const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

export function listInFlight(now = Date.now()): InFlightRequest[] {
  return listOpenTraces()
    .map(({ traceId, routerId, startedAt, entries }) => {
      const attempt = entries.filter((e) => e.message === 'model:request' && e.panel === 'request').at(-1)
      const chosen = entries.filter((e) => e.message === 'router:result').at(-1)?.details.final
      const routed = Array.isArray(chosen) ? text((chosen[0] as { model?: unknown } | undefined)?.model) : undefined
      const modelId = text(attempt?.details.modelId) ?? routed
      const provider = text(attempt?.details.provider)
      return {
        traceId,
        ...(routerId ? { routerId } : {}),
        timestamp: new Date(startedAt).toISOString(),
        elapsedMs: Math.max(0, now - startedAt),
        ...(modelId ? { modelId } : {}),
        ...(provider ? { provider } : {}),
        attempts: entries.filter((e) => e.message === 'model:request' && e.panel === 'request').length,
        stage: entries.at(-1)?.message ?? 'router:intake',
      }
    })
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
}
