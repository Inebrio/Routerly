import { describe, it, expect, vi, afterEach } from 'vitest'
import { PASSTHROUGH_MODEL_ID } from '@routerly/shared'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'

const routeRequestMock = vi.fn()
vi.mock('./router.js', () => ({ routeRequest: (...args: unknown[]) => routeRequestMock(...args) }))
const forwardPassthroughRawMock = vi.fn()
vi.mock('../api-reverse-proxy/router-passthrough.js', () => ({ forwardPassthroughRaw: (...args: unknown[]) => forwardPassthroughRawMock(...args) }))
vi.mock('../usage/tracker.js', () => ({ trackUsage: vi.fn().mockResolvedValue(undefined) }))
const readConfigMock = vi.fn()
vi.mock('../config/loader.js', () => ({ readConfig: (...a: unknown[]) => readConfigMock(...a), writeConfig: vi.fn() }))

const { routingModule } = await import('./index.js')

async function processors() {
  const container = new ServiceContainer()
  const pipeline = new ProcessorRegistry<ProxyContext>()
  container.register(PROXY_PIPELINE, pipeline)
  await routingModule.register({ container, events: new EventBus() })
  return {
    prepare: pipeline.orderedFor('routing.prepare').find((p) => p.id === 'routing.prepare')!,
    upstream: pipeline.orderedFor('upstream.prepare').find((p) => p.id === 'privacy.upstream')!,
  }
}

function ctx(over: Partial<ProxyContext> = {}): ProxyContext {
  return {
    protocol: 'openai', req: { url: '/v1/chat/completions', method: 'POST', headers: {} } as any, reply: {} as any,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
    router: { id: 'r1', models: [{ modelId: 'm' }], policies: [] } as any, routerId: 'r1', traceId: 't1', emit: vi.fn(),
    original: { model: 'x', messages: [] }, request: { model: 'x', messages: [{ role: 'user', content: 'hi' }] } as any,
    stream: false, passthrough: false, ...over,
  } as ProxyContext
}

afterEach(() => { vi.clearAllMocks() })

describe('routing.prepare privacy refusal', () => {
  it('OpenAI lane: no eligible destination -> 503 server_error, no candidates', async () => {
    routeRequestMock.mockRejectedValue(new Error('no_privacy_eligible_models: none'))
    const { prepare } = await processors()
    const c = ctx()
    await prepare.run(c)
    expect(c.result).toMatchObject({ kind: 'block', status: 503, body: { error: { type: 'server_error' } } })
    expect(c.candidates).toBeUndefined()
  })

  it('Anthropic lane: 503 overloaded_error in the Anthropic envelope', async () => {
    routeRequestMock.mockRejectedValue(new Error('no_privacy_eligible_models: none'))
    const { prepare } = await processors()
    const c = ctx({ protocol: 'anthropic' })
    await prepare.run(c)
    expect(c.result).toMatchObject({ kind: 'block', status: 503, body: { type: 'error', error: { type: 'overloaded_error' } } })
  })

  it('a passthrough router with a sentinel fallback is refused, never raw-forwarded', async () => {
    routeRequestMock.mockRejectedValue(new Error('no_privacy_eligible_models: none'))
    const { prepare } = await processors()
    const c = ctx({ router: { id: 'pt', kind: 'passthrough', policies: [], models: [{ modelId: 'm' }, { modelId: PASSTHROUGH_MODEL_ID }] } as any })
    await prepare.run(c)
    expect(forwardPassthroughRawMock).not.toHaveBeenCalled()
    expect(c.result).toMatchObject({ status: 503 })
  })

  it('hands the orchestrator requirements to routeRequest as the extra set', async () => {
    readConfigMock.mockImplementation(async (k: string) => (k === 'routers' ? [{ id: 'orch', privacyRequirements: { noTraining: true } }] : []))
    routeRequestMock.mockResolvedValue({ models: [{ model: 'm', weight: 1 }], trace: [] })
    const { prepare } = await processors()
    await prepare.run(ctx({ orchestratorId: 'orch' } as any))
    expect(routeRequestMock.mock.calls[0]![8]).toEqual({ noTraining: true })
  })
})

describe('privacy.upstream (attempt-time re-check)', () => {
  const attempt = (effectivePrivacy?: unknown) => ({ model: { id: 'm', ...(effectivePrivacy ? { effectivePrivacy } : {}) } }) as any

  it('drops an attempt whose model no longer satisfies the requirements, and traces it', async () => {
    const { upstream } = await processors()
    const c = ctx({ router: { id: 'r1', models: [], policies: [], privacyRequirements: { zeroRetention: true } } as any, attempt: attempt() } as any)
    await upstream.run(c)
    expect(c.attempt).toBeUndefined()
    expect(c.emit).toHaveBeenCalledWith(expect.objectContaining({ message: 'privacy:checked', details: { model: 'm', eligible: false, reasons: ['retention_unknown'] } }))
  })

  it('keeps an eligible attempt', async () => {
    const { upstream } = await processors()
    const fresh = new Date().toISOString().slice(0, 10)
    const c = ctx({ router: { id: 'r1', models: [], policies: [], privacyRequirements: { zeroRetention: true } } as any, attempt: attempt({ retention: { value: 'zero', source: 'verified', verifiedAt: fresh } }) } as any)
    await upstream.run(c)
    expect(c.attempt).toBeDefined()
  })

  it('does nothing without requirements (backward compatible, no trace)', async () => {
    const { upstream } = await processors()
    const c = ctx({ attempt: attempt() } as any)
    await upstream.run(c)
    expect(c.attempt).toBeDefined()
    expect(c.emit).not.toHaveBeenCalled()
  })
})
