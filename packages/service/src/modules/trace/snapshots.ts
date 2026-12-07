/**
 * Phase snapshots of the prompt and the answer, for debugging (ROUT-439).
 *
 * Each processor only READS the context and emits a copy: it never changes what the
 * client or the provider receives. Nothing is emitted unless capture is on for the
 * request, so with the default (off) the cost is one boolean check. The step that
 * changed the text is found by comparing two consecutive snapshots.
 *
 * Streaming: a stream is never buffered (that would change its timing). Each response
 * snapshot wraps the iterator with a pass-through tap that recomposes the answer while
 * the chunks go by and emits `content: { body, chunks }` (body: the same shape as a
 * non-streaming answer; chunks: the events as they passed, capped) (ROUT-892), when the stream ends (or is cut, then `details.interrupted`):
 * from-provider is the innermost tap (raw provider answer), postprocessed the outermost
 * of response.postprocess, returned the last one before the lane writes.
 */
import { createChunkRecorder, createResponseAssembler } from '@routerly/shared'
import type { Processor } from '../../core/index.js'
import { getTraceStartedAt } from './store.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { reversiblePiiActive } from '../pii/reversible.js'

/** Snapshots that would carry the original values of a reversible PII policy (the client's own text). */
const CARRIES_ORIGINALS = new Set(['content:received', 'content:postprocessed', 'content:returned'])
/** Reversible on this router, a map of the request already exists, or an orchestrator's candidate masks reversibly (ROUT-943). */
const reversibleActive = (ctx: ProxyContext): boolean =>
  reversiblePiiActive(ctx.router) || ctx.piiMap !== undefined || ctx.withholdOriginals === true

const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v))

/** Pass-through: yields every chunk untouched, emits the recomposed answer at the end. */
async function* tap(iter: AsyncIterable<unknown>, ctx: ProxyContext, event: string): AsyncGenerator<unknown> {
  const assembly = createResponseAssembler()
  const received = createChunkRecorder(getTraceStartedAt(ctx.traceId) ?? Date.now())
  let finished = false
  try {
    for await (const chunk of iter) {
      assembly.push(chunk)
      received.push(JSON.stringify(chunk))
      yield chunk
    }
    finished = true
  } finally {
    const { response } = assembly.result()
    ctx.emit?.({
      panel: 'response',
      message: event,
      details: { streamed: true, ...(finished ? {} : { interrupted: true }) },
      // A stream cut before its first chunk has no answer: nothing is made up.
      ...(response ? { content: { body: response, ...received.content() } } : {}),
    })
  }
}

function snapshot(id: string, phase: string, weight: number, event: string, kind: 'request' | 'response'): Processor<ProxyContext> {
  return {
    id,
    phase,
    weight,
    run(ctx) {
      if (!ctx.captureContent || !ctx.emit) return
      // ROUT-944: the answer was already snapshotted by the candidate that gave it; the Orchestrator's pass would
      // label the same text as coming from the provider.
      if (event === 'content:from-provider' && ctx.router?.kind === 'orchestrator') return
      // Reversible PII: the original values must not reach the trace, so these snapshots say so instead of carrying text.
      if (CARRIES_ORIGINALS.has(event) && reversibleActive(ctx)) {
        ctx.emit({ panel: kind, message: event, details: { withheld: 'reversible-pii' } })
        return
      }
      if (kind === 'request') {
        const messages = (ctx.request as { messages?: unknown }).messages
        if (messages === undefined) return
        ctx.emit({ panel: 'request', message: event, details: {}, content: { messages: clone(messages) } })
      } else {
        if (ctx.result?.kind === 'stream') {
          ctx.result.body = tap(ctx.result.body as AsyncIterable<unknown>, ctx, event)
          return
        }
        if (ctx.result?.kind !== 'json' && ctx.result?.kind !== 'block') return
        if (ctx.result.body === undefined) return
        ctx.emit({ panel: 'response', message: event, details: { status: ctx.result.status ?? 200 }, content: { body: clone(ctx.result.body) } })
      }
    },
  }
}

export const contentSnapshots: Processor<ProxyContext>[] = [
  { ...snapshot('trace.content.received', 'ingress', 100, 'content:received', 'request'), after: ['trace.ingress'] },
  snapshot('trace.content.preprocessed', 'request.preprocess', 1000, 'content:preprocessed', 'request'),
  snapshot('trace.content.to-provider', 'upstream.prepare', 1000, 'content:to-provider', 'request'),
  // before pii.output (-10) and guardrail.response: the answer as received from the provider
  snapshot('trace.content.from-provider', 'response.postprocess', -1000, 'content:from-provider', 'response'),
  snapshot('trace.content.postprocessed', 'response.postprocess', 1000, 'content:postprocessed', 'response'),
  snapshot('trace.content.returned', 'egress', -1000, 'content:returned', 'response'),
]
