import type { ModelConfig } from '@routerly/shared'
import { classifyUpstreamError } from '../resilience/classifier.js'
import { logAudit } from '../audit/logger.js'
import { upstreamErrorBody } from '../../lib/protocol-errors.js'
import type { ProxyContext, ProxyResult } from './context.js'

/** Substitutes tried after a moderation refusal, per request. */
export const MAX_MODERATION_SUBSTITUTES = 2
/** How long a refusing model is skipped as a substitute in the same router. */
export const RECENT_REFUSAL_TTL_MS = 10 * 60_000

// ponytail: in-process memory, lost on restart; bounded by routers x models in config.
const recentRefusals = new Map<string, number>()

function refusedRecently(routerId: string, modelId: string): boolean {
  const until = recentRefusals.get(`${routerId}\0${modelId}`)
  return until !== undefined && until > Date.now()
}

/** Test hook. */
export function resetModerationMemory(): void {
  recentRefusals.clear()
}

type Chunk = { choices?: Array<{ finish_reason?: string | null; delta?: Record<string, unknown> }> }

/** Structural refusal in a complete response: OpenAI content_filter / message.refusal, Anthropic stop_reason refusal. */
export function isRefusalBody(body: unknown): boolean {
  const b = body as { stop_reason?: string; choices?: Array<{ finish_reason?: string | null; message?: { refusal?: unknown } }> } | null
  if (!b || typeof b !== 'object') return false
  if (b.stop_reason === 'refusal') return true
  const c = b.choices?.[0]
  return c?.finish_reason === 'content_filter' || (typeof c?.message?.refusal === 'string' && c.message.refusal !== '')
}

/**
 * Reads a chunk stream up to its first content (or end). Returns whether it ended as a refusal
 * before any content, plus an equivalent stream replaying what was read (nothing was sent to the client yet).
 */
async function peekStream(src: AsyncIterable<unknown>): Promise<{ refusal: boolean; stream: AsyncGenerator<unknown> }> {
  const it = src[Symbol.asyncIterator]()
  const buffered: unknown[] = []
  let refusal = false
  for (;;) {
    const r = await it.next()
    if (r.done) break
    buffered.push(r.value)
    const ch = (r.value as Chunk).choices?.[0]
    const d = ch?.delta ?? {}
    if (d['content'] || d['tool_calls'] || d['function_call'] || d['reasoning_content'] || d['reasoning']) break
    if (d['refusal'] || ch?.finish_reason === 'content_filter') { refusal = true; break }
    if (ch?.finish_reason) break
  }
  async function* replay(): AsyncGenerator<unknown> { yield* buffered; for (;;) { const r = await it.next(); if (r.done) return; yield r.value } }
  return { refusal, stream: replay() }
}

async function drain(r: ProxyResult): Promise<void> {
  if (r.kind !== 'stream' || !r.body) return
  try { for await (const _ of r.body as AsyncIterable<unknown>) void _ } catch { /* already refused; usage logging best effort */ }
}

/**
 * Per-request moderation fallback state, shared by the OpenAI and Anthropic candidate loops.
 * A refusal returned as a non-2xx policy error (classifier category `content-safety`) either
 * stops the loop with the original error (router setting off) or moves to another candidate
 * on a different provider, at most MAX_MODERATION_SUBSTITUTES times (setting on).
 */
export function createModerationFallback(ctx: ProxyContext, protocol: 'openai' | 'anthropic') {
  const router = ctx.router
  const enabled = router.moderationFallback === true
  let refused: { model: ModelConfig; result: ProxyResult; reason: string } | undefined
  const refusedProviders = new Set<string>()
  let substitutes = 0

  function record(to: string | null): void {
    if (!refused) return
    const details = { routerId: router.id, from: refused.model.id, to, reason: refused.reason, substitutes }
    ctx.emit?.({ panel: 'response', message: 'router:moderation_fallback', details })
    void logAudit({
      userId: ctx.token?.id ?? 'proxy',
      email: 'proxy',
      endpoint: ctx.responsesApi ? 'POST /v1/responses' : protocol === 'anthropic' ? 'POST /v1/messages' : 'POST /v1/chat/completions',
      action: 'proxy:moderation_fallback',
      result: to ? 'success' : 'error',
      details: { ...details, ...(ctx.traceId ? { traceId: ctx.traceId } : {}) },
    })
  }

  return {
    /** True when this candidate must not be tried because a refusal already happened. */
    skip(model: ModelConfig): boolean {
      if (!refused) return false
      if (substitutes >= MAX_MODERATION_SUBSTITUTES) return true
      if (refusedProviders.has(model.provider) || refusedRecently(router.id, model.id)) return true
      substitutes++
      return false
    },

    /**
     * Call after a failed attempt, before the stash is cleared. Returns true when the loop must
     * stop (setting off: the client gets the original refusal as the result).
     */
    onFailure(model: ModelConfig): boolean {
      const ar = ctx.attemptResponse
      if (ctx.attemptError === undefined || ar?.status === undefined) return false
      if (classifyUpstreamError(ctx.attemptError, ar).category !== 'content-safety') return false
      recentRefusals.set(`${router.id}\0${model.id}`, Date.now() + RECENT_REFUSAL_TTL_MS)
      refusedProviders.add(model.provider)
      if (refused) return false
      const msg = ctx.attemptError instanceof Error ? ctx.attemptError.message : String(ctx.attemptError)
      refused = { model, result: { kind: 'block', status: ar.status, body: upstreamErrorBody(protocol, ar.status, ar.body) }, reason: msg.slice(0, 300) }
      if (enabled) return false
      ctx.result = refused.result
      ctx.refusalFinal = true
      return true
    },

    /**
     * Call after a candidate produced ctx.result. A refusal marker inside a normal answer (setting on,
     * substitutes left, nothing sent to the client yet) is parked and ctx.result cleared: returns true
     * when the loop must go on with the next candidate.
     */
    async inspect(model: ModelConfig): Promise<boolean> {
      const res = ctx.result
      if (!enabled || !res || substitutes >= MAX_MODERATION_SUBSTITUTES) return false
      let marker = false
      if (res.kind === 'json') marker = isRefusalBody(res.body)
      else if (res.kind === 'stream' && res.body) {
        const p = await peekStream(res.body as AsyncIterable<unknown>)
        marker = p.refusal
        ctx.result = { ...res, body: p.stream }
      }
      if (!marker) return false
      recentRefusals.set(`${router.id}\0${model.id}`, Date.now() + RECENT_REFUSAL_TTL_MS)
      refusedProviders.add(model.provider)
      const parked = ctx.result!
      delete ctx.result
      if (refused) await drain(parked)
      else refused = { model, result: parked, reason: 'refusal marker in response' }
      return true
    },

    /** Call when a candidate produced the result. */
    onSuccess(model: ModelConfig): void {
      if (!refused) return
      if (refused.result.kind === 'stream') void drain(refused.result)
      record(model.id)
    },

    /** The original refusal to return when no substitute answered, if there was one. */
    exhausted(): ProxyResult | undefined {
      if (!refused) return undefined
      record(null)
      return refused.result
    },
  }
}
