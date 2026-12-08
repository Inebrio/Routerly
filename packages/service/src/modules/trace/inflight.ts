/**
 * The requests being served right now, for the usage log.
 *
 * Derived from the open traces (no second record, nothing on disk): a request is
 * pending from ingress until its trace closes, and what the log shows is only what
 * the trace already knows. Cost and tokens are unknown until the call ends, so they
 * are left out rather than reported as 0. Prompt text never leaves the buffer: the
 * routing decision is reported as model ids only (a candidate's routing prompt is dropped).
 */
import type { InFlightRequest, TraceEntry } from '@routerly/shared'
import { listOpenTraces } from './store.js'

const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

/** Models in try order from the last `router:result` (first = chosen), plus the bypass note. */
function routingOf(entries: TraceEntry[]): InFlightRequest['routing'] {
  const result = entries.filter((e) => e.message === 'router:result').at(-1)
  if (!result) return undefined
  const final = Array.isArray(result.details.final) ? result.details.final : []
  const models = final.map((c) => text((c as { model?: unknown } | null)?.model)).filter((m): m is string => !!m)
  const note = text(result.details.note)
  return { models, ...(note ? { note } : {}) }
}

/** Compactor summary cache: true if any step reused a summary, false if one was computed, undefined otherwise. */
function summaryCachedOf(entries: TraceEntry[]): boolean | undefined {
  const flags = entries
    .filter((e) => e.message === 'compactor:step' && typeof e.details.cached === 'boolean')
    .map((e) => e.details.cached as boolean)
  return flags.length === 0 ? undefined : flags.some(Boolean)
}

export function listInFlight(now = Date.now()): InFlightRequest[] {
  return listOpenTraces()
    .map(({ traceId, routerId, startedAt, entries, caller, auxiliary }) => {
      const attempts = entries.filter((e) => e.message === 'model:request' && e.panel === 'request')
      const routing = routingOf(entries)
      const exception = entries.find((e) => e.message === 'router:exception')
      const modelId = text(attempts.at(-1)?.details.modelId) ?? routing?.models[0] ?? text(exception?.details.targetModelId)
      const provider = text(attempts.at(-1)?.details.provider)
      const summaryCached = summaryCachedOf(entries)
      return {
        traceId,
        ...(routerId ? { routerId } : {}),
        ...(auxiliary ? { auxiliary } : {}),
        timestamp: new Date(startedAt).toISOString(),
        elapsedMs: Math.max(0, now - startedAt),
        ...(modelId ? { modelId } : {}),
        ...(provider ? { provider } : {}),
        attempts: attempts.length,
        stage: entries.at(-1)?.message ?? 'router:intake',
        ...(caller?.tokenId ? { tokenId: caller.tokenId } : {}),
        ...(caller?.endUserId ? { endUserId: caller.endUserId } : {}),
        ...(caller?.sessionId ? { sessionId: caller.sessionId } : {}),
        ...(routing ? { routing } : {}),
        ...(exception ? { routedBy: 'exception' as const } : {}),
        ...(summaryCached !== undefined ? { summaryCached } : {}),
      }
    })
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
}
