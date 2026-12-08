import { describe, it, expect, vi, afterEach } from 'vitest'
import { PASSTHROUGH_MODEL_ID } from '@routerly/shared'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'

const routeRequestMock = vi.fn()
vi.mock('./router.js', () => ({
  routeRequest: (...args: unknown[]) => routeRequestMock(...args),
}))

const forwardPassthroughRawMock = vi.fn()
vi.mock('../api-reverse-proxy/router-passthrough.js', () => ({
  forwardPassthroughRaw: (...args: unknown[]) => forwardPassthroughRawMock(...args),
}))

const trackUsageMock = vi.fn().mockResolvedValue(undefined)
vi.mock('../usage/tracker.js', () => ({ trackUsage: (...args: unknown[]) => trackUsageMock(...args) }))
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn().mockResolvedValue([]), writeConfig: vi.fn() }))

const { routingModule } = await import('./index.js')
const { usageModule } = await import('../usage/index.js')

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
    req: { url: '/v1/chat/completions', method: 'POST', headers: { authorization: 'Bearer sk-rt-x' } } as any,
    reply: {} as any,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
    router: { id: 'pt1', kind: 'passthrough', models: [], policies: [] } as any,
    routerId: 'pt1',
    traceId: 't1',
    emit: vi.fn(),
    original: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
    request: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] } as any,
    stream: false,
    passthrough: false,
    ...overrides,
  } as ProxyContext
}

async function getPrepareProcessor() {
  const { container, events, pipeline } = harness()
  await routingModule.register({ container, events })
  return pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!
}

afterEach(() => { vi.clearAllMocks() })

describe('routing.prepare — passthrough branch (PR-E, AC9/AC10)', () => {
  it('sentinel at index 0: never calls routeRequest, forwards raw and blocks the pipeline', async () => {
    const proc = await getPrepareProcessor()
    const ctx = baseCtx({
      router: {
        id: 'pt1', kind: 'passthrough', policies: [],
        models: [{ modelId: PASSTHROUGH_MODEL_ID }, { modelId: 'gpt-4o' }],
      } as any,
    })

    await proc.run(ctx)

    expect(routeRequestMock).not.toHaveBeenCalled()
    expect(forwardPassthroughRawMock).toHaveBeenCalledTimes(1)
    const [router, path, method, headers, body, reply, log] = forwardPassthroughRawMock.mock.calls[0]!
    expect(router).toBe(ctx.router)
    expect(path).toBe('/v1/chat/completions')
    expect(method).toBe('POST')
    expect(headers).toEqual({})
    expect(Buffer.isBuffer(body)).toBe(true)
    expect(JSON.parse((body as Buffer).toString('utf8'))).toEqual(ctx.original)
    expect(reply).toBe(ctx.reply)
    expect(log).toBe(ctx.log)

    expect(ctx.result).toEqual({ kind: 'block' })
    expect(ctx.blockedBy).toBeUndefined()
  })

  it.each([
    ['Bearer token', { authorization: 'Bearer rt-canary', 'x-trace': 'a' }, { 'x-trace': 'a' }],
    ['x-api-key token', { 'x-api-key': 'rt-canary' }, {}],
    ['Bearer Routerly token + client upstream x-api-key', { authorization: 'Bearer rt-canary', 'x-api-key': 'sk-upstream' }, { 'x-api-key': 'sk-upstream' }],
    ['same token in both headers', { authorization: 'Bearer rt-canary', 'x-api-key': 'rt-canary' }, {}],
    ['token in x-api-key array', { 'x-api-key': ['rt-canary', 'sk-upstream'] }, { 'x-api-key': ['sk-upstream'] }],
  ])('never forwards the Routerly token upstream (%s)', async (_n, inH, expected) => {
    const proc = await getPrepareProcessor()
    const ctx = baseCtx({
      req: { url: '/v1/chat/completions', method: 'POST', headers: inH } as any,
      router: { id: 'pt1', kind: 'passthrough', policies: [], models: [{ modelId: PASSTHROUGH_MODEL_ID }] } as any,
    })
    await proc.run(ctx)
    expect(forwardPassthroughRawMock.mock.calls[0]![3]).toEqual(expected)
    expect(JSON.stringify(forwardPassthroughRawMock.mock.calls[0]![3])).not.toContain('rt-canary')
  })

  it('sentinel elsewhere in the list: routes normally when routeRequest succeeds', async () => {
    routeRequestMock.mockResolvedValue({ models: [{ model: 'gpt-4o', weight: 1 }], trace: [] })
    const proc = await getPrepareProcessor()
    const ctx = baseCtx({
      router: {
        id: 'pt1', kind: 'passthrough', policies: [],
        models: [{ modelId: 'gpt-4o' }, { modelId: PASSTHROUGH_MODEL_ID }],
      } as any,
    })

    await proc.run(ctx)

    expect(routeRequestMock).toHaveBeenCalledTimes(1)
    expect(forwardPassthroughRawMock).not.toHaveBeenCalled()
    expect(ctx.candidates).toEqual([{ model: 'gpt-4o', weight: 1 }])
    expect(ctx.result).toBeUndefined()
  })

  it.each([
    'no_models_available: router has no resolvable models',
    'all_models_limits_exceeded',
    'all_models_excluded_by_policies',
  ])('falls back to raw-forward instead of a 5xx when routeRequest throws %s', async (message) => {
    routeRequestMock.mockRejectedValue(new Error(message))
    const proc = await getPrepareProcessor()
    const ctx = baseCtx({
      router: {
        id: 'pt1', kind: 'passthrough', policies: [],
        models: [{ modelId: 'gpt-4o' }, { modelId: PASSTHROUGH_MODEL_ID }],
      } as any,
    })

    await expect(proc.run(ctx)).resolves.toBeUndefined()

    expect(forwardPassthroughRawMock).toHaveBeenCalledTimes(1)
    expect(ctx.result).toEqual({ kind: 'block' })
    expect(ctx.blockedBy).toBeUndefined()
  })

  it('rethrows an unrelated routeRequest error instead of falling back', async () => {
    routeRequestMock.mockRejectedValue(new Error('provider_unreachable'))
    const proc = await getPrepareProcessor()
    const ctx = baseCtx({
      router: {
        id: 'pt1', kind: 'passthrough', policies: [],
        models: [{ modelId: 'gpt-4o' }, { modelId: PASSTHROUGH_MODEL_ID }],
      } as any,
    })

    await expect(proc.run(ctx)).rejects.toThrow('provider_unreachable')
    expect(forwardPassthroughRawMock).not.toHaveBeenCalled()
  })
})

// PR-E — mandatory security-checklist item 5: forwardPassthroughRaw (mocked here,
// proven to call trackUsage exactly once on its own in router-passthrough.test.ts)
// already records usage for the fallback path. usage.finalize must contribute
// nothing on top of that. Verified by actually running the real usage.finalize
// processor against the ctx the fallback branch produces, not by reading its
// source and assuming the `blockedBy` gate holds.
describe('usage.finalize does not double-record usage on the fallback path (PR-E, finalize double-count)', () => {
  async function getPrepareAndFinalize() {
    const { container, events, pipeline } = harness()
    await routingModule.register({ container, events })
    await usageModule.register({ container, events })
    return {
      prepare: pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!,
      finalize: pipeline.orderedFor('finalize').find((p) => p.id === 'usage.finalize')!,
    }
  }

  it('sentinel-at-index-0 fallback: usage.finalize sees no blockedBy and never calls trackUsage', async () => {
    const { prepare, finalize } = await getPrepareAndFinalize()
    const ctx = baseCtx({
      router: {
        id: 'pt1', kind: 'passthrough', policies: [],
        models: [{ modelId: PASSTHROUGH_MODEL_ID }, { modelId: 'gpt-4o' }],
      } as any,
    })

    await prepare.run(ctx)
    expect(ctx.result).toEqual({ kind: 'block' })
    expect(ctx.blockedBy).toBeUndefined()

    await finalize.run(ctx)

    expect(trackUsageMock).not.toHaveBeenCalled()
  })

  it('error-triggered fallback: usage.finalize sees no blockedBy and never calls trackUsage', async () => {
    routeRequestMock.mockRejectedValue(new Error('no_models_available: router has no resolvable models'))
    const { prepare, finalize } = await getPrepareAndFinalize()
    const ctx = baseCtx({
      router: {
        id: 'pt1', kind: 'passthrough', policies: [],
        models: [{ modelId: 'gpt-4o' }, { modelId: PASSTHROUGH_MODEL_ID }],
      } as any,
    })

    await prepare.run(ctx)
    expect(forwardPassthroughRawMock).toHaveBeenCalledTimes(1)
    expect(ctx.blockedBy).toBeUndefined()

    await finalize.run(ctx)

    expect(trackUsageMock).not.toHaveBeenCalled()
  })
})

describe('routing.prepare — passthrough router, every real model paused by a declared provider limit (ROUT-1089)', () => {
  it('answers the provider-limit 429 and never falls back to a raw forward', async () => {
    const { ProviderLimitPausedError } = await import('../resilience/provider-pause.js')
    routeRequestMock.mockRejectedValue(new ProviderLimitPausedError([{ modelId: 'max/opus', connection: 'Claude Max', until: Date.now() + 60_000, origin: 'provider' }]))
    const proc = await getPrepareProcessor()
    const ctx = baseCtx({
      router: { id: 'pt1', kind: 'passthrough', policies: [], models: [{ modelId: 'max/opus' }, { modelId: PASSTHROUGH_MODEL_ID }] } as any,
    })
    await proc.run(ctx)
    expect(forwardPassthroughRawMock).not.toHaveBeenCalled()
    expect(ctx.result).toMatchObject({ kind: 'block', status: 429, headers: { 'retry-after': expect.any(String) } })
    expect(ctx.noModelsError).toBe('provider_limit_paused')
  })
})
