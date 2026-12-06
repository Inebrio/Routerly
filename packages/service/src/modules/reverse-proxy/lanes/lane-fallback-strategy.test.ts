import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { FallbackStrategyType } from '@routerly/shared'
import type { ProxyContext } from '../context.js'

// The profile fallback strategy drives the retry loop of both plain-Router lanes (ROUT-682).
const runPhase = vi.fn()
vi.mock('../run.js', () => ({ getProxyPipeline: () => ({ runPhase }) }))
vi.mock('../../provider/list-effective.js', () => ({ listEffectiveModels: async () => [{ id: 'm1', provider: 'openai', connectionId: 'c1' }, { id: 'm2', provider: 'anthropic-oauth', connectionId: 'c2' }] }))
const readConnections = vi.fn()
vi.mock('../../config/loader.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../config/loader.js')>()), readConfig: (key: string) => readConnections(key) }))
vi.mock('../../notifications/emitter.js', () => ({ emitEvent: vi.fn(async () => {}) }))

const { openaiAttempt } = await import('./openai.js')
const { anthropicAttempt } = await import('./anthropic.js')

type Behaviour = Record<string, number[]> // model -> upstream status per call (0 = success)

function setup(protocol: 'openai' | 'anthropic', strategy: FallbackStrategyType | undefined, behaviour: Behaviour) {
  const calls: string[] = []
  const emit = vi.fn()
  const ctx = {
    protocol,
    router: { id: 'r-x', kind: 'router' },
    candidates: [{ model: 'm1', weight: 2 }, { model: 'm2', weight: 1 }],
    request: { model: 'r-x' },
    ...(strategy ? { fallbackStrategy: strategy } : {}),
    emit,
    log: { info: vi.fn(), warn: vi.fn() },
  } as unknown as ProxyContext
  runPhase.mockImplementation(async (phase: string) => {
    if (phase !== 'upstream.execute') return
    const id = ctx.attempt!.model.id
    calls.push(id)
    const status = (behaviour[id] ?? [500]).shift() ?? 500
    if (status === 0) ctx.result = { kind: 'block', status: 200, body: {} }
    else { ctx.attemptError = new Error('x'); ctx.attemptResponse = { status, body: {} } }
  })
  return { ctx, calls, emit }
}

async function run(protocol: 'openai' | 'anthropic', ctx: ProxyContext) {
  const p = (protocol === 'openai' ? openaiAttempt : anthropicAttempt).run(ctx)
  await vi.runAllTimersAsync()
  await p
}

describe.each(['openai', 'anthropic'] as const)('%s lane honours the profile fallback strategy', (protocol) => {
  beforeEach(() => {
    vi.useFakeTimers()
    runPhase.mockReset()
    readConnections.mockReset().mockResolvedValue([{ id: 'c1', providerId: 'openai' }, { id: 'c2', providerId: 'anthropic-oauth' }])
  })
  afterEach(() => vi.useRealTimers())

  it('next-best (and unset) goes to the next model', async () => {
    for (const strategy of ['next-best', undefined] as const) {
      const { ctx, calls } = setup(protocol, strategy, { m1: [500], m2: [0] })
      await run(protocol, ctx)
      expect(calls).toEqual(['m1', 'm2'])
    }
  })

  it('flags router:fallback with quotaModel when the next candidate is a quota model (ROUT-1063)', async () => {
    const { ctx, emit } = setup(protocol, 'next-best', { m1: [500], m2: [0] })
    await run(protocol, ctx)
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ message: 'router:fallback', details: expect.objectContaining({ action: 'next', model: 'm1', quotaModel: true }) }))
  })

  it('flags quotaModel false towards a metered provider, and omits it when nothing is next (ROUT-1063)', async () => {
    const { ctx, emit } = setup(protocol, 'next-best', { m2: [500], m1: [500] })
    ctx.candidates = [{ model: 'm2', weight: 2 }, { model: 'm1', weight: 1 }] as NonNullable<ProxyContext['candidates']>
    await run(protocol, ctx)
    const traced = emit.mock.calls.map((c) => c[0]).filter((e) => e.message === 'router:fallback').map((e) => e.details)
    expect(traced[0]).toMatchObject({ action: 'next', quotaModel: false })
    expect(traced[1]).toMatchObject({ action: 'exhausted' })
    expect(traced[1]).not.toHaveProperty('quotaModel')
  })

  it('reads the quota fact from the connection, as the router does: flag, opt-out and declared window (ROUT-1063)', async () => {
    const cases = [
      [{ id: 'c2', providerId: 'openai', quotaBased: true }, true],
      [{ id: 'c2', providerId: 'anthropic-oauth', quotaBased: false }, false],
      [{ id: 'c2', providerId: 'github-copilot' }, true],
      [{ id: 'c2', providerId: 'openai', quota: { declared: [{ window: 'weekly' }] } }, true],
    ] as const
    for (const [connection, expected] of cases) {
      readConnections.mockResolvedValue([connection])
      const { ctx, emit } = setup(protocol, 'next-best', { m1: [500], m2: [0] })
      await run(protocol, ctx)
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({ message: 'router:fallback', details: expect.objectContaining({ quotaModel: expected }) }))
    }
  })

  it('still serves the fallback when the connections cannot be read (ROUT-1063)', async () => {
    readConnections.mockRejectedValue(new Error('EIO'))
    const { ctx, calls, emit } = setup(protocol, 'next-best', { m1: [500], m2: [0] })
    await run(protocol, ctx)
    expect(calls).toEqual(['m1', 'm2'])
    expect(ctx.result).toMatchObject({ status: 200 })
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ message: 'router:fallback', details: expect.objectContaining({ quotaModel: false }) }))
  })

  it('abort stops at the first failure', async () => {
    const { ctx, calls, emit } = setup(protocol, 'abort', { m1: [500], m2: [0] })
    await run(protocol, ctx)
    expect(calls).toEqual(['m1'])
    expect(ctx.result).toMatchObject({ kind: 'block', status: 503 })
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ message: 'router:fallback', details: expect.objectContaining({ strategy: 'abort', action: 'abort' }) }))
  })

  it('retry-after-cooldown retries the same model before moving on', async () => {
    const { ctx, calls } = setup(protocol, 'retry-after-cooldown', { m1: [500, 0], m2: [0] })
    await run(protocol, ctx)
    expect(calls).toEqual(['m1', 'm1'])
    expect(ctx.result).toMatchObject({ status: 200 })
  })

  it('retry-after-cooldown does not retry a deterministic 4xx', async () => {
    const { ctx, calls } = setup(protocol, 'retry-after-cooldown', { m1: [401], m2: [0] })
    await run(protocol, ctx)
    expect(calls).toEqual(['m1', 'm2'])
  })
})
