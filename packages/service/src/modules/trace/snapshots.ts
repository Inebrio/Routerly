/**
 * Phase snapshots of the prompt and the answer, for debugging (ROUT-439).
 *
 * Each processor only READS the context and emits a copy: it never changes what the
 * client or the provider receives. Nothing is emitted unless capture is on for the
 * request, so with the default (off) the cost is one boolean check. The step that
 * changed the text is found by comparing two consecutive snapshots.
 *
 * Streaming: a stream is not buffered here (that would change its timing); the
 * provider's answer of a streamed call is captured by `model:success` (`responseText`,
 * accumulated while the chunks pass through), and the
 * returned text is only snapshotted for non-streaming JSON results.
 */
import type { Processor } from '../../core/index.js'
import type { ProxyContext } from '../reverse-proxy/context.js'

const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v))

function snapshot(id: string, phase: string, weight: number, event: string, kind: 'request' | 'response'): Processor<ProxyContext> {
  return {
    id,
    phase,
    weight,
    run(ctx) {
      if (!ctx.captureContent || !ctx.emit) return
      if (kind === 'request') {
        const messages = (ctx.request as { messages?: unknown }).messages
        if (messages === undefined) return
        ctx.emit({ panel: 'request', message: event, details: {}, content: { messages: clone(messages) } })
      } else {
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
