import {
  REWRITE_DEFAULTS, REWRITE_VERSION,
  type ChatCompletionResponse, type RewriteConfig, type RewriteFallbackReason, type RewriteSkipReason,
} from '@routerly/shared'
import { defineModule, type Processor, type RouterlyModule } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { LLMCallContext } from '../reverse-proxy/execute.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { auxiliaryRuleApplies } from '../routing/auxiliary-request.js'
import { checkGuardrails } from '../guardrails/guardrails.js'
import { responseSegments } from '../guardrails/request-text.js'
import { createLlmBackend, RewriteBackendError, type RewriteBackend } from './backend.js'
import { lostProtectedValues, textSkipReason } from './eligibility.js'

type Outcome = { ok: true; text: string } | { ok: false; reason: RewriteFallbackReason | RewriteSkipReason; skipped: boolean }

const base = (cfg: RewriteConfig) => ({
  version: REWRITE_VERSION,
  backend: cfg.backend ?? REWRITE_DEFAULTS.backend,
  modelId: cfg.modelId,
  // No official detector exists for the production watermarks: never claim "removed".
  verification: 'unavailable',
})

function trace(ctx: ProxyContext, cfg: RewriteConfig, kind: 'applied' | 'skipped' | 'fallback', extra: Record<string, unknown> = {}): void {
  ctx.emit?.({ panel: 'response', message: `rewrite:${kind}`, details: { ...base(cfg), ...extra } })
}

function callContext(ctx: ProxyContext): LLMCallContext {
  return {
    routerId: ctx.routerId,
    router: ctx.router,
    callType: 'rewrite',
    traceId: ctx.traceId,
    log: ctx.log,
    ...(ctx.token ? { token: ctx.token } : {}),
    ...(ctx.emit ? { emit: ctx.emit } : {}),
    ...(ctx.conversationId ? { sessionId: ctx.conversationId } : {}),
    ...(ctx.token?.tags ? { tags: ctx.token.tags } : {}),
    ...(ctx.orchestratorId ? { orchestratorId: ctx.orchestratorId } : {}),
  }
}

/** Test seam: a backend other than the configured one. */
export const backendFactory: { make: (cfg: RewriteConfig, ctx: ProxyContext) => RewriteBackend | undefined } = {
  make: (cfg, ctx) => (cfg.modelId ? createLlmBackend(cfg.modelId, callContext(ctx)) : undefined),
}

/**
 * Rewrite one admitted text. The result is checked (not empty, within the limit, protected values
 * intact, response guardrails again on the new text); anything else says why, and the caller
 * delivers the original. Never throws.
 */
export async function rewriteText(ctx: ProxyContext, cfg: RewriteConfig, text: string, signal?: AbortSignal): Promise<Outcome> {
  const skip = textSkipReason(text, ctx.request)
  if (skip) return { ok: false, reason: skip, skipped: true }
  if (text.length > (cfg.maxInputChars ?? REWRITE_DEFAULTS.maxInputChars)) return { ok: false, reason: 'input-too-long', skipped: true }
  // Same fallback logic as every model function (ROUT-865): main model first, then the reserves in order.
  const ids = [cfg.modelId, ...(cfg.fallbackModelIds ?? [])].filter((id): id is string => !!id)
  let out: Outcome = { ok: false, reason: 'backend-unavailable', skipped: false }
  for (const id of ids) {
    out = await rewriteWith(ctx, { ...cfg, modelId: id }, text, signal)
    // Only a failure of the model itself (or its price) moves on to the next one; a bad result is the text's problem, not the model's.
    if (out.ok || signal?.aborted || !MODEL_FAILURES.has(out.reason)) return out
  }
  return out
}

const MODEL_FAILURES = new Set<string>(['backend-unavailable', 'backend-error', 'timeout', 'empty-result', 'truncated-result', 'cost-cap'])

async function rewriteWith(ctx: ProxyContext, cfg: RewriteConfig, text: string, signal?: AbortSignal): Promise<Outcome> {
  const backend = backendFactory.make(cfg, ctx)
  if (!backend) {
    trace(ctx, cfg, 'fallback', { reason: 'backend-unavailable' })
    return { ok: false, reason: 'backend-unavailable', skipped: false }
  }
  if (cfg.maxExtraCostUsd !== undefined) {
    const estimate = await backend.estimateCostUsd(text.length).catch(() => undefined)
    if (estimate !== undefined && estimate > cfg.maxExtraCostUsd) return { ok: false, reason: 'cost-cap', skipped: true }
  }
  try {
    const out = await backend.rewrite({ text, intensity: cfg.intensity ?? REWRITE_DEFAULTS.intensity, timeoutMs: cfg.timeoutMs ?? REWRITE_DEFAULTS.timeoutMs, signal })
    const usage = { inputTokens: out.inputTokens, outputTokens: out.outputTokens, costUsd: out.costUsd ?? null, latencyMs: out.durationMs, model: out.model }
    const fail = (reason: RewriteFallbackReason, extra: Record<string, unknown> = {}): Outcome => {
      trace(ctx, cfg, 'fallback', { reason, ...usage, ...extra })
      return { ok: false, reason, skipped: false }
    }
    // First: a cut answer is never used, and an empty one may only mean the cap went to hidden reasoning.
    if (out.truncated) return fail('truncated-result')
    if (!out.text.trim()) return fail('empty-result')
    if (out.text.length > (cfg.maxOutputChars ?? REWRITE_DEFAULTS.maxOutputChars)) return fail('output-too-long')
    if (textSkipReason(out.text, ctx.request) === 'structured-output') return fail('invalid-result')
    const lost = lostProtectedValues(text, out.text)
    if (lost.length) return fail('protected-values-lost', { lost })
    const guardrails = ctx.router.guardrails
    if (guardrails && ctx.protocol === 'openai') {
      const pctx = { routerId: ctx.router.id, router: ctx.router, ...(ctx.token ? { token: ctx.token } : {}), ...(ctx.emit ? { emit: ctx.emit } : {}), ...(ctx.orchestratorId ? { orchestratorId: ctx.orchestratorId } : {}) }
      const verdict = await checkGuardrails('response', responseSegments(out.text), guardrails, pctx, ctx.log)
      if (verdict.triggered && verdict.block) return fail('blocked-by-guardrail')
    }
    trace(ctx, cfg, 'applied', { ...usage, chars: { before: text.length, after: out.text.length } })
    return { ok: true, text: out.text }
  } catch (err) {
    const reason = err instanceof RewriteBackendError ? err.reason : 'backend-error'
    trace(ctx, cfg, 'fallback', { reason, error: err instanceof Error ? err.message : String(err) })
    return { ok: false, reason, skipped: false }
  }
}

function skipTrace(ctx: ProxyContext, cfg: RewriteConfig, reason: string): void {
  trace(ctx, cfg, 'skipped', { reason })
}

async function rewriteJson(ctx: ProxyContext, cfg: RewriteConfig): Promise<void> {
  const body = ctx.result?.body as ChatCompletionResponse | undefined
  if (!body || typeof body !== 'object') return skipTrace(ctx, cfg, 'upstream-error')
  if ((body as { error?: unknown }).error) return skipTrace(ctx, cfg, 'upstream-error')
  if (!Array.isArray(body.choices) || body.choices.length === 0) return skipTrace(ctx, cfg, 'upstream-error')
  if (body.choices.length > 1) return skipTrace(ctx, cfg, 'multiple-choices')
  const choice = body.choices[0]!
  const message = choice.message as { content?: unknown; refusal?: unknown; tool_calls?: unknown[]; function_call?: unknown; audio?: unknown } | undefined
  if (!message) return skipTrace(ctx, cfg, 'upstream-error')
  if (message.refusal || choice.finish_reason === 'content_filter') return skipTrace(ctx, cfg, 'refusal')
  if (message.tool_calls?.length || message.function_call || choice.finish_reason === 'tool_calls') return skipTrace(ctx, cfg, 'tool-call')
  if (message.audio || Array.isArray(message.content)) return skipTrace(ctx, cfg, 'multimodal')
  if (typeof message.content !== 'string') return skipTrace(ctx, cfg, 'empty')
  const out = await rewriteText(ctx, cfg, message.content)
  if (out.ok) message.content = out.text
  else if (out.skipped) skipTrace(ctx, cfg, out.reason)
}

interface Chunk { choices?: Array<{ delta?: Record<string, unknown>; finish_reason?: string | null }>; [k: string]: unknown }

/**
 * Streaming: hold the upstream chunks (limited by characters and time), rewrite once at the end,
 * then emit the same chunks with the text replaced by the rewritten one. Until the rewrite is
 * decided nothing is released, so the client never receives original text first and then a
 * different one. Over a limit, or on any ineligible content, the held chunks are released as they
 * were and the rest of the stream passes through: the original, with the reason in the trace.
 */
async function* wrapStream(ctx: ProxyContext, cfg: RewriteConfig, iter: AsyncIterable<unknown>): AsyncGenerator<unknown> {
  const maxChars = cfg.streamBufferMaxChars ?? REWRITE_DEFAULTS.streamBufferMaxChars
  const deadline = Date.now() + (cfg.streamBufferTimeoutMs ?? REWRITE_DEFAULTS.streamBufferTimeoutMs)
  const it = iter[Symbol.asyncIterator]()
  const held: Chunk[] = []
  let text = ''
  let reason: string | undefined
  let pending: Promise<IteratorResult<unknown>> | undefined
  const abort = new AbortController()
  // Client gone while the rewrite runs: a suspended generator cannot see return(), the socket close is the signal.
  ;(ctx.reply as { raw?: { once?: (e: string, f: () => void) => void } } | undefined)?.raw?.once?.('close', () => abort.abort())

  try {
    for (;;) {
      pending ??= it.next()
      const left = deadline - Date.now()
      let timer: NodeJS.Timeout | undefined
      const r = await Promise.race([
        pending,
        new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(0, left)) }),
      ]).finally(() => clearTimeout(timer))
      if (r === 'timeout') { reason = 'stream-timeout'; break }
      pending = undefined
      if (r.done) break
      const chunk = r.value as Chunk
      held.push(chunk)
      const choice = chunk.choices?.[0]
      const d = choice?.delta
      if (typeof d?.content === 'string') text += d.content
      if ((chunk.choices?.length ?? 0) > 1) reason = 'multiple-choices'
      else if (d?.refusal) reason = 'refusal'
      else if ((d?.tool_calls as unknown[] | undefined)?.length || d?.function_call || choice?.finish_reason === 'tool_calls') reason = 'tool-call'
      else if (d?.audio) reason = 'multimodal'
      else if (choice?.finish_reason === 'content_filter') reason = 'blocked'
      else if (text.length > maxChars) reason = 'stream-limit'
      if (reason) break
    }

    if (!reason) {
      if (!held.length || !text) reason = 'empty'
      else {
        const out = await rewriteText(ctx, cfg, text, abort.signal)
        if (out.ok) { yield* replaceText(held, out.text); return }
        if (!out.skipped) { yield* held; return } // fallback already traced
        reason = out.reason
      }
    }
    skipTrace(ctx, cfg, reason)
    yield* held
    // Released as they were; the remainder of the stream is not held any more.
    if (reason === 'stream-timeout' || reason === 'stream-limit' || reason === 'tool-call' || reason === 'refusal' || reason === 'multimodal' || reason === 'multiple-choices' || reason === 'blocked') {
      for (;;) {
        pending ??= it.next()
        const r = await pending
        pending = undefined
        if (r.done) return
        yield r.value
      }
    }
  } finally {
    abort.abort() // client gone or stream finished: stops a rewrite still waiting
    if (pending === undefined) await it.return?.()
  }
}

/** The held chunks with the content replaced: the whole new text rides the first chunk that had text; chunks left with nothing to say are dropped. */
function* replaceText(held: Chunk[], text: string): Generator<unknown> {
  let placed = false
  for (const chunk of held) {
    const c = structuredClone(chunk)
    const choice = c.choices?.[0]
    const d = choice?.delta
    if (d && typeof d.content === 'string') {
      if (!placed) { d.content = text; placed = true } else delete d.content
    }
    const empty = !d || Object.keys(d).length === 0
    if (choice && empty && !choice.finish_reason) continue
    yield c
  }
}

const seen = new WeakSet<object>()

const processor: Processor<ProxyContext> = {
  id: 'response.rewrite',
  phase: 'response.postprocess',
  // After pii.output (the backend only ever sees scrubbed text) and guardrail.response (the original was admitted),
  // before pii.restore (placeholders are kept by the rewrite and restored last). A later escalation post-processor
  // (ROUT-248) must weigh less than this, so the rewrite is the last step before delivery.
  weight: 50,
  async run(ctx) {
    const cfg = ctx.router.rewrite
    if (!cfg?.enabled) return // off: no call, no trace, the response is untouched
    if (auxiliaryRuleApplies(ctx)) return // an accessory request under the router's rule gets the answer the client expects, untouched (ROUT-1221)
    if (seen.has(ctx)) return // recursion guard: one rewrite per request
    seen.add(ctx)
    const result = ctx.result
    if (!result) return
    if (result.kind === 'passthrough') return skipTrace(ctx, cfg, 'passthrough')
    if (result.kind === 'block') return skipTrace(ctx, cfg, 'blocked')
    if (result.kind === 'stream') {
      result.body = wrapStream(ctx, cfg, result.body as AsyncIterable<unknown>)
      return
    }
    if (result.kind === 'json') await rewriteJson(ctx, cfg)
  },
}

export const rewriteModule: RouterlyModule = defineModule({
  manifest: { id: 'rewrite', version: '0.6.1', dependsOn: { 'reverse-proxy': '^0.6.1' } },
  register({ container }) {
    container.resolve(PROXY_PIPELINE).contribute(processor)
  },
})
