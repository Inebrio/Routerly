import { randomUUID } from 'node:crypto'
import { redactErrorInPlace } from '../../../lib/redact-secrets.js'
import type { FastifyRequest, FastifyReply } from 'fastify'
import type { ChatCompletionRequest, ChatCompletionResponse, StreamChunk } from '@routerly/shared'
import type { Processor } from '../../../core/index.js'
import type { ProxyContext } from '../context.js'
import { getProxyPipeline } from '../run.js'
import { runCandidateLoop, laneFallbackOptions, takeAttemptFailure, describeAttemptFailure } from '../candidate-loop.js'
import { forwardToRouter } from '../../routing/orchestrate.js'
import { listEffectiveModels } from '../../provider/list-effective.js'
import { llmChat, llmStream, BudgetExceededError, upstreamResponseFromError } from '../execute.js'
import type { LLMCallContext } from '../execute.js'
import { resolveAttemptCallConfig } from '../../routing/call-config.js'
import { emitEvent } from '../../notifications/emitter.js'
import { forwardableRequestHeaders } from '../../provider/passthrough.js'
import { UPSTREAM_PASSTHROUGH_STATUS, upstreamErrorBody, upstreamErrorBodyFor, upstreamErrorText, retryAfterHeaders } from '../../../lib/protocol-errors.js'
import { rememberUpstreamError, forgetUpstreamError } from '../last-upstream-error.js'
import { createModerationFallback } from '../moderation-fallback.js'
import { traceEgress } from '../helpers.js'
import { streamOpenAIOAuthChunks, chunksToChatResponse, primeStream } from './openaiOAuthForward.js'
import { turnTaskId } from '../../routing/routingMemoryStore.js'
import { responsesToChatRequest, chatToResponsesObject, openAIChunksToResponsesSSE } from '../../provider/responses-compat.js'
import type { ResponsesRequest } from '../../provider/responses-compat.js'

/** Build the initial ProxyContext for an OpenAI request. protocol.decode is identity: request === original. */
export function buildOpenAIContext(req: FastifyRequest, reply: FastifyReply): ProxyContext {
  const body = req.body as ChatCompletionRequest
  const conversationId = (req.headers['x-routerly-conversation-id'] as string | undefined) || undefined
  const taskId = turnTaskId(req.router.id, req.token?.id, body)
  return {
    protocol: 'openai',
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
    request: body,
    stream: body.stream === true,
    passthrough: false,
  }
}

/**
 * Build the ProxyContext for a `/v1/responses` request. Same lane, same routing,
 * same processors: the Responses body is decoded to the canonical chat view here,
 * and `responsesApi` tells egress to encode the answer back.
 */
export function buildResponsesContext(req: FastifyRequest, reply: FastifyReply): ProxyContext {
  const body = req.body as ResponsesRequest
  const chat = responsesToChatRequest(body)
  const ctx = buildOpenAIContext(req, reply)
  ctx.original = body
  ctx.request = chat
  ctx.stream = chat.stream === true
  ctx.responsesApi = true
  const taskId = turnTaskId(ctx.routerId, ctx.token?.id, chat)
  if (taskId) ctx.taskId = taskId
  return ctx
}

// ─── upstream.prepare: merge guardrail request-injection (steering text) into the outgoing
// system message, reproducing the pre-refactor merge from routes/openai.ts verbatim ───
export const openaiInject: Processor<ProxyContext> = {
  id: 'openai:inject',
  phase: 'upstream.prepare',
  async run(ctx) {
    if (ctx.protocol !== 'openai') return
    if (ctx.result) return
    if (ctx.requestInjectionApplied) return // one-shot: don't re-merge on fallback candidate retries
    const injection = ctx.requestInjection
    if (!injection) return
    const body = ctx.request as { messages?: Array<{ role?: string; content?: unknown }> }
    const messages = body.messages
    if (!Array.isArray(messages)) return
    const sys = messages.find((m) => m?.role === 'system')
    if (sys) {
      if (typeof sys.content === 'string' && sys.content.trim()) sys.content = `${sys.content}\n\n${injection}`
      else if (Array.isArray(sys.content)) sys.content.push({ type: 'text', text: injection })
      else sys.content = injection
    } else {
      messages.unshift({ role: 'system', content: injection })
    }
    ctx.requestInjectionApplied = true
  },
}

// ─── upstream.execute: the provider call ONLY (mirrors the stream/non-stream provider-call
// blocks in routes/openai.ts; no fixed line numbers here, that file is being replaced by this
// pipeline and its lines keep moving) ───
export const openaiUpstream: Processor<ProxyContext> = {
  id: 'openai:upstream',
  phase: 'upstream.execute',
  async run(ctx) {
    if (ctx.protocol !== 'openai') return
    if (ctx.result) return
    const attempt = ctx.attempt
    if (!attempt) return
    const model = attempt.model
    const body = ctx.request
    const log = ctx.log
    const router = ctx.router
    log.debug({ modelId: model.id, provider: model.provider, routerId: router.id, stream: ctx.stream }, 'completion: candidate selected')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const endUserId = (body as any).user as string | undefined || undefined

    // Provider response headers of the call that answers (a failed candidate's are overwritten).
    let upstreamHeaders: Record<string, string> | undefined
    // Call configuration resolved for THIS candidate (re-evaluated on every fallback attempt).
    const callSettings = resolveAttemptCallConfig(ctx)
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
      ...(ctx.req?.experiment ? { experiment: ctx.req.experiment } : {}),
      ...(ctx.conversationId ? { sessionId: ctx.conversationId } : {}),
      ...(ctx.token?.tags ? { tags: ctx.token.tags } : {}),
      ...(ctx.orchestratorId ? { orchestratorId: ctx.orchestratorId } : {}),
      ...(ctx.routedBy ? { routedBy: ctx.routedBy } : {}),
      forwardHeaders: forwardableRequestHeaders(ctx.req?.headers ?? {}),
      clientGone: () => ctx.reply.raw.destroyed,
      onUpstreamHeaders: (h) => { upstreamHeaders = h },
      ...(callSettings ? { callSettings } : {}),
    }

    // ── openai-oauth: Codex Responses backend, mapped back to OpenAI chunks. ──
    if (model.provider === 'openai-oauth') {
      if (!ctx.stream) {
        // The backend only streams; collapse it so a non-streaming client still works.
        try {
          const chunks = streamOpenAIOAuthChunks(body as Record<string, unknown>, model, log, {
            traceId: ctx.traceId,
            routerId: router.id,
            ...(router.pii ? { pii: router.pii } : {}),
            ...(ctx.token ? { tokenId: ctx.token.id } : {}),
          ...(ctx.emit ? { emit: ctx.emit } : {}),
          ...(callSettings ? { callSettings } : {}),
          ...(ctx.routedBy ? { routedBy: ctx.routedBy } : {}),
          ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
          })
          ctx.result = { kind: 'json', body: await chunksToChatResponse(chunks, model.id) }
        } catch (err) {
          log.warn({ err: redactErrorInPlace(err, [model.apiKey]), modelId: model.id }, 'openai-oauth call failed, trying next candidate')
          ctx.attemptError = err
          const attemptResponse = upstreamResponseFromError(err)
          if (attemptResponse !== undefined) ctx.attemptResponse = attemptResponse
        }
        return
      }
      // Egress frames the chunks (typed events or OpenAI SSE). Priming surfaces a failure
      // before the first chunk, so the next candidate / the router error applies instead
      // of a 200 with an empty stream.
      try {
        const chunks = streamOpenAIOAuthChunks(body as Record<string, unknown>, model, log, {
          traceId: ctx.traceId,
          routerId: router.id,
          clientGone: () => ctx.reply.raw.destroyed,
          ...(router.pii ? { pii: router.pii } : {}),
          ...(ctx.token ? { tokenId: ctx.token.id } : {}),
          ...(ctx.emit ? { emit: ctx.emit } : {}),
          ...(callSettings ? { callSettings } : {}),
          ...(ctx.routedBy ? { routedBy: ctx.routedBy } : {}),
          ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
        })
        ctx.result = { kind: 'stream', body: await primeStream(chunks) }
      } catch (err) {
        log.warn({ err: redactErrorInPlace(err, [model.apiKey]), modelId: model.id }, 'openai-oauth call failed, trying next candidate')
        ctx.attemptError = err
        const attemptResponse = upstreamResponseFromError(err)
        if (attemptResponse !== undefined) ctx.attemptResponse = attemptResponse
      }
      return
    }

    if (ctx.stream) {
      try {
        const streamResult = await llmStream(body, model, cctx, { injectUsage: false })
        ctx.result = { kind: 'stream', body: streamResult.chunks, ...(upstreamHeaders ? { headers: upstreamHeaders } : {}) }
      } catch (err: unknown) {
        if (!(err instanceof BudgetExceededError)) {
          log.warn({ err: redactErrorInPlace(err, [model.apiKey]), modelId: model.id }, 'Stream failed before first chunk, trying next candidate')
          // Task 7: stash for the routing.execute attempt loop to classify + record at the
          // connection-level resilience key (never for BudgetExceededError, a local skip).
          ctx.attemptError = err
          const attemptResponse = upstreamResponseFromError(err)
          if (attemptResponse !== undefined) ctx.attemptResponse = attemptResponse
        }
        // leave ctx.result unset -> openai:attempt advances to the next candidate
      }
      return
    }

    try {
      const response = await llmChat(body, model, cctx)
      log.info(
        {
          modelId: model.id,
          inputTokens: response.usage?.prompt_tokens,
          outputTokens: response.usage?.completion_tokens,
          finishReason: response.choices?.[0]?.finish_reason,
        },
        'completion: response',
      )
      ctx.result = { kind: 'json', body: response, ...(upstreamHeaders ? { headers: upstreamHeaders } : {}) }
    } catch (err: unknown) {
      if (!(err instanceof BudgetExceededError)) {
        log.warn({ err: redactErrorInPlace(err, [model.apiKey]), modelId: model.id }, 'Model failed, trying next candidate')
        ctx.attemptError = err
        const attemptResponse = upstreamResponseFromError(err)
        if (attemptResponse !== undefined) ctx.attemptResponse = attemptResponse
      }
      // leave ctx.result unset -> openai:attempt advances
    }
  },
}

// ─── routing.execute: candidate fallback loop + fallback/no_candidates events ─────
// (openai.ts L278-284/316-319/415-422 streaming; L448-454/535-536/548-549 non-stream)
export const openaiAttempt: Processor<ProxyContext> = {
  id: 'openai:attempt',
  phase: 'routing.execute',
  async run(ctx) {
    if (ctx.protocol !== 'openai') return
    if (ctx.result) return // request already blocked upstream (guardrail / budget, Plan 5)
    const pipeline = getProxyPipeline()
    const router = ctx.router
    const log = ctx.log

    // Orchestrator: no models of its own — resolve via its candidate Routers instead of the
    // plain-Router model loop below (RTR-02).
    if (router.kind === 'orchestrator') {
      await forwardToRouter(router, ctx, pipeline)
      return
    }

    // execution: only route to models on enabled connections
    const allModels = await listEffectiveModels()

    let primaryModelId: string | undefined
    let primaryFailed = false
    // Last deterministic upstream 4xx (bad request, invalid key, forbidden): when no candidate succeeds it is
    // returned as-is (status + body) instead of a generic 503, like a direct provider call.
    let clientError: { status: number; body: unknown; headers?: Record<string, string> } | undefined
    let lastFailure: string | undefined
    const moderation = createModerationFallback(ctx, 'openai')

    await runCandidateLoop(ctx.candidates ?? [], async (candidate) => {
      const model = allModels.find((m) => m.id === candidate.model)
      if (!model) return false
      if (moderation.skip(model)) return false
      if (!primaryModelId) primaryModelId = model.id
      ctx.attempt = { model, candidate }

      await pipeline.runPhase('upstream.prepare', ctx) // Plan 5 budget: per-candidate isAllowed
      if (ctx.result) return true                       // budget block short-circuits
      if (ctx.skipAttempt) { ctx.skipAttempt = undefined; return false } // compactor.apply: the request does not fit this model
      await pipeline.runPhase('upstream.execute', ctx)  // openai:upstream sets ctx.result on success

      if (ctx.result && await moderation.inspect(model)) {
        if (model.id === primaryModelId) primaryFailed = true
        return false
      }
      if (ctx.result) {
        forgetUpstreamError(router.id)
        moderation.onSuccess(model)
        if (primaryFailed && model.id !== primaryModelId) {
          void emitEvent('routing.fallback_used', 'info', { routerId: router.id, primaryModelId, fallbackModelId: model.id, traceId: ctx.traceId }, { routerId: router.id, log })
        }
        return true
      }
      // The fault (if any) was already recorded once by handleProviderResult inside
      // llmChat/llmStream — the single authoritative recorder. The loop only advances to the next
      // candidate here; clearing the stash keeps it from leaking into the next iteration.
      const ar = ctx.attemptResponse
      if (ar && ar.status !== undefined && UPSTREAM_PASSTHROUGH_STATUS.includes(ar.status)) {
        const headers = ar.status === 429 ? retryAfterHeaders(ar.headers) : undefined
        clientError = { status: ar.status, body: upstreamErrorBodyFor('openai', model, ar.status, ar.body), ...(headers ? { headers } : {}) }
        rememberUpstreamError(router.id, ar.status, ar.body, headers)
      } else if (ar && ar.status !== undefined) lastFailure = upstreamErrorText(ar.status, ar.body)
      if (moderation.onFailure(model)) return true
      if (model.id === primaryModelId) primaryFailed = true
      if (ar?.status === undefined) lastFailure = describeAttemptFailure(ctx) ?? lastFailure // con stato HTTP resta il testo del provider (ROUT-662)
      return takeAttemptFailure(ctx)
    }, () => {
      // All candidates exhausted.
      void emitEvent('routing.no_candidates', 'critical', { routerId: router.id, requestedModel: ctx.request.model ?? null, traceId: ctx.traceId }, { routerId: router.id, log })
      // Nothing was written to the client yet (candidates fail before the first chunk), so the
      // streaming and non-streaming requests get the same HTTP error.
      if (ctx.stream) ctx.emit?.({ panel: 'response', message: 'model:error', details: { error: 'All candidates unavailable or budget-exhausted' } })
      const refused = moderation.exhausted()
      if (refused) {
        ctx.result = refused
      } else if (clientError) {
        ctx.result = { kind: 'block', status: clientError.status, body: clientError.body, ...(clientError.headers ? { headers: clientError.headers } : {}) }
      } else {
        ctx.result = { kind: 'block', status: 503, body: { error: { message: `All candidate models failed or are budget-exhausted.${lastFailure ? ` Last failure: ${lastFailure}.` : ''}`, type: 'server_error' } } }
      }
    }, laneFallbackOptions(ctx))
  },
}

// ─── egress: the byte-sensitive writer (openai.ts L229-249 headers, L338-412 pump, L539/549 send) ──
export const openaiEgress: Processor<ProxyContext> = {
  id: 'openai:egress',
  phase: 'egress',
  async run(ctx) {
    if (ctx.protocol !== 'openai') return
    const result = ctx.result
    if (!result) return
    const reply = ctx.reply

    if (result.kind === 'passthrough') {
      traceEgress(ctx, { kind: 'passthrough' }) // bytes piped upstream-to-client by openai:upstream
      return
    }

    if (result.kind === 'json') {
      if (result.status) reply.code(result.status)
      const forwarded = result.headers
      if (forwarded) reply.headers(result.headers!)
      // A pre-serialised Buffer keeps the provider's content-type as is; Fastify appends
      // `; charset=utf-8` to application/json for an object or string payload.
      const payload = ctx.responsesApi
        ? chatToResponsesObject(result.body as ChatCompletionResponse, ctx.request.model ?? '', ctx.traceId, ctx.original as ResponsesRequest)
        : result.body
      reply.send(forwarded && result.headers!['content-type'] ? Buffer.from(JSON.stringify(payload)) : payload)
      traceEgress(ctx, { kind: 'json', status: result.status ?? 200, ...(ctx.responsesApi ? { encoding: 'responses' } : {}) })
      return
    }

    if (result.kind === 'block') {
      if (result.body === undefined) {
        traceEgress(ctx, { kind: 'block', encoding: 'sse', status: 200 }) // a streaming block already wrote its own bytes
        return
      }
      if (result.headers) reply.headers(result.headers)
      reply.code(result.status ?? 200).send(result.body)
      traceEgress(ctx, { kind: 'block', status: result.status ?? 200 })
      return
    }

    // result.kind === 'stream'
    reply.hijack()
    const origin = ctx.req.headers.origin
    if (origin) {
      reply.raw.setHeader('Access-Control-Allow-Origin', origin)
      reply.raw.setHeader('Access-Control-Allow-Credentials', 'true')
    }
    if (result.headers) {
      // Provider headers go back as received: no Cache-Control / Connection of our own,
      // and the provider's content-type (charset included) is kept.
      for (const [k, v] of Object.entries(result.headers)) reply.raw.setHeader(k, v)
      if (!result.headers['content-type']) reply.raw.setHeader('Content-Type', 'text/event-stream')
    } else {
      reply.raw.setHeader('Content-Type', 'text/event-stream')
      reply.raw.setHeader('Cache-Control', 'no-cache')
      reply.raw.setHeader('Connection', 'keep-alive')
    }
    reply.raw.flushHeaders()

    // The stream carries provider bytes only. Trace entries reach the caller on the
    // management side channel (GET /api/traces/stream), never in this stream.

    // Counted as written, not as produced: a stream that dies mid-flight reports
    // how much of it the client actually got.
    let frames = 0
    let bytes = 0
    let failure: string | undefined

    if (ctx.responsesApi) {
      // Typed event stream: every frame is `event:`-named and the sequence ends on
      // response.completed, with no `[DONE]` sentinel.
      try {
        const events = openAIChunksToResponsesSSE(
          result.body as AsyncIterable<StreamChunk>, ctx.traceId, ctx.request.model ?? '', ctx.original as ResponsesRequest,
        )
        for await (const line of events) {
          if (reply.raw.destroyed) break // client gone: stop reading, upstream is aborted (ROUT-809)
          reply.raw.write(line)
          frames++
          bytes += line.length
        }
      } catch (err: unknown) {
        ctx.log.error({ err }, 'Streaming error mid-stream')
        failure = err instanceof Error ? err.message : String(err)
      }
      // An aborted stream is closed abnormally so the client sees an error, not a complete response.
      if (failure) reply.raw.destroy(); else reply.raw.end()
      traceEgress(ctx, { kind: 'stream', encoding: 'responses', frames, bytes, ...(failure ? { error: failure } : {}) })
      return
    }

    try {
      for await (const chunk of result.body as AsyncIterable<unknown>) {
        if (reply.raw.destroyed) break // client gone: stop reading, upstream is aborted (ROUT-809)
        const line = `data: ${JSON.stringify(chunk)}\n\n`
        reply.raw.write(line)
        frames++
        bytes += line.length
      }
    } catch (err: unknown) {
      ctx.log.error({ err }, 'Streaming error mid-stream')
      failure = err instanceof Error ? err.message : String(err)
    }
    if (failure) {
      // No [DONE]: close abnormally so the client can tell the stream was cut.
      reply.raw.destroy()
    } else {
      reply.raw.write('data: [DONE]\n\n')
      reply.raw.end()
    }
    traceEgress(ctx, { kind: 'stream', encoding: 'sse', frames, bytes, ...(failure ? { error: failure } : {}) })
  },
}

export const openaiTransportProcessors: Processor<ProxyContext>[] = [openaiInject, openaiUpstream, openaiAttempt, openaiEgress]
