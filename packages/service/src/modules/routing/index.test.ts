import { describe, it, expect, vi } from 'vitest'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../core/index.js'
import { ROUTER, PROXY_PIPELINE, RESILIENCE_STORE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import type { ResilienceStore } from '@routerly/shared'

const routeRequestMock = vi.fn()
vi.mock('./router.js', () => ({
  routeRequest: (...args: unknown[]) => routeRequestMock(...args),
}))

const { routeRequest } = await import('./router.js')
const { routingModule } = await import('./index.js')
const { runProxy } = await import('../reverse-proxy/run.js')
const { rememberUpstreamError, forgetUpstreamError } = await import('../reverse-proxy/last-upstream-error.js')
const { ProviderLimitPausedError } = await import('../resilience/provider-pause.js')
const { RoutingExhaustedError } = await import('./exhausted.js')

function harness() {
  const container = new ServiceContainer()
  const events = new EventBus()
  const pipeline = new ProcessorRegistry<ProxyContext>()
  container.register(PROXY_PIPELINE, pipeline)
  return { container, events, pipeline }
}

function baseCtx(overrides: Partial<ProxyContext> = {}): ProxyContext {
  return {
    protocol: 'openai',
    req: {} as any,
    reply: {} as any,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
    router: { id: 'p1', policies: [] } as any,
    routerId: 'p1',
    traceId: 't1',
    emit: vi.fn(),
    original: { model: 'gpt', messages: [] },
    request: { model: 'gpt', messages: [{ role: 'user', content: 'hi' }] } as any,
    stream: false,
    passthrough: false,
    ...overrides,
  } as ProxyContext
}

describe('routing module', () => {
  it('registers ROUTER with the real routeRequest', async () => {
    const { container, events, pipeline } = harness()
    await routingModule.register({ container, events })
    expect(container.resolve(ROUTER).routeRequest).toBe(routeRequest)
    void pipeline
  })

  it('contributes routing.prepare and routing.memory to the routing.prepare phase', async () => {
    const { container, events, pipeline } = harness()
    await routingModule.register({ container, events })
    const ids = pipeline.orderedFor('routing.prepare').map((p) => p.id)
    expect(ids).toEqual(['routing.prepare', 'routing.memory'])
  })

  describe('routing.prepare processor', () => {
    it('skips routing entirely when ctx.result is already set', async () => {
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx({ result: { kind: 'json', body: {} } })
      await proc.run(ctx)
      expect(routeRequestMock).not.toHaveBeenCalled()
    })

    it('passes undefined as the resilience store when RESILIENCE_STORE is not registered (optional-safe)', async () => {
      // Also invokes the emit callback routeRequest received: it is ctx.emit, installed by trace.ingress.
      routeRequestMock.mockImplementation(async (...args: unknown[]) => {
        const emit = args[3] as (entry: unknown) => void
        emit({ panel: 'router-request', message: 'router:intake', details: {} })
        return { models: [{ model: 'm1', weight: 1 }], trace: [] }
      })
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx()
      await proc.run(ctx)
      expect(routeRequestMock).toHaveBeenCalledWith(
        ctx.request, ctx.router, ctx.log, expect.any(Function), ctx.token, ctx.traceId, ctx.conversationId, undefined, undefined, undefined,
      )
      expect(ctx.candidates).toEqual([{ model: 'm1', weight: 1 }])
    })

    it('resolves and forwards the container-registered resilience store as the 8th argument (privacy extra is the 9th)', async () => {
      routeRequestMock.mockResolvedValue({ models: [{ model: 'm1', weight: 1 }], trace: [] })
      const fakeStore = { isAvailable: vi.fn() } as unknown as ResilienceStore
      const { container, events, pipeline } = harness()
      container.register(RESILIENCE_STORE, fakeStore)
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx()
      await proc.run(ctx)
      expect(routeRequestMock).toHaveBeenCalledWith(
        ctx.request, ctx.router, ctx.log, expect.any(Function), ctx.token, ctx.traceId, ctx.conversationId, fakeStore, undefined, undefined,
      )
    })
  })

  describe('refusals after costlier models were left out (ROUT-1067)', () => {
    it.each([
      ['openai', 'all_models_limits_exceeded: costlier_excluded', 429, { error: { message: 'Usage limit exceeded for every model of this router that costs no more than the requested model.', type: 'insufficient_quota' } }],
      ['anthropic', 'all_models_excluded_by_policies: costlier_excluded', 503, { type: 'error', error: { type: 'api_error', message: 'No model of this router that costs no more than the requested model can serve this request.' } }],
      ['openai', 'no_models_available: costlier_excluded', 503, { error: { message: 'No model of this router that costs no more than the requested model can serve this request.', type: 'server_error' } }],
    ] as const)('%s %s keeps its status and shape and says why', async (protocol, error, status, body) => {
      routeRequestMock.mockRejectedValue(new Error(error))
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx({ protocol, router: { id: 'p-guard', policies: [] } as any })
      await proc.run(ctx)
      expect(ctx.result).toEqual({ kind: 'block', status, body, ...(status === 503 ? { headers: { 'x-should-retry': 'false' } } : {}) })
    })
  })

  describe('every model paused by a declared provider limit (ROUT-1089)', () => {
    const until = Date.now() + 120_000
    const paused = [{ modelId: 'max/opus', connection: 'Claude Max', until, window: 'unified-7d', origin: 'provider' as const }]
    it.each(['openai', 'anthropic'] as const)('answers 429 for %s with retry-after, the connection and the ISO reset, and records the code', async (protocol) => {
      routeRequestMock.mockRejectedValue(new ProviderLimitPausedError(paused))
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx({ protocol })
      await proc.run(ctx)
      const result = ctx.result as { status: number; body: any; headers: Record<string, string> }
      expect(result.status).toBe(429)
      expect(Number(result.headers['retry-after'])).toBeGreaterThanOrEqual(119)
      const message = result.body.error.message as string
      expect(message).toContain('"Claude Max"')
      expect(message).toContain(new Date(until).toISOString().replace(/\.\d{3}Z$/, 'Z'))
      expect(message).not.toContain('Usage limit exceeded')
      if (protocol === 'anthropic') expect(result.body).toMatchObject({ type: 'error', error: { type: 'rate_limit_error' } })
      else expect(result.body.error).toMatchObject({ type: 'rate_limit_error', code: 'provider_limit_paused' })
      expect(ctx.noModelsError).toBe('provider_limit_paused')
      expect(ctx.noModelsStatus).toBe(429)
    })
  })

  describe('limits exhausted on a non-passthrough router', () => {
    it.each([
      ['openai', { error: { message: 'Usage limit exceeded for every model of this router.', type: 'insufficient_quota' } }],
      ['anthropic', { type: 'error', error: { type: 'rate_limit_error', message: 'Usage limit exceeded for every model of this router.' } }],
    ] as const)('returns a 429 block for %s', async (protocol, body) => {
      routeRequestMock.mockRejectedValue(new Error('all_models_limits_exceeded'))
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx({ protocol })
      await proc.run(ctx)
      expect(ctx.result).toEqual({ kind: 'block', status: 429, body })
    })

    it.each([
      ['openai', { error: { message: 'No model of this router can serve this request: 2 excluded by the policy context.', type: 'server_error' } }],
      ['anthropic', { type: 'error', error: { type: 'api_error', message: 'No model of this router can serve this request: 2 excluded by the policy context.' } }],
    ] as const)('returns a 503 the client must not retry for %s when every model is excluded by deterministic policies', async (protocol, body) => {
      routeRequestMock.mockRejectedValue(new RoutingExhaustedError('all_models_excluded_by_policies', [], { a: ['context'], b: ['context'] }, []))
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx({ protocol })
      await proc.run(ctx)
      expect(ctx.result).toEqual({ kind: 'block', status: 503, body, headers: { 'x-should-retry': 'false' } })
      expect(ctx.noModelsError).toBe('all_models_excluded_by_policies')
      expect(ctx.noModelsStatus).toBe(503)
    })

    it('returns the remembered upstream 401 when a lockout took part', async () => {
      routeRequestMock.mockRejectedValue(new RoutingExhaustedError('all_models_excluded_by_policies', [{ modelId: 'a', level: 'connection', reason: 'lockout', until: Date.now() + 60_000 }], { b: ['context'] }, []))
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx({ protocol: 'anthropic' })
      rememberUpstreamError(ctx.router.id, 401, { error: { message: 'Incorrect API key' } })
      await proc.run(ctx)
      expect(ctx.result).toEqual({ kind: 'block', status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'Incorrect API key' } } })
      forgetUpstreamError(ctx.router.id)
    })

    it.each(['openai', 'anthropic'] as const)('a cooldown among the exclusions gives %s a 429 with Retry-After and the cause (ROUT-1001)', async (protocol) => {
      const until = Date.now() + 90_000
      routeRequestMock.mockRejectedValue(new RoutingExhaustedError('all_models_excluded_by_policies',
        [{ modelId: 'anthropic/opus', level: 'connection', reason: 'cooldown', until }],
        { a: ['health', 'context'], b: ['capability'], c: ['context'], d: ['context'] }, []))
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx({ protocol })
      await proc.run(ctx)
      const result = ctx.result as { status: number; body: any; headers: Record<string, string> }
      expect(result.status).toBe(429)
      expect(Number(result.headers['retry-after'])).toBeGreaterThanOrEqual(89)
      expect(Number(result.headers['retry-after'])).toBeLessThanOrEqual(90)
      expect(result.headers['x-should-retry']).toBeUndefined()
      expect(result.body.error.message).toBe('No model of this router is currently available: 1 in cooldown, 4 excluded by the policies capability, context, health.')
      expect(result.body.error.type).toBe('rate_limit_error')
      expect(ctx.noModelsStatus).toBe(429)
    })

    it('a rate-limit exclusion that ends gives a 429 with Retry-After to its end (ROUT-1001)', async () => {
      routeRequestMock.mockRejectedValue(new RoutingExhaustedError('all_models_excluded_by_policies', [], { a: ['rate-limit'] }, [Date.now() + 20_000]))
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx({ protocol: 'openai' })
      await proc.run(ctx)
      const result = ctx.result as { status: number; body: any; headers: Record<string, string> }
      expect(result.status).toBe(429)
      expect(Number(result.headers['retry-after'])).toBeGreaterThanOrEqual(19)
      expect(result.body.error.message).toBe('No model of this router is currently available: 1 excluded by the policy rate-limit.')
    })

    it.each([400, 413, 422, 429])('never returns a remembered %s of another request in place of the routing answer (ROUT-1001)', async (status) => {
      routeRequestMock.mockRejectedValue(new RoutingExhaustedError('all_models_excluded_by_policies', [{ modelId: 'a', level: 'connection', reason: 'lockout', until: Date.now() + 60_000 }], { b: ['context'] }, []))
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx({ protocol: 'anthropic' })
      rememberUpstreamError(ctx.router.id, status, { error: { message: 'tools: invalid schema' } })
      await proc.run(ctx)
      expect((ctx.result as { status: number }).status).toBe(503)
      forgetUpstreamError(ctx.router.id)
    })

    it('without a lockout a remembered 401 is not returned (ROUT-1001)', async () => {
      routeRequestMock.mockRejectedValue(new RoutingExhaustedError('all_models_excluded_by_policies', [], { b: ['context'] }, []))
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx({ protocol: 'anthropic' })
      rememberUpstreamError(ctx.router.id, 401, { error: { message: 'Incorrect API key' } })
      await proc.run(ctx)
      expect((ctx.result as { status: number }).status).toBe(503)
      forgetUpstreamError(ctx.router.id)
    })

    it.each([
      ['openai', { error: { message: 'This router has only embedding models: add a chat model to serve chat requests.', type: 'server_error' } }],
      ['anthropic', { type: 'error', error: { type: 'api_error', message: 'This router has only embedding models: add a chat model to serve chat requests.' } }],
    ] as const)('returns a clear 503 when the router has only embedding models (%s, ROUT-834)', async (protocol, body) => {
      routeRequestMock.mockRejectedValue(new Error('no_models_available: router has only embedding models (emb); add a chat model to serve chat requests'))
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx({ protocol })
      await proc.run(ctx)
      expect(ctx.result).toEqual({ kind: 'block', status: 503, body, headers: { 'x-should-retry': 'false' } })
    })

    it.each([
      ['openai', { error: { message: 'No model of this router can serve this request.', type: 'server_error' } }],
      ['anthropic', { type: 'error', error: { type: 'api_error', message: 'No model of this router can serve this request.' } }],
    ] as const)('returns a provider-shaped 503 when the router has no models (%s)', async (protocol, body) => {
      routeRequestMock.mockRejectedValue(new Error('no_models_available: router has no resolvable models'))
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx({ protocol })
      await proc.run(ctx)
      expect(ctx.result).toEqual({ kind: 'block', status: 503, body, headers: { 'x-should-retry': 'false' } })
      expect(ctx.noModelsError).toBe('no_models_available')
    })

    it.each([
      ['openai', { error: { message: 'The model `openai/no-such-model` is not available on this router.', type: 'invalid_request_error', code: 'model_not_found' } }],
      ['anthropic', { type: 'error', error: { type: 'not_found_error', message: 'The model `openai/no-such-model` is not available on this router.' } }],
    ] as const)('returns a provider-shaped 404 for a model the router does not serve (%s, model-preference required)', async (protocol, body) => {
      routeRequestMock.mockRejectedValue(new Error('model_not_available: openai/no-such-model'))
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      const ctx = baseCtx({ protocol, request: { model: 'openai/no-such-model', messages: [] } as any })
      await proc.run(ctx)
      expect(ctx.result).toEqual({ kind: 'block', status: 404, body })
    })

    it('rethrows other routing errors', async () => {
      routeRequestMock.mockRejectedValue(new Error('boom'))
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
      await expect(proc.run(baseCtx())).rejects.toThrow('boom')
    })
  })

  describe('conversation cache (ROUT-1108)', () => {
    it('reads the conversation as the client sent it: history rewritten in request.preprocess does not lose it', async () => {
      const { settleConversationTurn, resetConversationCache } = await import('./conversationCache.js')
      resetConversationCache()
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const ingress = pipeline.orderedFor('ingress')
      const prepared = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.memory')!
      /** One request through ingress, an optimizer that rewrites the first input, and the routing memory step. */
      const turn = async (messages: unknown[], rewritten: string) => {
        const request: any = { model: 'x', messages }
        const ctx = baseCtx({ router: { id: 'r1108', policies: [] } as any, request, original: request })
        for (const p of ingress) await p.run(ctx)
        request.messages = [{ role: 'user', content: rewritten }, ...request.messages.slice(1)]
        await prepared.run(ctx)
        return ctx.conversationTurn
      }
      const one = await turn([{ role: 'user', content: 'q-1108' }], 'q-1108 squeezed once')
      settleConversationTurn(one!, { model: 'm1', cacheTokens: 100, compacted: false })
      const two = await turn([{ role: 'user', content: 'q-1108' }, { role: 'assistant', content: 'a' }, { role: 'user', content: 'next' }], 'q-1108 squeezed differently')
      expect(two!.prior).toEqual({ model: 'm1', contextTokens: 100 })
      resetConversationCache()
    })
  })

  describe('routing.memory processor', () => {
    it('remembers the model that answered each round of a turn, on both lanes (ROUT-764, ROUT-1030, ROUT-1074)', async () => {
      const { recallToolLoopModel } = await import('./routingMemoryStore.js')
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const ingress = pipeline.orderedFor('ingress').find((p) => p.id === 'routing.tool-loop.ingress')!
      const post = pipeline.orderedFor('response.postprocess').find((p) => p.id === 'routing.tool-loop.memory')!
      const served = (model: string, ctx: ProxyContext) => { ctx.attempt = { model: { id: model } as any, candidate: { model, weight: 1 } as any }; ctx.result = { kind: 'json' } as any }
      const first: any = { model: 'x', messages: [{ role: 'user', content: 'q-764' }] }
      const router: any = { id: 'r764', policies: [], keepModelInToolLoop: true }
      const round1 = baseCtx({ protocol: 'anthropic', router, request: first, original: first })
      await ingress.run(round1)
      served('m1', round1)
      await post.run(round1)
      expect(await recallToolLoopModel('r764', undefined, first as any)).toBe('m1')

      // Round 2 on the OpenAI lane; the request is rewritten (PII, optimizers) after ingress: the key holds.
      const cont: any = { model: 'x', messages: [...first.messages, { role: 'assistant', content: null, tool_calls: [] }, { role: 'tool', content: 'r', tool_call_id: 't' }] }
      const round2 = baseCtx({ router, request: cont, original: cont })
      await ingress.run(round2)
      round2.request = { ...cont, messages: [{ role: 'user', content: 'q-redacted' }, ...cont.messages.slice(1)] } as any
      served('m2', round2)
      await post.run(round2)
      expect(await recallToolLoopModel('r764', undefined, cont as any)).toBe('m2')
    })

    it('fixedEffortPerTask with keepModelInToolLoop off: a served round remembers the decided effort, a failed one nothing (ROUT-1132)', async () => {
      const { recallToolLoopRound, toolLoopState } = await import('./routingMemoryStore.js')
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const ingress = pipeline.orderedFor('ingress').find((p) => p.id === 'routing.tool-loop.ingress')!
      const post = pipeline.orderedFor('response.postprocess').find((p) => p.id === 'routing.tool-loop.memory')!
      const router: any = { id: 'r1132', policies: [] }
      const decision = (clientValues: Record<string, string>): any => ({
        tier: 'low', source: 'router', desired: { effort: 'low', maxOutputTokens: 300 }, effortReason: 'first_round',
        config: { enabled: true, fixedEffortPerTask: true, policies: [{ type: 'tokens', enabled: true }], clientValues, tiers: { low: { effort: 'low' } } },
        signals: {}, thresholds: {},
      })
      const model: any = { id: 'm1', capabilities: { reasoningEffort: true } }
      const round = async (text: string, result: any, original: any = {}, clientValues: Record<string, string> = { effort: 'override' }) => {
        const body: any = { model: 'x', messages: [{ role: 'user', content: text }], ...original }
        const ctx = baseCtx({ router, request: body, original: body, callDecision: decision(clientValues) })
        await ingress.run(ctx)
        ctx.attempt = { model, candidate: {} as any }
        ctx.result = result
        await post.run(ctx)
        return toolLoopState(body, router.id, undefined).key
      }
      // Served: the decided effort is the task's; no model is pinned with keepModelInToolLoop off.
      const served = await recallToolLoopRound(await round('q-1132-ok', { kind: 'json' }))
      expect(served).toMatchObject({ effort: 'low' })
      expect(served?.model).toBeUndefined()
      // Every candidate failed: the round ends in a block and nothing is remembered.
      expect(await recallToolLoopRound(await round('q-1132-fail', { kind: 'block', status: 503, body: {} }))).toBeUndefined()
      // The client sent its own effort and the settings keep it: the client's passes, the task remembers the router's decision.
      expect(await recallToolLoopRound(await round('q-1132-kept', { kind: 'json' }, { reasoning_effort: 'high' }, { effort: 'keep' }))).toMatchObject({ effort: 'low' })
      // Served by a fallback model that takes no effort (skipped as unsupported): the task keeps the decided effort.
      model.capabilities = { reasoningEffort: false }
      expect(await recallToolLoopRound(await round('q-1132-fallback', { kind: 'json' }))).toMatchObject({ effort: 'low' })
      model.capabilities = { reasoningEffort: true }
      // With override, the decided effort is remembered even if the client sent another one.
      expect(await recallToolLoopRound(await round('q-1132-over', { kind: 'json' }, { reasoning_effort: 'high' }))).toMatchObject({ effort: 'low' })
    })

    it('a pinned round that fails on its budget is traced with the cause and keeps the remembered model (ROUT-1074)', async () => {
      const { recallToolLoopModel } = await import('./routingMemoryStore.js')
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      routeRequestMock.mockResolvedValue({ models: [{ model: 'm1', weight: 1 }], trace: [], pinnedModel: 'm1' })
      const ingress = pipeline.orderedFor('ingress').find((p) => p.id === 'routing.tool-loop.ingress')!
      const post = pipeline.orderedFor('response.postprocess').find((p) => p.id === 'routing.tool-loop.memory')!
      const body: any = { model: 'x', messages: [{ role: 'user', content: 'q-budget' }] }
      const router: any = { id: 'rbudget', policies: [], keepModelInToolLoop: true }
      const first = baseCtx({ router, request: body, original: body })
      await ingress.run(first)
      first.attempt = { model: { id: 'm1' } as any, candidate: {} as any }
      first.result = { kind: 'json' } as any
      await post.run(first)

      const cont: any = { model: 'x', messages: [...body.messages, { role: 'assistant', content: null, tool_calls: [] }, { role: 'tool', content: 'r', tool_call_id: 't' }] }
      const round2 = baseCtx({ router, request: cont, original: cont, toolLoopPinned: 'm1' } as any)
      await ingress.run(round2)
      round2.attempt = { model: { id: 'm1' } as any, candidate: {} as any }
      round2.result = { kind: 'block', status: 429, body: {} } as any
      round2.blockedBy = 'budget'
      await runProxy(pipeline, round2)
      expect(round2.emit).toHaveBeenCalledWith(expect.objectContaining({ message: 'router:tool-loop', details: { note: 'pinned_failed', pinned: 'm1', reason: 'budget', task: expect.stringMatching(/^[0-9a-f]{12}$/) } }))
      expect(await recallToolLoopModel('rbudget', undefined, cont as any)).toBe('m1')
    })

    it('a pinned round whose guardrail judge is over budget is no failure of the model, and keeps the remembered one (RLY-739)', async () => {
      const { recallToolLoopModel } = await import('./routingMemoryStore.js')
      const { applyJudgeBudget } = await import('../guardrails/budget-answer.js')
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      routeRequestMock.mockResolvedValue({ models: [{ model: 'm1', weight: 1 }], trace: [], pinnedModel: 'm1' })
      const ingress = pipeline.orderedFor('ingress').find((p) => p.id === 'routing.tool-loop.ingress')!
      const post = pipeline.orderedFor('response.postprocess').find((p) => p.id === 'routing.tool-loop.memory')!
      const body: any = { model: 'x', messages: [{ role: 'user', content: 'q-judge' }] }
      const router: any = { id: 'rjudge', policies: [], keepModelInToolLoop: true }
      const first = baseCtx({ router, request: body, original: body })
      await ingress.run(first)
      first.attempt = { model: { id: 'm1' } as any, candidate: {} as any }
      first.result = { kind: 'json' } as any
      await post.run(first)

      const cont: any = { model: 'x', messages: [...body.messages, { role: 'assistant', content: null, tool_calls: [] }, { role: 'tool', content: 'r', tool_call_id: 't' }] }
      const round2 = baseCtx({ router, request: cont, original: cont, toolLoopPinned: 'm1' } as any)
      await ingress.run(round2)
      round2.attempt = { model: { id: 'm1' } as any, candidate: {} as any }
      round2.result = { kind: 'json' } as any
      // The model answered; the response rule's judge is the one over its limit.
      pipeline.contribute({ id: 'fake.guardrail', phase: 'response.postprocess', before: ['routing.tool-loop.memory'], run(ctx) { applyJudgeBudget(ctx, 'response', true) } })
      await runProxy(pipeline, round2)
      expect(vi.mocked(round2.emit!).mock.calls.map((c) => c[0]).filter((e) => e.message === 'router:tool-loop' && (e.details as any).note === 'pinned_failed')).toEqual([])
      expect(await recallToolLoopModel('rjudge', undefined, cont as any)).toBe('m1')
    })

    it.each([
      ['every candidate failed', undefined, 1],
      ['a guardrail blocked the answer', 'guardrail', 0],
    ])('through the whole pipeline, a pinned round where %s is traced as a failure only when the model failed (ROUT-1075)', async (_name, blockedBy, count) => {
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      routeRequestMock.mockResolvedValue({ models: [{ model: 'm1', weight: 1 }], trace: [], pinnedModel: 'm1' })
      // The lanes end a round no model answered with a block, which skips response.postprocess.
      pipeline.contribute({ id: 'fake.upstream', phase: 'upstream.execute', run(ctx) {
        ctx.result = { kind: 'block', status: 503, body: {} } as any
        if (blockedBy) ctx.blockedBy = blockedBy as any
      } })
      const cont: any = { model: 'x', messages: [{ role: 'user', content: `q-all-${count}` }, { role: 'assistant', content: null, tool_calls: [] }, { role: 'tool', content: 'r', tool_call_id: 't' }] }
      const ctx = baseCtx({ router: { id: 'rall', policies: [], keepModelInToolLoop: true } as any, request: cont, original: cont })
      await runProxy(pipeline, ctx)
      const failed = vi.mocked(ctx.emit!).mock.calls.map((c) => c[0]).filter((e) => e.message === 'router:tool-loop')
      expect(failed).toHaveLength(count)
      if (count) expect(failed[0]!.details).toEqual({ note: 'pinned_failed', pinned: 'm1', reason: 'error', task: expect.stringMatching(/^[0-9a-f]{12}$/) })
    })

    it('a failed candidate is not remembered, and a pinned round answered by another model is traced as a fallback', async () => {
      const { recallToolLoopModel } = await import('./routingMemoryStore.js')
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      const ingress = pipeline.orderedFor('ingress').find((p) => p.id === 'routing.tool-loop.ingress')!
      const post = pipeline.orderedFor('response.postprocess').find((p) => p.id === 'routing.tool-loop.memory')!
      const body: any = { model: 'x', messages: [{ role: 'user', content: 'q-fail' }] }
      const router: any = { id: 'rfail', policies: [], keepModelInToolLoop: true }
      const first = baseCtx({ router, request: body, original: body })
      await ingress.run(first)
      first.attempt = { model: { id: 'm1' } as any, candidate: {} as any }
      first.result = { kind: 'json' } as any
      await post.run(first)

      const cont: any = { model: 'x', messages: [...body.messages, { role: 'assistant', content: null, tool_calls: [] }, { role: 'tool', content: 'r', tool_call_id: 't' }] }
      const round2 = baseCtx({ router, request: cont, original: cont, toolLoopPinned: 'm1' } as any)
      await ingress.run(round2)
      round2.attempt = { model: { id: 'm9' } as any, candidate: {} as any }
      round2.result = { kind: 'block', status: 503, body: {} } as any
      await post.run(round2)
      expect(await recallToolLoopModel('rfail', undefined, cont as any)).toBe('m1')

      const round3 = baseCtx({ router, request: cont, original: cont, toolLoopPinned: 'm1' } as any)
      await ingress.run(round3)
      round3.attempt = { model: { id: 'm2' } as any, candidate: {} as any }
      round3.result = { kind: 'json' } as any
      await post.run(round3)
      expect(round3.emit).toHaveBeenCalledWith(expect.objectContaining({ message: 'router:tool-loop', details: expect.objectContaining({ note: 'fallback', pinned: 'm1', served: 'm2', task: expect.stringMatching(/^[0-9a-f]{12}$/) }) }))
      expect(await recallToolLoopModel('rfail', undefined, cont as any)).toBe('m2')
    })

    const turnOf = (over: Record<string, unknown> = {}) => ({
      storeSlot: 'r:t:h:2', lookupSlot: 'r:t:h:1', expectedKey: 'k1', inputsKey: 'k2', ttlMs: 300_000,
      routingEntry: { entry: { turn: 1, blocks: ['b1'], model: '' }, memoryCount: 5 }, ...over,
    }) as any
    const runMemory = async (ctx: ProxyContext) => {
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      await pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.memory')!.run(ctx)
    }

    it.each(['openai', 'anthropic'] as const)('writes the entry the llm policy left, with the engine\'s model, on the %s lane (with and without a header)', async (protocol) => {
      const { readRoutingMemory, resetRoutingMemoryForTests } = await import('./routingMemoryStore.js')
      resetRoutingMemoryForTests()
      for (const conversationId of [undefined, 'c-header']) {
        const turn = turnOf()
        await runMemory(baseCtx({ protocol, ...(conversationId ? { conversationId } : {}), conversationTurn: turn, candidates: [{ model: 'm-top', weight: 1 }, { model: 'm2', weight: 0.5 }] }))
        expect(turn.routingEntry.written).toBe(true)
        const next = { ...turn, lookupSlot: turn.storeSlot, expectedKey: turn.inputsKey, inputsKey: 'k3' }
        expect(readRoutingMemory(next, 5).entries).toEqual([{ turn: 1, blocks: ['b1'], model: 'm-top' }])
        resetRoutingMemoryForTests()
      }
    })

    it('leaves the decided model on the turn entry, so the usage tracker reports ok for the model that answered and fallback only for another', async () => {
      const { trackUsage } = await import('../usage/tracker.js')
      const { beginConversationTurn, resetConversationCache } = await import('./conversationCache.js')
      const { claimRoutingTurn, routingOutcomesBlock, resetRoutingMemoryForTests } = await import('./routingMemoryStore.js')
      const now = Date.now() // the tracker stamps with the real clock
      for (const [answeredBy, expected] of [['m-top', 'ok'], ['m2', 'fallback m2']] as const) {
        resetConversationCache(); resetRoutingMemoryForTests()
        const first = beginConversationTurn('r-out', 'tok', 'c1', { messages: [{ role: 'user', content: 'one' }] }, now)!
        const n = claimRoutingTurn(first, now)
        first.routingEntry = { entry: { turn: n, blocks: ['b'], model: '' }, memoryCount: 5 }
        await runMemory(baseCtx({ conversationTurn: first, candidates: [{ model: 'm-top', weight: 1 }, { model: 'm2', weight: 0.5 }] }))
        expect(first.routingEntry!.entry.model).toBe('m-top')
        await trackUsage({ token: undefined, routerId: 'r-out', model: { id: answeredBy, name: answeredBy, provider: 'p', cost: { inputPerMillion: 1, outputPerMillion: 1 } } as any, inputTokens: 1, outputTokens: 1, latencyMs: 1, outcome: 'success', conversationTurn: first } as any)
        const second = beginConversationTurn('r-out', 'tok', 'c1', { messages: [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'x' }, { role: 'user', content: 'two' }] }, now + 1000)!
        expect(routingOutcomesBlock(second, 2, true, now + 1000)).toBe(`<outcomes>\nturn 1: ${expected}\n</outcomes>`)
      }
      resetConversationCache(); resetRoutingMemoryForTests()
    })

    it('writes nothing without an entry, without a top candidate, twice, or for an accessory request', async () => {
      const { readRoutingMemory, resetRoutingMemoryForTests } = await import('./routingMemoryStore.js')
      resetRoutingMemoryForTests()
      const cand = [{ model: 'm1', weight: 1 }]
      await runMemory(baseCtx({ conversationTurn: turnOf({ routingEntry: undefined }), candidates: cand }))
      await runMemory(baseCtx({ conversationTurn: turnOf(), candidates: [] }))
      await runMemory(baseCtx({ candidates: cand }))
      await runMemory(baseCtx({ conversationTurn: turnOf(), candidates: cand, auxiliary: 'title', router: { id: 'p1', policies: [], auxiliaryRequests: { enabled: true, serveWith: 'client-model' } } as any }))
      const probe = { ...turnOf(), lookupSlot: 'r:t:h:2', expectedKey: 'k2', inputsKey: 'k3' }
      expect(readRoutingMemory(probe, 5).entries).toEqual([])
      const turn = turnOf()
      await runMemory(baseCtx({ conversationTurn: turn, candidates: cand }))
      await runMemory(baseCtx({ conversationTurn: turn, candidates: [{ model: 'other', weight: 1 }] }))
      expect(readRoutingMemory(probe, 5).entries.map(e => e.model)).toEqual(['m1'])
    })
  })
  describe('accessory request under the router\'s rule (ROUT-1221)', () => {
    const rule = { enabled: true, serveWith: 'client-model' as const }
    const prepared = async () => {
      const { container, events, pipeline } = harness()
      await routingModule.register({ container, events })
      return pipeline
    }
    const through = async (phase: string, id: string, ctx: ProxyContext) => {
      const pipeline = await prepared()
      await pipeline.orderedFor(phase as never).find((p) => p.id === id)!.run(ctx)
    }

    it.each([
      ['routing.conversation-cache.ingress', { id: 'r1221a', policies: [], auxiliaryRequests: rule }],
      ['routing.tool-loop.ingress', { id: 'r1221b', policies: [], keepModelInToolLoop: true, auxiliaryRequests: rule }],
    ])('%s does nothing for an accessory request, and acts for a request of work', async (id, router) => {
      const request: any = { model: 'x', messages: [{ role: 'user', content: 'q-1221' }] }
      const accessory = baseCtx({ router: router as any, request, original: request, auxiliary: 'title' })
      await through('ingress', id, accessory)
      expect(accessory.conversationTurn).toBeUndefined()
      expect(accessory.toolLoop).toBeUndefined()
      const work = baseCtx({ router: router as any, request, original: request })
      await through('ingress', id, work)
      expect(work.conversationTurn ?? work.toolLoop).toBeDefined()
      // The rule off: the request is handled as work.
      const off = baseCtx({ router: { ...router, auxiliaryRequests: { ...rule, enabled: false } } as any, request, original: request, auxiliary: 'title' })
      await through('ingress', id, off)
      expect(off.conversationTurn ?? off.toolLoop).toBeDefined()
    })

    it('routing.memory remembers nothing for an accessory request', async () => {
      const { readRoutingMemory, resetRoutingMemoryForTests } = await import('./routingMemoryStore.js')
      resetRoutingMemoryForTests()
      const router: any = { id: 'r1221m', policies: [{ type: 'llm', enabled: true, config: { memory: true } }], auxiliaryRequests: rule }
      const candidates = [{ model: 'm1', weight: 1 }]
      const mk = () => ({ storeSlot: 's1221', lookupSlot: 's1221', expectedKey: 'a', inputsKey: 'b', ttlMs: 1, routingEntry: { entry: { turn: 1, blocks: ['x'], model: '' }, memoryCount: 5 } }) as any
      const probe = { ...mk(), expectedKey: 'b', inputsKey: 'c' }
      await through('routing.prepare', 'routing.memory', baseCtx({ router, conversationTurn: mk(), candidates, auxiliary: 'classifier' }))
      expect(readRoutingMemory(probe, 5).entries).toEqual([])
      await through('routing.prepare', 'routing.memory', baseCtx({ router, conversationTurn: mk(), candidates }))
      expect(readRoutingMemory(probe, 5).entries).toHaveLength(1)
    })

    it('routing.prepare drops the turn and the tool-loop key an orchestrator computed before the candidate was known', async () => {
      routeRequestMock.mockResolvedValue({ models: [{ model: 'm1', weight: 1 }], trace: [] })
      const stale = { conversationTurn: { key: 'k' } as any, toolLoop: { continuation: false } as any }
      const accessory = baseCtx({ router: { id: 'r1221p', policies: [], auxiliaryRequests: rule } as any, auxiliary: 'summary', ...stale })
      await through('routing.prepare', 'routing.prepare', accessory)
      expect(accessory.conversationTurn).toBeUndefined()
      expect(accessory.toolLoop).toBeUndefined()
      const work = baseCtx({ router: { id: 'r1221p', policies: [], auxiliaryRequests: rule } as any, ...stale })
      await through('routing.prepare', 'routing.prepare', work)
      expect(work.conversationTurn).toBe(stale.conversationTurn)
      expect(work.toolLoop).toBe(stale.toolLoop)
    })
  })
})

describe('routing module: 429 over a usage limit', () => {
  const violation = { metric: 'calls', window: 'daily', value: 2, current: 9, remaining: -7, source: 'estimated', level: 'user', user: 'a@x.io' }
  const message = 'Usage limit exceeded for user a@x.io: daily limit of 2 requests reached.'
  for (const protocol of ['openai', 'anthropic'] as const) {
    for (const stream of [false, true]) {
      it(`${protocol} stream=${stream} names the level`, async () => {
        const { LimitsExceededError } = await import('./limit-block.js')
        routeRequestMock.mockRejectedValue(new LimitsExceededError('', [violation as never]))
        const { container, events, pipeline } = harness()
        await routingModule.register({ container, events })
        const proc = pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
        const ctx = baseCtx({ protocol, stream })
        await proc.run(ctx)
        expect(ctx.result).toEqual(protocol === 'openai'
          ? { kind: 'block', status: 429, body: { error: { message, type: 'insufficient_quota' } } }
          : { kind: 'block', status: 429, body: { type: 'error', error: { type: 'rate_limit_error', message } } })
      })
    }
  }
})
