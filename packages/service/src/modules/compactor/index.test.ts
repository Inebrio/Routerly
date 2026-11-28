import { describe, it, expect, vi } from 'vitest'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { compactorApply } from './index.js'

const BIG = 'x'.repeat(4000) // ~1000 tokens

function ctxFor(opts: { window?: number; compactor?: unknown; later?: boolean; kind?: string; body?: string }) {
  const a = { model: 'a', weight: 2 }
  const b = { model: 'b', weight: 1 }
  const ctx = {
    router: { id: 'r', kind: opts.kind ?? 'router', ...(opts.compactor ? { compactor: opts.compactor } : {}) },
    request: { model: 'r', messages: [{ role: 'user', content: opts.body ?? BIG }] },
    candidates: [a, b],
    attempt: { model: { id: 'a', contextWindow: opts.window }, candidate: opts.later === false ? b : a },
    emit: vi.fn(),
  } as unknown as ProxyContext
  return ctx
}
const details = (ctx: ProxyContext) => (ctx.emit as ReturnType<typeof vi.fn>).mock.calls[0]![0]

describe('compactor.apply (context check)', () => {
  it('registers on upstream.prepare after the budget and inject processors', async () => {
    expect(compactorApply.phase).toBe('upstream.prepare')
    expect(compactorApply.after).toEqual(['budget.upstream', 'openai:inject', 'anthropic:inject'])
  })

  it('switched off (enabled:false): acts as a router without a compactor, the context check stays on', async () => {
    // Saved with contextCheck:false and mode always: while off none of it runs (ROUT-926).
    const off = { enabled: false, contextCheck: false, mode: 'always', policies: [{ id: 'clear-tool-results', enabled: true }] }
    const ctx = ctxFor({ window: 500, compactor: off })
    await compactorApply.run(ctx)
    expect(ctx.compactor).toBeUndefined()
    expect(ctx.skipAttempt).toBe('exceeds-context-window')
    expect(details(ctx).details).toMatchObject({ outcome: 'skipped', reason: 'exceeds-context-window' })
  })

  it('fits: window larger than the estimate', async () => {
    const ctx = ctxFor({ window: 8000 })
    const before = JSON.stringify(ctx.request)
    await compactorApply.run(ctx)
    expect(ctx.skipAttempt).toBeUndefined()
    expect(details(ctx)).toMatchObject({ panel: 'request', message: 'compactor:check', details: { outcome: 'fits', modelId: 'a', contextWindow: 8000, estimatedTokens: 1000, target: 6400 } })
    expect(JSON.stringify(ctx.request)).toBe(before)
  })

  it('skipped: does not fit and a later candidate exists', async () => {
    const ctx = ctxFor({ window: 500 })
    await compactorApply.run(ctx)
    expect(ctx.skipAttempt).toBe('exceeds-context-window')
    expect(details(ctx).details).toMatchObject({ outcome: 'skipped', reason: 'exceeds-context-window', estimatedTokens: 1000, contextWindow: 500 })
  })

  it('unchecked/last-candidate: does not fit but nothing is left to try', async () => {
    const ctx = ctxFor({ window: 500, later: false })
    await compactorApply.run(ctx)
    expect(ctx.skipAttempt).toBeUndefined()
    expect(details(ctx).details).toMatchObject({ outcome: 'unchecked', reason: 'last-candidate' })
  })

  it('unchecked: model without a context window', async () => {
    const ctx = ctxFor({})
    await compactorApply.run(ctx)
    expect(ctx.skipAttempt).toBeUndefined()
    expect(details(ctx).details).toMatchObject({ outcome: 'unchecked', reason: 'no-context-window' })
    expect(details(ctx).details).not.toHaveProperty('contextWindow')
  })

  it('disabled: contextCheck=false never skips', async () => {
    const ctx = ctxFor({ window: 500, compactor: { enabled: true, contextCheck: false, mode: 'never', policies: [] } })
    await compactorApply.run(ctx)
    expect(ctx.skipAttempt).toBeUndefined()
    expect(details(ctx).details).toMatchObject({ outcome: 'disabled' })
  })

  it('honours targetPercent in the reported target', async () => {
    const ctx = ctxFor({ window: 8000, compactor: { enabled: true, mode: 'never', targetPercent: 50, policies: [] } })
    await compactorApply.run(ctx)
    expect(details(ctx).details.target).toBe(4000)
  })

  it('does nothing on an orchestrator, a blocked result or a missing attempt', async () => {
    for (const ctx of [ctxFor({ window: 500, kind: 'orchestrator' }), { ...ctxFor({ window: 500 }), result: { kind: 'block' } } as unknown as ProxyContext, { ...ctxFor({ window: 500 }), attempt: undefined } as unknown as ProxyContext]) {
      await compactorApply.run(ctx)
      expect(ctx.skipAttempt).toBeUndefined()
      expect(ctx.emit).not.toHaveBeenCalled()
    }
  })
})
