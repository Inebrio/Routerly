import { turnTaskId } from '../../routing/routingMemoryStore.js'
import { randomUUID } from 'node:crypto'
import { redactErrorInPlace } from '../../../lib/redact-secrets.js'
import type { FastifyRequest, FastifyReply } from 'fastify'
import type { MessagesRequest, MessagesResponse, ChatCompletionRequest, StreamChunk, AppliedCallConfig } from '@routerly/shared'
import type { Processor } from '../../../core/index.js'
import type { ProxyContext } from '../context.js'
import { getProxyPipeline } from '../run.js'
import { runCandidateLoop, laneFallbackOptions, takeAttemptFailure } from '../candidate-loop.js'
import { exhaustionOf, recordAttemptFailure } from '../exhaustion.js'
import { forwardToRouter } from '../../routing/orchestrate.js'
import { listEffectiveModels } from '../../provider/list-effective.js'
import { llmChat, llmStream, loadEffectiveModel, BudgetExceededError, upstreamResponseFromError } from '../execute.js'
import type { LLMCallContext } from '../execute.js'
import { resolveAttemptCallConfig } from '../../routing/call-config.js'
import { forgetUpstreamError } from '../last-upstream-error.js'
import { createModerationFallback } from '../moderation-fallback.js'
import { reportFallbackUsed } from '../fallback-used.js'
import { traceEgress, traceReasoningOnly } from '../helpers.js'
import { reasoningOnlyOf, reasoningToClient, tapReasoningOnly } from '../../provider/compat/reasoning-output.js'
import { forwardAnthropicOAuth, forwardAnthropicApiKey, type PassthroughOptions, type PassthroughScrub, type PassthroughTrace, type UpstreamFailure } from './oauthForward.js'
import { hideAppliesToAnthropic } from './anthropicHide.js'
import { mergePolicies } from '../../pii/piiScrubber.js'
import { REVERSIBLE_UNSUPPORTED_MESSAGE } from '../../pii/reversible.js'
import { streamOpenAIOAuthChunks, chunksToChatResponse, primeStream } from './openaiOAuthForward.js'
import { usageAttribution } from '../attribution.js'
import { recordSentPrefix } from '../../optimizers/cache-prefix.js'
import {
  anthropicToChatRequest, openAIToAnthropicResponse, openAIChunksToAnthropicSSE,
} from '../../provider/messages-compat.js'

/** Convert a MessagesRequest to an OpenAI-compat ChatCompletionRequest for non-Anthropic providers. */
const toChat = (body: MessagesRequest): ChatCompletionRequest => anthropicToChatRequest(body)

export function buildAnthropicContext(req: FastifyRequest, reply: FastifyReply): ProxyContext {
  const body = req.body as MessagesRequest
  const conversationId = (req.headers['x-routerly-conversation-id'] as string | undefined) || undefined
  const taskId = turnTaskId(req.router.id, req.token?.id, body)
  return {
    protocol: 'anthropic',
    ...(taskId ? { taskId } : {}),
    req,
    reply,
    log: req.log,
    router: req.router,
    routerId: req.router.id,
    ...(req.token ? { token: req.token } : {}),
    traceId: randomUUID(),
    ...(conversationId ? { conversationId } : {}),
    original: body,
    request: body as unknown as ChatCompletionRequest, // canonical view built per-candidate via toChat
    stream: body.stream === true,
    passthrough: false,
  }
}

// ─── upstream.prepare: merge guardrail request-injection (steering text) into the outgoing
// system field, reproducing the pre-refactor merge from routes/anthropic.ts verbatim ───
export const anthropicInject: Processor<ProxyContext> = {
  id: 'anthropic:inject',
  phase: 'upstream.prepare',
  async run(ctx) {
    if (ctx.protocol !== 'anthropic') return
    if (ctx.result) return
    if (ctx.requestInjectionApplied) return // one-shot: don't re-merge on fallback candidate retries
    const injection = ctx.requestInjection
    if (!injection) return
    const body = ctx.original as MessagesRequest
    if (typeof body.system === 'string' && body.system.trim()) body.system = `${body.system}\n\n${injection}`
    else if (Array.isArray(body.system)) body.system.push({ type: 'text', text: injection })
    else body.system = injection
    ctx.requestInjectionApplied = true
  },
}

/** Output PII policy for the verbatim pass-through (the pii.output processor never sees those bytes). */
function outputScrub(ctx: ProxyContext): PassthroughScrub | undefined {
  const policies = ctx.router.pii?.policies
  if (!policies?.length) return undefined
  const effective = mergePolicies(policies, 'output')
  if (!(effective.entities?.length || effective.customPatterns?.length)) return undefined
  return { effective, ...(ctx.emit ? { emit: ctx.emit } : {}) }
}

function passthroughTrace(ctx: ProxyContext): PassthroughTrace {
  return { traceId: ctx.traceId, ...(ctx.emit ? { emit: ctx.emit } : {}), ...(ctx.captureContent ? { captureContent: true } : {}) }
}

/** `reasoningOutput: 'hide'`, unless the next turn needs the reasoning (then it says so in the trace). */
function hideReasoning(ctx: ProxyContext, modelId: string): boolean {
  if (ctx.router.reasoningOutput !== 'hide') return false
  if (hideAppliesToAnthropic(ctx.original as MessagesRequest)) return true
  ctx.emit?.({ panel: 'request', message: 'compat:reasoning-hide-skipped', details: { reason: 'next_turn_needs_reasoning', modelId } })
  return false
}

function passthroughOptions(ctx: ProxyContext, callSettings: AppliedCallConfig | undefined, modelId: string): PassthroughOptions {
  return {
    attribution: usageAttribution(ctx),
    scrub: outputScrub(ctx),
    hide: hideReasoning(ctx, modelId),
    callSettings,
    trace: passthroughTrace(ctx),
    // The answer is relayed to the client inside this phase, before response.postprocess:
    // remember the sent prefix before its first byte leaves (ROUT-1069).
    onAccepted: () => recordSentPrefix(ctx),
  }
}

/**
 * Verbatim forward result: the forwarders never send a failed answer to the client (ROUT-1002).
 * Record it as the attempt's failure, so the candidate loop advances or decides the answer.
 */
function deferredFailure(ctx: ProxyContext, sent: unknown): boolean {
  const f = sent as Partial<UpstreamFailure> | undefined
  if (typeof f?.status !== 'number' || typeof f.message !== 'string') return false
  ctx.attemptError = new Error(f.message)
  ctx.attemptResponse = { status: f.status, body: f.body, ...(f.headers ? { headers: f.headers } : {}) }
  return true
}

// ─── upstream.execute: passthrough forward OR toChat+llmChat/llmStream (anthropic.ts L220-286) ──
export const anthropicUpstream: Processor<ProxyContext> = {
  id: 'anthropic:upstream',
  phase: 'upstream.execute',
  async run(ctx) {
    if (ctx.protocol !== 'anthropic') return
    if (ctx.result) return
    const attempt = ctx.attempt
    if (!attempt) return
    const model = attempt.model
    const body = ctx.original as MessagesRequest
    const req = ctx.req
    const reply = ctx.reply
    const log = ctx.log
    const router = ctx.router
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const endUserId = (body as any).user as string | undefined || undefined
    // Call configuration resolved for THIS candidate (re-evaluated on every fallback attempt).
    const callSettings = resolveAttemptCallConfig(ctx)

    // ── OAuth models: verbatim pass-through with OAuth token (anthropic.ts L221-224). ──
    // listEffectiveModels() above is a static resolve (no live token fetch) — reload via
    // loadEffectiveModel() so the OAuth token is decrypted and refreshed if near expiry,
    // same as llmChat/llmStream already do for the SDK path (execute.ts). Without this the
    // passthrough forwards `Bearer ` with no/stale token and every request 401s immediately.
    if (model.provider === 'anthropic-oauth' || model.provider === 'anthropic') {
      // The verbatim forwarders emit no model:request of their own (it is what the trace recap counts as an attempt).
      const system = typeof body.system === 'string' ? body.system : Array.isArray(body.system) ? body.system.map((b) => b.text).join('\n') : undefined
      ctx.emit?.({
        panel: 'request',
        message: 'model:request',
        details: {
          modelId: model.id,
          provider: model.provider,
          stream: body.stream === true,
          messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
          ...(callSettings ? { callSettings: { applied: callSettings.applied, ...(callSettings.skipped ? { skipped: callSettings.skipped } : {}) } } : {}),
        },
        // Prompt: dropped by publishTrace unless the router opted in.
        content: { ...(system ? { systemPrompt: system } : {}), messages: body.messages },
      })
    }
    // Verbatim bytes cannot be masked and restored: with a reversible policy active, fail closed.
    if (ctx.piiMap && (model.provider === 'anthropic-oauth' || model.provider === 'anthropic')) {
      ctx.attemptError = new Error(REVERSIBLE_UNSUPPORTED_MESSAGE)
      ctx.attemptResponse = { status: 422, body: { type: 'error', error: { type: 'invalid_request_error', message: REVERSIBLE_UNSUPPORTED_MESSAGE } } }
      return
    }
    if (model.provider === 'anthropic-oauth') {
      ctx.passthrough = true
      const liveModel = (await loadEffectiveModel(model.id)) ?? model
      const sent = await forwardAnthropicOAuth(req, reply, liveModel, passthroughOptions(ctx, callSettings, liveModel.id))
      if (deferredFailure(ctx, sent)) { ctx.passthrough = false; return }
      ctx.result = { kind: 'passthrough' }
      return
    }

    // ── Anthropic API-key models: verbatim pass-through (anthropic.ts L229-232). ──
    // anthropic-web is NOT forwarded: claude.ai exposes no /v1/messages, so it goes through
    // the generic adapter path below (Anthropic -> chat -> anthropic-web -> Anthropic).
    if (model.provider === 'anthropic') {
      ctx.passthrough = true
      const liveModel = (await loadEffectiveModel(model.id)) ?? model
      const sent = await forwardAnthropicApiKey(req, reply, liveModel, passthroughOptions(ctx, callSettings, liveModel.id))
      if (deferredFailure(ctx, sent)) { ctx.passthrough = false; return }
      ctx.result = { kind: 'passthrough' }
      return
    }

    // ── openai-oauth speaks the Responses API only. streamOpenAIOAuthChunks maps it
    //    back to OpenAI chunks, so tool calls and text render through the same egress
    //    converter as every other non-Anthropic provider. ──
    if (model.provider === 'openai-oauth') {
      try {
        const chunks = streamOpenAIOAuthChunks(toChat(body), model, log, {
          clientGone: () => ctx.reply.raw.destroyed,
          traceId: ctx.traceId,
          attribution: usageAttribution(ctx),
          ...(router.pii ? { pii: router.pii } : {}),
          ...(ctx.emit ? { emit: ctx.emit } : {}),
          ...(callSettings ? { callSettings } : {}),
        })
        if (!body.stream) {
          const chatResp = await chunksToChatResponse(chunks, model.id)
          ctx.result = { kind: 'json', body: toAnthropicJson(ctx, chatResp, body.model) }
          return
        }
        // Primed so an auth or upstream failure advances to the next candidate
        // instead of opening a stream that turns out to be empty.
        ctx.result = { kind: 'stream', body: await primeStream(chunks) }
      } catch (err) {
        log.warn({ err: redactErrorInPlace(err, [model.apiKey]), modelId: model.id }, 'openai-oauth call failed, trying next candidate')
        ctx.attemptError = err
        const attemptResponse = upstreamResponseFromError(err)
        if (attemptResponse !== undefined) ctx.attemptResponse = attemptResponse
      }
      return
    }

    // ── Non-Anthropic providers: convert format and call the executor. ──
    // Provider response headers of the call that answers (a failed candidate's are overwritten).
    let upstreamHeaders: Record<string, string> | undefined
    const cctx: LLMCallContext = {
      routerId: router.id,
      router,
      ...(ctx.token ? { token: ctx.token } : {}),
      callType: 'completion',
      traceId: ctx.traceId,
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
      ...(ctx.emit ? { emit: ctx.emit } : {}),
      log,
      ...(endUserId ? { endUserId } : {}),
      ...(ctx.guardrailTriggered ? { guardrailTriggered: ctx.guardrailTriggered } : {}),
      ...(ctx.piiRedacted ? { piiRedacted: ctx.piiRedacted } : {}),
      ...(ctx.optimizerStats ? { optimizerStats: ctx.optimizerStats } : {}),
      ...(ctx.compactor ? { compactor: ctx.compactor } : {}),
      ...(ctx.conversationTurn ? { conversationTurn: ctx.conversationTurn } : {}),
      ...(ctx.conversationId ? { sessionId: ctx.conversationId } : {}),
      ...(ctx.token?.tags ? { tags: ctx.token.tags } : {}),
      ...(ctx.orchestratorId ? { orchestratorId: ctx.orchestratorId } : {}),
      ...(ctx.routedBy ? { routedBy: ctx.routedBy } : {}),
      clientGone: () => ctx.reply.raw.destroyed,
      onUpstreamHeaders: (h) => { upstreamHeaders = h },
      ...(callSettings ? { callSettings } : {}),
    }

    if (body.stream) {
      try {
        const streamResult = await llmStream(toChat(body), model, cctx)
        ctx.result = { kind: 'stream', body: streamResult.chunks, ...(upstreamHeaders ? { headers: upstreamHeaders } : {}) }
      } catch (err) {
        if (!(err instanceof BudgetExceededError)) {
          log.warn({ err: redactErrorInPlace(err, [model.apiKey]), modelId: model.id }, 'Anthropic messages stream failed, trying next candidate')
          // Task 7: stash for the routing.execute attempt loop to classify + record at the
          // connection-level resilience key (never for BudgetExceededError, a local skip).
          ctx.attemptError = err
          const attemptResponse = upstreamResponseFromError(err)
          if (attemptResponse !== undefined) ctx.attemptResponse = attemptResponse
        }
        // leave ctx.result unset -> anthropic:attempt advances
      }
      return
    }

    try {
      const chatResp = await llmChat(toChat(body), model, cctx)
      ctx.result = { kind: 'json', body: toAnthropicJson(ctx, chatResp, body.model), ...(upstreamHeaders ? { headers: upstreamHeaders } : {}) }
    } catch (err: unknown) {
      if (!(err instanceof BudgetExceededError)) {
        log.warn({ err: redactErrorInPlace(err, [model.apiKey]), modelId: model.id }, 'Anthropic messages call failed, trying next candidate')
        ctx.attemptError = err
        const attemptResponse = upstreamResponseFromError(err)
        if (attemptResponse !== undefined) ctx.attemptResponse = attemptResponse
      }
      // leave ctx.result unset -> anthropic:attempt advances
    }
  },
}

/** A chat answer as an Anthropic message, with thinking blocks when the router asks for them (ROUT-1334). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider payload
function toAnthropicJson(ctx: ProxyContext, chatResp: any, model: string): MessagesResponse {
  const reasoning = reasoningToClient(ctx.router)
  traceReasoningOnly(ctx, reasoningOnlyOf(chatResp), reasoning ? 'standard' : 'none')
  return openAIToAnthropicResponse(chatResp, model, `msg_${ctx.traceId}`, { reasoning })
}

// ─── routing.execute: candidate fallback loop, NO events (anthropic.ts L216-292). ─────
export const anthropicAttempt: Processor<ProxyContext> = {
  id: 'anthropic:attempt',
  phase: 'routing.execute',
  async run(ctx) {
    if (ctx.protocol !== 'anthropic') return
    if (ctx.result) return
    const pipeline = getProxyPipeline()

    // Orchestrator: no models of its own — resolve via its candidate Routers instead of the
    // plain-Router model loop below (RTR-02).
    if (ctx.router.kind === 'orchestrator') {
      await forwardToRouter(ctx.router, ctx, pipeline)
      return
    }

    // execution: only route to models on enabled connections
    const allModels = await listEffectiveModels()

    const moderation = createModerationFallback(ctx, 'anthropic')
    // The primary is the first candidate attempted; a fallback event needs it to have failed (ROUT-1063).
    let primaryModelId: string | undefined
    let primaryFailed = false

    await runCandidateLoop(ctx.candidates ?? [], async (candidate) => {
      const model = allModels.find((m) => m.id === candidate.model)
      if (!model) return false
      if (moderation.skip(model)) return false
      if (!primaryModelId) primaryModelId = model.id
      ctx.attempt = { model, candidate }
      await pipeline.runPhase('upstream.prepare', ctx) // Plan 5 budget
      if (ctx.result) return true
      if (ctx.skipAttempt) { ctx.skipAttempt = undefined; return false } // compactor.apply: the request does not fit this model
      await pipeline.runPhase('upstream.execute', ctx)
      if (ctx.result && await moderation.inspect(model)) {
        if (model.id === primaryModelId) primaryFailed = true
        return false
      }
      if (ctx.result) {
        forgetUpstreamError(ctx.router.id)
        moderation.onSuccess(model)
        if (primaryFailed && primaryModelId && model.id !== primaryModelId) await reportFallbackUsed(ctx, primaryModelId, model)
        return true
      }
      // The fault (if any) was already recorded once by handleProviderResult inside
      // llmChat/llmStream — the single authoritative recorder. Here it is only read into the
      // request's exhaustion log, before the stash is cleared (ROUT-1002).
      recordAttemptFailure(ctx, model)
      if (moderation.onFailure(model)) return true
      if (model.id === primaryModelId) primaryFailed = true
      // The loop only advances to the next candidate here.
      return takeAttemptFailure(ctx)
    }, () => {
      // Exhausted: no `routing.no_candidates` event on the Anthropic lane (decision #8, kept).
      ctx.result = moderation.exhausted() ?? exhaustionOf(ctx).decide('anthropic', 'All candidate models are budget-exhausted or unavailable.')
    }, laneFallbackOptions(ctx, allModels))
  },
}

// ─── egress: writer. NO hijack, NO CORS on the streaming path (anthropic.ts L261-272). ──
export const anthropicEgress: Processor<ProxyContext> = {
  id: 'anthropic:egress',
  phase: 'egress',
  async run(ctx) {
    if (ctx.protocol !== 'anthropic') return
    const result = ctx.result
    if (!result) return
    const reply = ctx.reply

    if (result.kind === 'passthrough') {
      traceEgress(ctx, { kind: 'passthrough' }) // bytes piped upstream-to-client by anthropic:upstream
      return
    }

    if (result.kind === 'json') {
      if (result.status) reply.status(result.status)
      // A pre-serialised Buffer keeps the provider's content-type as is; Fastify appends
      // `; charset=utf-8` to application/json for an object payload.
      if (result.headers) reply.headers(result.headers)
      reply.send(result.headers?.['content-type'] ? Buffer.from(JSON.stringify(result.body)) : result.body)
      traceEgress(ctx, { kind: 'json', status: result.status ?? 200 })
      return
    }

    if (result.kind === 'block') {
      if (result.body === undefined) {
        traceEgress(ctx, { kind: 'block', encoding: 'sse', status: 200 })
        return
      }
      if (result.headers) reply.headers(result.headers)
      reply.status(result.status ?? 200).send(result.body)
      traceEgress(ctx, { kind: 'block', status: result.status ?? 200 })
      return
    }

    // result.kind === 'stream', raw SSE headers, NO hijack, NO CORS (anthropic.ts L261-265).
    const body = ctx.original as MessagesRequest
    if (result.headers) {
      // Provider headers go back as received: no Cache-Control / Connection of our own.
      for (const [k, v] of Object.entries(result.headers)) reply.raw.setHeader(k, v)
      if (!result.headers['content-type']) reply.raw.setHeader('Content-Type', 'text/event-stream')
    } else {
      reply.raw.setHeader('Content-Type', 'text/event-stream')
      reply.raw.setHeader('Cache-Control', 'no-cache')
      reply.raw.setHeader('Connection', 'keep-alive')
    }
    reply.raw.flushHeaders()
    let frames = 0
    let bytes = 0
    let failure: string | undefined
    try {
      const reasoning = reasoningToClient(ctx.router)
      const chunks = tapReasoningOnly(result.body as AsyncIterable<StreamChunk>, (r) => traceReasoningOnly(ctx, r, reasoning ? 'standard' : 'none'))
      for await (const line of openAIChunksToAnthropicSSE(chunks, `msg_${ctx.traceId}`, body.model, { reasoning })) {
        if (reply.raw.destroyed) break // client gone: stop reading, upstream is aborted (ROUT-809)
        reply.raw.write(line)
        frames++
        bytes += line.length
      }
    } catch (err: unknown) {
      // mid-stream error: nothing to write to the client, but the trace says so.
      failure = err instanceof Error ? err.message : String(err)
    }
    // An aborted stream is closed abnormally so the client sees an error, not a complete response.
    if (failure) reply.raw.destroy(); else reply.raw.end()
    traceEgress(ctx, { kind: 'stream', encoding: 'anthropic-sse', frames, bytes, ...(failure ? { error: failure } : {}) })
  },
}

export const anthropicTransportProcessors: Processor<ProxyContext>[] = [anthropicInject, anthropicUpstream, anthropicAttempt, anthropicEgress]
