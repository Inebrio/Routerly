/**
 * Trace module.
 *
 * Owns the whole trace path: it opens a buffer per request, hands the phases an
 * `emit` that publishes on the kernel event bus, and is the bus subscriber that
 * records what they publish. Producers (routing, guardrails, pii, optimizers, the
 * transport lanes) know nothing but `ctx.emit` — no store, no transport, no
 * knowledge of who is listening. Disabling this module turns tracing off; nothing
 * else changes.
 */
import { defineModule, type EventBus, type Processor, type RouterlyModule } from '../../core/index.js'
import { PROXY_PIPELINE, API_ROUTES } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { randomUUID } from 'node:crypto'
import type { RouterConfig, TraceEntry } from '@routerly/shared'
import { publishTrace, TRACE_COMPLETED_TOPIC, type TraceCompletedEvent, type TraceOrigin } from './publish.js'
import { makeTraceStreamHandler } from './routes.js'
import { readConfig } from '../config/loader.js'
import { printTrace, setTraceLogLevel } from './console.js'
import { contentSnapshots } from './snapshots.js'
import { applyProfiles } from '../routing/profiles/store.js'
import { requestReceivedDetails, type CallShape } from '../routing/call-config.js'
import { estimateInputTokens, estimateIsPartial } from '../routing/request-content.js'
import { reversiblePiiActive } from '../pii/reversible.js'
import { buildRecap } from './recap.js'
import { closeTrace, getPersistableTrace, getTrace, getTraceStartedAt, openTrace, recordTrace, type TraceCaller, type TraceEvent } from './store.js'

/**
 * The id a caller may put on the request to follow its own trace on the side
 * channel. `x-routerly-trace: 1` is the legacy opt-in to the (now removed)
 * response header and carries no id, so it reads as "no correlation".
 */
function headerValue(headers: Record<string, unknown>, name: string): string {
  const raw = headers[name]
  return typeof raw === 'string' ? raw.trim() : ''
}

export function correlationIdFrom(headers: Record<string, unknown>): string | undefined {
  const raw = headers['x-routerly-trace']
  const value = typeof raw === 'string' ? raw.trim() : ''
  return value && value !== '1' ? value.slice(0, 128) : undefined
}

/**
 * Who sent the request, read the way the lanes read it for the usage record
 * (bearer token, OpenAI `user` field, conversation header), so the pending row
 * and the finished one name the same caller.
 */
function callerOf(ctx: ProxyContext): TraceCaller {
  const user = (ctx.request as { user?: unknown } | undefined)?.user
  return {
    ...(ctx.token?.id ? { tokenId: ctx.token.id } : {}),
    ...(typeof user === 'string' && user ? { endUserId: user } : {}),
    ...(ctx.conversationId ? { sessionId: ctx.conversationId } : {}),
  }
}

/** Whether a candidate of this orchestrator masks reversibly, read the way the candidates are processed (applyProfiles). */
async function candidateWithholdsOriginals(orchestrator: RouterConfig): Promise<boolean> {
  const routers = await readConfig('routers')
  const byId = new Map(routers.map((r) => [r.id, r]))
  for (const c of orchestrator.candidates ?? []) {
    const target = byId.get(c.routerId)
    if (!target || (target.kind ?? 'router') !== 'router') continue
    if (reversiblePiiActive(await applyProfiles(target))) return true
  }
  return false
}

function makeIngress(events: EventBus): Processor<ProxyContext> {
  return {
    id: 'trace.ingress',
    phase: 'ingress',
    weight: -100, // the buffer must exist before any other processor emits into it.
    async run(ctx) {
      // The request header is this module's business, so the transport lanes stay
      // free of trace concerns: they only build the context.
      const correlationId = correlationIdFrom(ctx.req?.headers ?? {})
      if (correlationId) ctx.correlationId = correlationId
      // Prompts and answers are captured only where the router asked for it.
      // The Playground asks for a live-only capture: the text reaches the viewer's
      // side channel but is never stored (AC7).
      ctx.captureLive = headerValue(ctx.req?.headers ?? {}, 'x-routerly-capture') === 'live'
      const routerCapture = ctx.router?.traceContent === true
      ctx.captureContent = routerCapture || ctx.captureLive
      const profileId = ctx.router?.routingProfileId
      if (profileId && !routerCapture) {
        const profile = (await readConfig('profiles')).find((p) => p.id === profileId)
        ctx.captureRoutingContent = profile?.kind === 'routing' && profile.traceContent === true
      }
      // Retention 0 means the text is never stored: the capture still feeds the live
      // side channel, but the usage record gets the trace without it. Settings are
      // read only when something would be stored.
      const storedCapture = routerCapture || ctx.captureRoutingContent === true
      const neverStored = storedCapture && (await readConfig('settings'))?.traceContentRetentionHours === 0
      // ROUT-943: an orchestrator's own entries must not carry the original text of a reversible candidate.
      if (ctx.router?.kind === 'orchestrator' && (ctx.captureContent || ctx.captureRoutingContent)) {
        ctx.withholdOriginals = await candidateWithholdsOriginals(ctx.router)
      }
      openTrace(ctx.traceId, {
        routerId: ctx.routerId,
        ...(correlationId ? { correlationId } : {}),
        ...((ctx.captureLive && !routerCapture) || neverStored ? { liveOnly: true } : {}),
        caller: callerOf(ctx),
      })
      ctx.emit = (entry) => publishTrace(events, ctx, entry)
    },
  }
}

/**
 * Closes a trace: emits the recap, announces the finished trace once and closes the
 * buffer. Shared by the pipeline's finalize phase and by lanes that run outside it
 * (`startTrace`), so both end a trace the same way.
 */
function finishTrace(events: EventBus, origin: TraceOrigin, emit: (entry: TraceEntry) => void): void {
  // The buffer is the only source: it holds the entries as published — stamped
  // with phase, module and timestamp — which is what exporters need to rebuild
  // the shape of the request.
  const buffered = getTrace(origin.traceId) ?? []
  if (buffered.length === 0) {
    closeTrace(origin.traceId)
    return
  }
  // The recap is emitted, not appended: publishing it puts it through the same
  // stamping and the same bus as everything else, and the buffer is live, so it
  // is part of the snapshot read on the next line.
  emit(buildRecap(buffered, Date.now() - (getTraceStartedAt(origin.traceId) ?? Date.now())))
  const entries = getPersistableTrace(origin.traceId) ?? []
  // The finished trace, announced once. Exporters (integrations) subscribe here
  // instead of following every single entry.
  const completed: TraceCompletedEvent = {
    traceId: origin.traceId,
    entries,
    ...(origin.routerId ? { routerId: origin.routerId } : {}),
    ...(origin.correlationId ? { correlationId: origin.correlationId } : {}),
  }
  // Closed only after the announcement: subscribers read the buffer, and
  // whoever stores it must see the recap that was just emitted into it.
  closeTrace(origin.traceId)
  events.publish(TRACE_COMPLETED_TOPIC, completed)
}

/**
 * `request:received` (ROUT-1102): the client's request as it arrived, before any optimizer, compactor or
 * routing step rewrites it. Only counts and the settings the client sent; the message text is not in it.
 */
function makeRequestReceived(): Processor<ProxyContext> {
  return {
    id: 'trace.request-received',
    phase: 'ingress',
    after: ['trace.ingress'],
    run(ctx) {
      if (!ctx.emit) return
      const shape: CallShape = ctx.protocol === 'anthropic' ? 'anthropic' : ctx.responsesApi ? 'responses' : 'chat'
      ctx.emit({
        panel: 'request',
        message: 'request:received',
        details: requestReceivedDetails(ctx.original, shape, {
          messageCount: ctx.request?.messages?.length ?? 0,
          stream: ctx.stream === true,
          estimatedInputTokens: estimateInputTokens(ctx.request ?? {}),
          estimatePartial: estimateIsPartial(ctx.request ?? {}),
        }),
      })
    },
  }
}

function makeFinalize(events: EventBus): Processor<ProxyContext> {
  return {
    id: 'trace.finalize',
    phase: 'finalize',
    after: ['usage.finalize'],
    run(ctx) {
      finishTrace(events, ctx, (entry) => ctx.emit?.(entry))
    },
  }
}

/**
 * A trace for a lane that does not run the proxy pipeline (the slug passthrough):
 * same buffer, same bus, same recap. Prompt text is never captured here
 * (`captureContent` stays unset), the lane only reports what it did.
 */
export function startTrace(events: EventBus, init: { routerId: string; correlationId?: string; phase: string }): { traceId: string; emit: (entry: TraceEntry) => void; finish: () => void } {
  const origin: TraceOrigin = { traceId: randomUUID(), routerId: init.routerId, phase: init.phase, ...(init.correlationId ? { correlationId: init.correlationId } : {}) }
  openTrace(origin.traceId, { routerId: init.routerId, ...(init.correlationId ? { correlationId: init.correlationId } : {}) })
  const emit = (entry: TraceEntry): void => publishTrace(events, origin, entry)
  return { traceId: origin.traceId, emit, finish: () => finishTrace(events, origin, emit) }
}

export const traceModule: RouterlyModule = defineModule({
  manifest: { id: 'trace', version: '0.6.1', dependsOn: { 'reverse-proxy': '^0.6.1', api: '^0.6.1' } },
  async register({ container, events }) {
    // The console gets the whole trace, live. The level is read once at boot and
    // kept in console.ts; PUT /api/settings updates it, so there is no config
    // read on the hot path of every emit.
    setTraceLogLevel(await readConfig('settings').then((s) => s.logLevel).catch(() => 'info'))
    events.subscribe('trace/**', (_topic, payload) => {
      const event = payload as TraceEvent
      recordTrace(event)
      printTrace(event)
    })
    const pipeline = container.resolve(PROXY_PIPELINE)
    pipeline.contribute(makeIngress(events))
    pipeline.contribute(makeRequestReceived())
    pipeline.contribute(makeFinalize(events))
    for (const p of contentSnapshots) pipeline.contribute(p)

    // tryResolve, not resolve: the pipeline-only compositions used by the reverse-proxy
    // tests register no API registry, and tracing must work there too.
    const routes = container.tryResolve(API_ROUTES)
    routes?.contribute({
      id: 'trace.stream',
      value: { method: 'GET', url: '/api/traces/stream', handler: makeTraceStreamHandler(events) },
    })
  },
})
