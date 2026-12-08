import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ProxyContext } from '../context.js'

// Lane + compactor.apply together: a candidate whose window cannot hold the request is skipped
// without upstream.execute (no provider call); the last candidate is always called (ROUT-729).
const executed: string[] = []
const compactorRun = (ctx: ProxyContext) => compactorApply.run(ctx) // compactorApply is imported below, before any call
const runPhase = vi.fn(async (phase: string, ctx: ProxyContext) => {
  if (phase === 'upstream.prepare') await compactorRun(ctx)
  if (phase === 'upstream.execute') {
    executed.push(ctx.attempt!.model.id)
    ctx.result = { kind: 'json', status: 200, body: { ok: ctx.attempt!.model.id } } as never
  }
})
vi.mock('../run.js', () => ({ getProxyPipeline: () => ({ runPhase }) }))
vi.mock('../../notifications/emitter.js', () => ({ emitEvent: vi.fn(async () => {}) }))
vi.mock('../../provider/list-effective.js', () => ({
  listEffectiveModels: async () => [
    { id: 'small', contextWindow: 500 },
    { id: 'mid', contextWindow: 600 },
    { id: 'big', contextWindow: 100000 },
  ],
}))

const { openaiAttempt } = await import('./openai.js')
const { anthropicAttempt } = await import('./anthropic.js')
const { compactorApply } = await import('../../compactor/index.js')

const BIG = 'x'.repeat(4000) // ~1000 tokens

function ctxFor(protocol: 'openai' | 'anthropic', models: string[], extra: Partial<ProxyContext> = {}): ProxyContext {
  return {
    protocol,
    router: { id: 'r', kind: 'router' },
    candidates: models.map((model, i) => ({ model, weight: models.length - i })),
    request: { model: 'r', messages: [{ role: 'user', content: BIG }] },
    log: { info: vi.fn(), warn: vi.fn() },
    emit: vi.fn(),
    ...extra,
  } as unknown as ProxyContext
}

// OpenAI chat, OpenAI Responses (same closure, responsesApi) and Anthropic; each stream and non-stream.
const lanes = [
  ['openai chat', 'openai', openaiAttempt, {}],
  ['openai responses', 'openai', openaiAttempt, { responsesApi: true }],
  ['anthropic', 'anthropic', anthropicAttempt, {}],
] as const

describe.each(lanes)('%s lane with the compactor context check', (_name, protocol, attempt, extra) => {
  beforeEach(() => { executed.length = 0; runPhase.mockClear() })

  describe.each([false, true])('stream=%s', (stream) => {
    const mk = (models: string[]) => ctxFor(protocol, models, { ...extra, stream } as Partial<ProxyContext>)

    it('skips a too-small candidate without calling it and serves the next one', async () => {
      const ctx = mk(['small', 'big'])
      await attempt.run(ctx)
      expect(executed).toEqual(['big'])
      expect(ctx.result).toMatchObject({ status: 200, body: { ok: 'big' } })
      expect(ctx.skipAttempt).toBeUndefined()
    })

    it('calls the last candidate even when the request does not fit', async () => {
      const ctx = mk(['small', 'mid'])
      await attempt.run(ctx)
      expect(executed).toEqual(['mid'])
      expect(ctx.result).toMatchObject({ status: 200, body: { ok: 'mid' } })
    })

    it('a single candidate that does not fit is still called', async () => {
      const ctx = mk(['small'])
      await attempt.run(ctx)
      expect(executed).toEqual(['small'])
    })

    // ROUT-947: under an Orchestrator the last model of a candidate router is not the last chance.
    it('the last model of an orchestrator candidate is skipped when a later candidate router can answer', async () => {
      const ctx = mk(['small'])
      ctx.laterRouterAvailable = async () => true
      await attempt.run(ctx)
      expect(executed).toEqual([])
      expect(vi.mocked(ctx.emit!).mock.calls.map((c) => c[0])).toContainEqual(expect.objectContaining({
        message: 'compactor:check', details: expect.objectContaining({ outcome: 'skipped', reason: 'exceeds-context-window' }),
      }))
      expect(ctx.result).toMatchObject({ kind: 'block' })
    })

    it('the last model of an orchestrator candidate is called when no later candidate router can answer', async () => {
      const ctx = mk(['small'])
      ctx.laterRouterAvailable = async () => false
      await attempt.run(ctx)
      expect(executed).toEqual(['small'])
    })

    it('contextCheck=false calls every candidate in order', async () => {
      const ctx = mk(['small', 'big'])
      ;(ctx.router as { compactor?: unknown }).compactor = { enabled: true, contextCheck: false, mode: 'never', policies: [] }
      await attempt.run(ctx)
      expect(executed).toEqual(['small'])
    })
  })
})
