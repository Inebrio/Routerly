import { defineModule, type Processor, type RouterlyModule } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import type { ChatCompletionRequest } from '@routerly/shared'
import { activePolicies, judgeLayers, mergePolicies, scrubMessages } from './piiScrubber.js'
import { PlaceholderMap, maskMessages, restoreBody, wrapWithStreamingRestorer } from './reversible.js'
import { applyResponseScrub, wrapWithStreamingScrubber } from '../reverse-proxy/helpers.js'

const input: Processor<ProxyContext> = {
  id: 'pii.input',
  phase: 'request.preprocess',
  weight: -10, // runs first: the judge (guardrail.request) must never see raw PII.
  run(ctx) {
    if (ctx.result) return
    const policies = ctx.router.pii?.policies
    if (!policies?.length) return
    // What a judge reads must be masked by this router's policies too, also where this pass does not reach.
    // A new array: a failed orchestrator candidate is undone by putting the previous one back.
    const layers = judgeLayers(policies)
    if (layers.length) ctx.piiJudge = [...(ctx.piiJudge ?? []), ...layers]
    if (!Array.isArray(ctx.request.messages)) return
    // Redaction first (irreversible, wins on overlap), then reversible masking on what is left.
    const rev = mergePolicies(policies, 'input', 'reversible')
    if (rev.entities?.length || rev.customPatterns?.length) {
      // One map per request: an orchestrator candidate continues the numbering of the orchestrator's placeholders (ROUT-943).
      const map = ctx.piiMap ?? new PlaceholderMap()
      const r = maskMessages(ctx.request.messages, rev, map)
      ctx.piiMap = map
      ;(ctx.request as { messages?: unknown[] }).messages = r.messages as ChatCompletionRequest['messages']
      // Types and counts only: the map and the values never reach the trace.
      ctx.emit?.({ panel: 'request', message: 'pii:scrubbed', details: { mode: 'reversible', entities: r.redacted, counts: r.counts, scanned: r.scanned } })
      ctx.piiRedacted = [...new Set([...(ctx.piiRedacted ?? []), ...r.redacted])]
    }
    const effective = mergePolicies(policies, 'input')
    if (!(effective.entities?.length || effective.customPatterns?.length)) return
    ctx.piiInput = effective
    const startedAt = Date.now()
    const { messages, redacted, counts, scanned } = scrubMessages(ctx.request.messages, effective)
    // "Nothing was redacted" is only useful next to what was looked for: which
    // policies were active, which entity types they cover, how much text they saw.
    ctx.emit?.({
      panel: 'request',
      message: 'pii:evaluated',
      details: {
        target: 'request',
        policies: { configured: policies.length, active: activePolicies(policies, 'input').length },
        entities: effective.entities ?? [],
        customPatterns: effective.customPatterns?.length ?? 0,
        scanned,
        redacted,
        counts,
        ms: Date.now() - startedAt,
      },
    })
    if (redacted.length > 0) {
      ;(ctx.request as { messages?: unknown[] }).messages = messages as ChatCompletionRequest['messages']
      ctx.piiRedacted = [...new Set([...(ctx.piiRedacted ?? []), ...redacted])]
      ctx.emit?.({ panel: 'request', message: 'pii:scrubbed', details: { entities: redacted, counts } })
    }
  },
}

/**
 * Last step of the response: puts the original values back. Weight 100 makes it the
 * OUTERMOST wrapper, after pii.output redaction and guardrail.response (which may call an
 * external judge and so only ever sees placeholders). What it restores is never touched again.
 */
const restore: Processor<ProxyContext> = {
  id: 'pii.restore',
  phase: 'response.postprocess',
  weight: 100,
  run(ctx) {
    const map = ctx.piiMap
    if (!map) return
    if (ctx.result?.kind === 'json') {
      restoreBody(ctx.result.body, map)
      ctx.emit?.({ panel: 'response', message: 'pii:restored', details: { mode: 'json', restored: map.restored } })
      map.clear()
    } else if (ctx.result?.kind === 'stream') {
      ctx.result.body = wrapWithStreamingRestorer(ctx.result.body as AsyncIterable<unknown>, map)
    } else map.clear()
  },
}

const output: Processor<ProxyContext> = {
  id: 'pii.output',
  phase: 'response.postprocess',
  weight: -10, // runs FIRST in the phase, so it wraps the stream BEFORE guardrail.response does.
  run(ctx) {
    const policies = ctx.router.pii?.policies
    if (!policies?.length) return
    const effective = mergePolicies(policies, 'output')
    if (!(effective.entities?.length || effective.customPatterns?.length)) return
    ctx.piiOutput = effective
    // Non-streaming JSON: scrub the completed body in place.
    if (ctx.result?.kind === 'json') {
      const startedAt = Date.now()
      const { found, counts, scanned } = applyResponseScrub(ctx, effective)
      ctx.emit?.({
        panel: 'response',
        message: 'pii:evaluated',
        details: {
          target: 'response',
          mode: 'json',
          policies: { configured: policies.length, active: activePolicies(policies, 'output').length },
          entities: effective.entities ?? [],
          customPatterns: effective.customPatterns?.length ?? 0,
          scanned: scanned ? 1 : 0,
          redacted: found,
          counts,
          ms: Date.now() - startedAt,
        },
      })
      if (found.length > 0) {
        ctx.emit?.({ panel: 'response', message: 'pii:scrubbed', details: { entities: found, counts } })
      }
      return
    }
    // Streaming: WRAP the raw provider iterator with the per-chunk StreamingScrubber. This is the
    // innermost wrapper (pii.output runs first via weight -10); guardrail.response wraps around it
    // second, so the guardrail buffer sees already-scrubbed text, identical to today's inline order.
    // wrapWithStreamingScrubber lives in Plan 4's reverse-proxy/helpers.ts.
    if (ctx.result?.kind === 'stream') {
      ctx.result.body = wrapWithStreamingScrubber(ctx.result.body as AsyncIterable<unknown>, effective, ctx)
    }
  },
}

export const piiModule: RouterlyModule = defineModule({
  manifest: { id: 'pii', version: '0.6.1', dependsOn: { 'reverse-proxy': '^0.6.1' } },
  register({ container }) {
    const pipeline = container.resolve(PROXY_PIPELINE)
    pipeline.contribute(input)
    pipeline.contribute(output)
    pipeline.contribute(restore)
  },
})
