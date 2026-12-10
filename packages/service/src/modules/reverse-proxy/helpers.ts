import type { FastifyBaseLogger } from 'fastify'
import type {
  ChatCompletionRequest, ChatCompletionResponse, MessagesRequest, RouterConfig, StreamChunk,
} from '@routerly/shared'
import type { ProxyContext, ProxyResult } from './context.js'
import { StreamingScrubber, scrubText } from '../pii/piiScrubber.js'
import type { EffectivePii } from '../pii/piiScrubber.js'
import { blocksResponseStreaming } from '@routerly/shared'
import { checkGuardrails } from '../guardrails/guardrails.js'
import { openAIChunksToAnthropicSSE } from '../provider/messages-compat.js'
import { chatToResponsesObject, openAIChunksToResponsesSSE } from '../provider/responses-compat.js'
import type { ResponsesRequest } from '../provider/responses-compat.js'
import type { ReasoningOnly } from '../provider/compat/reasoning-output.js'

// ponytail: string|array content extraction, the exact inline helper from both routes.
export function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      .filter((p: any) => p?.type === 'text' && typeof p.text === 'string')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      .map((p: any) => p.text as string)
      .join('\n')
  }
  return ''
}

/**
 * Wire-faithful content_filter / refusal block payload.
 * OpenAI: 200 chat.completion with one empty-content choice, finish_reason content_filter
 * (openai.ts L200-201). Anthropic: 200 message with empty content + stop_reason refusal
 * (anthropic.ts L162-163). blockMessage is intentionally NOT on the wire (trace only).
 */
export function buildContentFilterBlock(ctx: ProxyContext): ProxyResult {
  const created = Math.floor(Date.now() / 1000)
  if (ctx.protocol === 'anthropic') {
    const body = ctx.original as MessagesRequest
    return {
      kind: 'block',
      status: 200,
      body: {
        id: `msg_${ctx.traceId}`, type: 'message', role: 'assistant', content: [],
        model: body.model ?? 'unknown', stop_reason: 'refusal', stop_details: { type: 'refusal' },
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }
  }
  const body = ctx.request
  const chat: ChatCompletionResponse = {
    id: `chatcmpl-${ctx.traceId}`, object: 'chat.completion', created, model: body.model ?? '',
    choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'content_filter' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
  // /v1/responses reports the same block as a `response` object: same status, same
  // empty answer, the shape its clients can parse.
  return {
    kind: 'block',
    status: 200,
    body: ctx.responsesApi
      ? chatToResponsesObject(chat, body.model ?? '', ctx.traceId, ctx.original as ResponsesRequest)
      : chat,
  }
}

/**
 * Streaming request-block wire form (routes/openai.ts L178-197, moved verbatim).
 * buildContentFilterBlock is JSON-only; a hard-blocked streaming request needs a
 * hijack + SSE content_filter chunk + [DONE] instead. Leaves ProxyResult.body
 * undefined so egress treats it as already-written (ProxyResult.kind 'block' doc:
 * "if body is omitted the block already wrote its own bytes").
 */
export async function writeOpenAIStreamingBlock(ctx: ProxyContext): Promise<void> {
  const reply = ctx.reply
  reply.hijack()
  const origin = ctx.req.headers.origin as string | undefined
  if (origin) {
    reply.raw.setHeader('Access-Control-Allow-Origin', origin)
    reply.raw.setHeader('Access-Control-Allow-Credentials', 'true')
  }
  reply.raw.setHeader('Content-Type', 'text/event-stream')
  reply.raw.setHeader('Cache-Control', 'no-cache')
  reply.raw.setHeader('Connection', 'keep-alive')
  reply.raw.flushHeaders()
  const body = ctx.request
  const blocked: StreamChunk = {
    id: `chatcmpl-${ctx.traceId}`, object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000), model: body.model ?? '',
    choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }],
  }
  if (ctx.responsesApi) {
    // Same block, encoded as the typed event sequence: an empty response that ends
    // `incomplete` with reason content_filter, and no `[DONE]`.
    const events = openAIChunksToResponsesSSE(
      (async function* () { yield blocked })(), ctx.traceId, body.model ?? '', ctx.original as ResponsesRequest,
    )
    for await (const line of events) {
      reply.raw.write(line)
    }
    reply.raw.end()
    ctx.result = { kind: 'block' }
    return
  }
  if (ctx.protocol === 'anthropic') {
    // Same block as an Anthropic event sequence: empty message, stop_reason refusal.
    for await (const line of openAIChunksToAnthropicSSE((async function* () { yield blocked })(), `msg_${ctx.traceId}`, body.model ?? '')) {
      reply.raw.write(line)
    }
    reply.raw.end()
    ctx.result = { kind: 'block' }
    return
  }
  reply.raw.write(`data: ${JSON.stringify(blocked)}\n\n`)
  reply.raw.write('data: [DONE]\n\n')
  reply.raw.end()
  ctx.result = { kind: 'block' }
}

/** Last user message text, the guardrail "request" primary text (openai.ts L151-152). */
export function primaryText(request: Pick<ChatCompletionRequest, 'messages'>): string {
  const msgs = request.messages ?? []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  const lastUserMsg = [...msgs].reverse().find((m: any) => m?.role === 'user')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  return messageText((lastUserMsg as any)?.content)
}

/**
 * Full conversation text for multi-turn guardrail scanning (openai.ts L153).
 * Uses `m?.role ?? 'user'` (the OpenAI form). Assumes well-formed, Zod-validated
 * messages (Anthropic always carries a role); on that assumption the `?? 'user'`
 * fallback never fires and the bytes are identical to anthropic.ts's inline code.
 */
export function conversationText(request: Pick<ChatCompletionRequest, 'messages'>): string {
  const msgs = request.messages ?? []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  return msgs.map((m: any) => `${m?.role ?? 'user'}: ${messageText(m?.content)}`).join('\n')
}

/** Assembled non-streaming response text for the response guardrail (openai.ts L511). */
export function assembledResponseText(ctx: ProxyContext): string {
  const body = ctx.result?.body as ChatCompletionResponse | undefined
  const content = body?.choices?.[0]?.message?.content
  return typeof content === 'string' ? content : ''
}

/**
 * What egress actually put on the wire. Last entry of the request, and the only
 * one that reports the client's side of it: everything before it says what
 * Routerly decided, this says what the caller received.
 */
export function traceEgress(ctx: ProxyContext, details: Record<string, unknown>): void {
  ctx.emit?.({ panel: 'response', message: 'egress:sent', details: { protocol: ctx.protocol, ...details } })
}

/**
 * The model answered with reasoning only: no text, no tool call (ROUT-1334). `delivered` says where that
 * reasoning went: `standard` = the endpoint's standard field, `raw` = the provider's own field (chat
 * completions without `reasoningOutput`), `none` = not sent (Anthropic and Responses without it, any lane with `hide`).
 */
export function traceReasoningOnly(ctx: ProxyContext, r: ReasoningOnly | undefined, delivered: 'standard' | 'raw' | 'none'): void {
  if (r) ctx.emit?.({ panel: 'response', message: 'response:reasoning-only', details: { reasoningChars: r.reasoningChars, delivered } })
}

/**
 * Non-streaming output PII scrub, in place, per first choice (openai.ts L493-506).
 * Returns the found entity list; the caller (Plan 5 pii.output) emits the trace.
 * Callers MUST gate this behind a "should scrub" check (entities/patterns configured)
 * themselves: scrubText defaults to ALL_ENTITIES when effective.entities is undefined,
 * and this function does not gate that on its own.
 */
export function applyResponseScrub(
  ctx: ProxyContext,
  effective: EffectivePii,
): { found: string[]; counts: Record<string, number>; scanned: boolean } {
  if (ctx.protocol === 'anthropic') {
    // Anthropic Messages body: scrub each text block in place.
    const blocks = (ctx.result?.body as { content?: Array<{ type?: string; text?: unknown }> } | undefined)?.content
    const found = new Set<string>()
    const counts: Record<string, number> = {}
    let scanned = false
    for (const b of Array.isArray(blocks) ? blocks : []) {
      if (b?.type !== 'text' || typeof b.text !== 'string') continue
      scanned = true
      const r = scrubText(b.text, effective)
      if (r.found.length === 0) continue
      b.text = r.text
      for (const f of r.found) found.add(f)
      for (const [k, n] of Object.entries(r.counts)) counts[k] = (counts[k] ?? 0) + n
    }
    return { found: [...found], counts, scanned }
  }
  const response = ctx.result?.body as ChatCompletionResponse | undefined
  const content = response?.choices?.[0]?.message?.content
  if (typeof content !== 'string') return { found: [], counts: {}, scanned: false }
  const { text, found, counts } = scrubText(content, effective)
  if (found.length > 0 && response) response.choices![0]!.message.content = text
  return { found, counts, scanned: true }
}

/**
 * Streaming output PII scrub as an async generator (openai.ts L338-372, reshaped).
 * Per-chunk StreamingScrubber.push, then a trailing flush chunk if the scrubber
 * held a partial match. The scrubber's `found` set is exposed on the last chunk's
 * generator return; Plan 5 pii.output reads it via the shared scrubber ref if it
 * needs the trace. Flush chunk id/model come from ctx (roadmap sig lacked them).
 */
export async function* wrapWithStreamingScrubber(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  iter: AsyncIterable<any>,
  effective: EffectivePii,
  ctx: ProxyContext,
): AsyncGenerator<unknown> {
  const scrubber = new StreamingScrubber(effective)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  let last: any
  for await (const chunk of iter) {
    last = chunk
    let outChunk = chunk
    const c0 = chunk.choices?.[0]
    const delta = c0?.delta?.content
    let content = typeof delta === 'string' && delta.length > 0 ? scrubber.push(delta) : undefined
    // The held-back tail goes out merged into the finish_reason chunk, so the stream
    // still ends on that chunk with constant id/model.
    if (c0?.finish_reason) {
      const tail = scrubber.flush()
      if (tail) content = (content ?? '') + tail
    }
    if (content !== undefined) {
      outChunk = { ...chunk, choices: [{ ...c0, delta: { ...c0.delta, content } }, ...chunk.choices.slice(1)] }
    }
    yield outChunk
  }
  // Fallback for a stream that ended without a finish_reason chunk.
  const remaining = scrubber.flush()
  if (remaining) {
    yield {
      id: last?.id ?? `chatcmpl-${ctx.traceId}`, object: 'chat.completion.chunk',
      created: last?.created ?? Math.floor(Date.now() / 1000), model: last?.model ?? ctx.request.model ?? '',
      choices: [{ index: 0, delta: { content: remaining }, finish_reason: null }],
    }
  }
  // Only here is the streamed answer complete, so this is the earliest point the
  // response-side scrub can report anything at all. Until now it reported nothing.
  const redacted = [...scrubber.found]
  ctx.emit?.({
    panel: 'response',
    message: 'pii:evaluated',
    details: {
      target: 'response',
      mode: 'stream',
      entities: effective.entities ?? [],
      customPatterns: effective.customPatterns?.length ?? 0,
      bufferSize: effective.outputBufferSize ?? 30,
      redacted,
      counts: scrubber.counts,
    },
  })
  if (redacted.length > 0) {
    ctx.emit?.({ panel: 'response', message: 'pii:scrubbed', details: { entities: redacted, counts: scrubber.counts } })
  }
}

/**
 * Streaming response-guardrail as an async generator (openai.ts L327-402, reshaped).
 * When a response-target block rule is active it BUFFERS chunks, accumulates the
 * full content, runs checkGuardrails('response') after the stream ends, and either
 * drops the buffer + emits a content_filter chunk (block) or flushes the buffer.
 * On block it sets ctx.blockedBy (usage.finalize records it, replaces the inline
 * trackBlockedRequest). Receives already-PII-scrubbed chunks (pii.output wraps first).
 */
export async function* wrapWithResponseGuardrail(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  iter: AsyncIterable<any>,
  router: RouterConfig,
  guardrailPctx: unknown,
  log: FastifyBaseLogger,
  ctx: ProxyContext,
): AsyncGenerator<unknown> {
  const bufferForGuardrail = blocksResponseStreaming(router.guardrails?.rules)
  const buffered: unknown[] = []
  let fullContent = ''

  for await (const chunk of iter) {
    const d = chunk.choices?.[0]?.delta?.content
    if (typeof d === 'string' && d) fullContent += d
    if (bufferForGuardrail) buffered.push(chunk)
    else yield chunk
  }

  if (router.guardrails && fullContent) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const result = await checkGuardrails('response', fullContent, router.guardrails, guardrailPctx as any, log)
    const hit = result.triggered ? { triggered: result.triggered } : null
    if (result.evaluated.length > 0) {
      ctx.emit?.({ panel: 'response', message: 'guardrail:evaluated', details: { target: 'response', rules: result.evaluated } })
    }
    if (hit) {
      ctx.emit?.({ panel: 'response', message: 'guardrail:response-triggered', details: { rule: hit.triggered, target: 'response', block: result.block, log: result.log, blockMessage: result.blockMessage ?? 'Response blocked by content guardrails.' } })
    }
    if (hit && result.block) {
      ctx.blockedBy = hit.triggered
      yield {
        id: `chatcmpl-${ctx.traceId}`, object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000), model: ctx.request.model ?? '',
        choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }],
      }
      return // buffered chunks dropped
    }
    for (const c of buffered) yield c
  } else {
    for (const c of buffered) yield c
  }
}
