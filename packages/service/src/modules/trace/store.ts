/**
 * In-memory buffer of the traces still in flight, one per request id.
 *
 * The durable copy of a trace is the one the usage record carries; this buffer
 * only has to survive long enough for the finalize phase to snapshot it and for
 * the playground to read it back, so entries are dropped after MAX_AGE_MS.
 *
 * Nothing writes here directly: the trace module subscribes the kernel event bus
 * and records what the phases publish.
 */
import type { AuxiliaryKind, TraceEntry } from '@routerly/shared'

/**
 * Which panel of the playground an entry belongs to:
 *   'router-request'  → Router Request  (intake + policy configs)
 *   'router-response' → Router Response (policy results + final score)
 *   'request'         → Request         (payload adapted for each model)
 *   'response'        → Response        (each model's answer or error)
 */
export type TracePanel = 'router-request' | 'router-response' | 'request' | 'response'

/** What a module publishes on the bus. The topic carries phase/module/event; this is the body. */
export interface TraceEvent {
  traceId: string
  entry: TraceEntry
  routerId?: string
  /**
   * Id the caller put on the request so it can follow its own trace live. It never
   * reaches the upstream request or the response: it only keys the side channel.
   */
  correlationId?: string
}

/** Who sent the request: the fields the usage log shows for a call, known at ingress. */
export interface TraceCaller {
  tokenId?: string
  endUserId?: string
  sessionId?: string
}

const MAX_AGE_MS = 5 * 60 * 1_000

interface TraceRecord {
  entries: TraceEntry[]
  ts: number
  correlationId?: string
  routerId?: string
  /** Caller of the request, for the in-flight view only (the finished record has its own copy). */
  caller?: TraceCaller
  /** Set on an accessory request (ROUT-1110): every usage record of this trace carries it. */
  auxiliary?: AuxiliaryKind
  /** Content captured only for a live viewer (Playground): never written to the durable copy. */
  liveOnly?: boolean
  /** Set at finalize: nothing more will be appended, so readers can snapshot. */
  closed?: boolean
}

const store = new Map<string, TraceRecord>()

function cleanup(): void {
  const cutoff = Date.now() - MAX_AGE_MS
  for (const [id, rec] of store) {
    if (rec.ts < cutoff) store.delete(id)
  }
}

/** Start a trace. Nothing is recorded for an id that was never opened. */
export function openTrace(traceId: string, meta?: { correlationId?: string; routerId?: string; liveOnly?: boolean; caller?: TraceCaller }): void {
  cleanup()
  store.set(traceId, {
    entries: [],
    ts: Date.now(),
    ...(meta?.correlationId ? { correlationId: meta.correlationId } : {}),
    ...(meta?.routerId ? { routerId: meta.routerId } : {}),
    ...(meta?.liveOnly ? { liveOnly: true } : {}),
    ...(meta?.caller && Object.keys(meta.caller).length > 0 ? { caller: meta.caller } : {}),
  })
}

export function setTraceAuxiliary(traceId: string, kind: AuxiliaryKind): void {
  const rec = store.get(traceId)
  if (rec) rec.auxiliary = kind
}

export function getTraceAuxiliary(traceId: string): AuxiliaryKind | undefined {
  return store.get(traceId)?.auxiliary
}

export function recordTrace(event: TraceEvent): void {
  const rec = store.get(event.traceId)
  if (!rec) return
  rec.entries.push(event.entry)
}

export function getTrace(traceId: string): TraceEntry[] | null {
  return store.get(traceId)?.entries ?? null
}

/** The trace as it goes into the usage record: live-only content (Playground) is left out. */
export function getPersistableTrace(traceId: string): TraceEntry[] | null {
  const rec = store.get(traceId)
  if (!rec) return null
  return rec.liveOnly ? rec.entries.map(({ content: _content, ...e }) => e) : rec.entries
}

/** Marks a trace finished. Buffered entries stay readable until they age out. */
export function closeTrace(traceId: string): void {
  const rec = store.get(traceId)
  if (rec) rec.closed = true
}

/**
 * True while entries can still arrive. Usage waits for this to go false before
 * storing its copy: a trace snapshotted mid-request would stop at the upstream
 * call and lose the response, egress and recap entries.
 */
export function isTraceOpen(traceId: string): boolean {
  const rec = store.get(traceId)
  return rec != null && rec.closed !== true
}

/** When the trace was opened (ingress). The only wall-clock the recap can trust. */
export function getTraceStartedAt(traceId: string): number | undefined {
  return store.get(traceId)?.ts
}

/** The correlation id a caller sent for this trace, if any. */
export function getTraceCorrelationId(traceId: string): string | undefined {
  return store.get(traceId)?.correlationId
}

/** Test seam: drops every buffered trace. */
export function resetTraceStore(): void {
  store.clear()
}

/** The router a trace belongs to, if known (used to scope trace reads to the caller's routers). */
export function getTraceRouterId(traceId: string): string | undefined {
  return store.get(traceId)?.routerId
}

/**
 * Traces still running (request taken in, finalize not reached yet). Backs the
 * "pending" rows of the log: the buffer is the one place that knows a request is in
 * flight, and MAX_AGE_MS (cleanup) is the backstop that keeps a lost trace from
 * showing as pending for ever.
 */
export interface OpenTrace { traceId: string; routerId?: string; startedAt: number; entries: TraceEntry[]; caller?: TraceCaller; auxiliary?: AuxiliaryKind }

export function listOpenTraces(): OpenTrace[] {
  cleanup()
  const out: OpenTrace[] = []
  for (const [traceId, rec] of store) {
    if (rec.closed) continue
    out.push({ traceId, ...(rec.routerId ? { routerId: rec.routerId } : {}), ...(rec.caller ? { caller: rec.caller } : {}), ...(rec.auxiliary ? { auxiliary: rec.auxiliary } : {}), startedAt: rec.ts, entries: rec.entries })
  }
  return out
}
