import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ProxyContext } from '../context.js'
import { InMemoryResilienceStore } from '../../resilience/store.js'
import { setResilienceStore } from '../../resilience/index.js'
import { recordFault } from '../../resilience/record.js'

// ROUT-1034: an account-level 429 pauses the whole connection; the lane tries ONE model there, then another connection.
const MODELS = [
  { id: 'opus', provider: 'anthropic', connectionId: 'c1' },
  { id: 'sonnet', provider: 'anthropic', connectionId: 'c1' },
  { id: 'haiku', provider: 'anthropic', connectionId: 'c1' },
  { id: 'flash', provider: 'deepseek', connectionId: 'c2' },
]
const runPhase = vi.fn()
vi.mock('../run.js', () => ({ getProxyPipeline: () => ({ runPhase }) }))
vi.mock('../../provider/list-effective.js', () => ({ listEffectiveModels: async () => MODELS }))
const readConnections = vi.fn()
vi.mock('../../config/loader.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../config/loader.js')>()), readConfig: (key: string) => readConnections(key) }))
vi.mock('../../notifications/emitter.js', () => ({ emitEvent: vi.fn(async () => {}) }))

const { openaiAttempt } = await import('./openai.js')
const { anthropicAttempt } = await import('./anthropic.js')

// Relative to now: a fixed instant expired the pause once the clock passed it (failed from 2026-12-09 03:00 UTC).
const RESET = Date.now() + 26 * 3600_000 // another day than the request

function setup(protocol: 'openai' | 'anthropic', connections: unknown[]) {
  readConnections.mockResolvedValue(connections)
  const store = new InMemoryResilienceStore()
  setResilienceStore(store)
  const calls: string[] = []
  const emit = vi.fn()
  const ctx = {
    protocol,
    router: { id: 'r-x', kind: 'router' },
    candidates: [{ model: 'opus', weight: 4 }, { model: 'sonnet', weight: 3 }, { model: 'haiku', weight: 2 }, { model: 'flash', weight: 1 }],
    request: { model: 'r-x' },
    emit,
    log: { info: vi.fn(), warn: vi.fn() },
  } as unknown as ProxyContext
  runPhase.mockImplementation(async (phase: string) => {
    if (phase !== 'upstream.execute') return
    const model = ctx.attempt!.model
    calls.push(model.id)
    if ((model as { connectionId?: string }).connectionId === 'c2') { ctx.result = { kind: 'block', status: 200, body: {} }; return }
    // What execute.ts does on the 429 before returning to the loop.
    recordFault(store, model, { category: 'rate-limit', resetAt: RESET, reason: 'provider-limit', window: 'unified-5h', origin: 'provider' })
    ctx.attemptError = new Error('x'); ctx.attemptResponse = { status: 429, body: {} }
  })
  const fallbacks = () => emit.mock.calls.map((c) => c[0]).filter((e) => e.message === 'router:fallback').map((e) => e.details)
  return { ctx, calls, fallbacks }
}

describe.each(['openai', 'anthropic'] as const)('%s lane after an account 429 (ROUT-1034)', (protocol) => {
  // The request runs the day before RESET: with the real clock the fixed reset falls in the past and nothing pauses.
  beforeEach(() => { runPhase.mockReset(); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(RESET - 20 * 3_600_000) })
  afterEach(() => { setResilienceStore(undefined); vi.useRealTimers() })

  it('makes one call on the paused connection, then moves to another connection', async () => {
    const { ctx, calls } = setup(protocol, [{ id: 'c1', label: 'Anthropic Fabio', providerId: 'anthropic' }, { id: 'c2', providerId: 'deepseek' }])
    await (protocol === 'openai' ? openaiAttempt : anthropicAttempt).run(ctx)
    expect(calls).toEqual(['opus', 'flash'])
  })

  it('traces the pause: on the failed call and on each model skipped without a call', async () => {
    const { ctx, fallbacks } = setup(protocol, [{ id: 'c1', label: 'Anthropic Fabio', providerId: 'anthropic' }, { id: 'c2', providerId: 'deepseek' }])
    await (protocol === 'openai' ? openaiAttempt : anthropicAttempt).run(ctx)
    const pause = { connectionId: 'c1', connection: 'Anthropic Fabio', until: RESET, reason: 'provider-limit', window: 'unified-5h', origin: 'provider' }
    const [first, ...skipped] = fallbacks()
    expect(first).toMatchObject({ model: 'opus', reason: 'HTTP 429', action: 'next', pause })
    expect(first).not.toHaveProperty('skipped')
    expect(skipped).toEqual([
      expect.objectContaining({ model: 'sonnet', skipped: true, reason: 'cooldown', pause }),
      expect.objectContaining({ model: 'haiku', skipped: true, reason: 'cooldown', pause }),
    ])
  })

  it('names the connection by id when it has no label, and keeps the id when it is gone', async () => {
    for (const connections of [[{ id: 'c1', providerId: 'anthropic' }], []]) {
      const { ctx, fallbacks } = setup(protocol, connections)
      await (protocol === 'openai' ? openaiAttempt : anthropicAttempt).run(ctx)
      expect(fallbacks()[0].pause).toMatchObject({ connectionId: 'c1', connection: 'c1' })
    }
  })
})
