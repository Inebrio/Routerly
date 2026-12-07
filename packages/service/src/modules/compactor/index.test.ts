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

describe('compactor.apply and prompt cache (ROUT-1069)', () => {
  const turns = () => Array.from({ length: 6 }, (_, i) => [
    { role: 'user', content: `q${i} ${BIG}` },
    { role: 'assistant', content: `a${i}` },
  ]).flat().slice(0, -1) // ~6000 tokens
  const compactor = { enabled: true, mode: 'always', targetPercent: 50, policies: [{ id: 'truncate-oldest', enabled: true }] }

  function mk(o: { window?: number; provider?: string; inhibit?: boolean; later?: boolean } = {}) {
    const ctx = ctxFor({ window: o.window ?? 20_000, compactor, later: o.later ?? true })
    ctx.request.messages = turns() as never
    ;(ctx.router as { inhibitCacheRewrites?: boolean }).inhibitCacheRewrites = o.inhibit ?? true
    ctx.attempt!.model = { id: 'a', provider: o.provider ?? 'anthropic', contextWindow: o.window ?? 20_000 } as never
    ;(ctx as unknown as { log: unknown }).log = { warn: vi.fn() }
    return ctx
  }
  const check = (ctx: ProxyContext) =>
    (ctx.emit as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).filter((e) => e.message === 'compactor:check').at(-1)!.details

  it('inhibited on a model with prompt cache: mode always stays quiet under the trigger, the request is untouched', async () => {
    const ctx = mk({ window: 8000 }) // over the 50% target, under 90%
    const before = JSON.stringify(ctx.request)
    await compactorApply.run(ctx)
    expect(JSON.stringify(ctx.request)).toBe(before)
    expect(ctx.compactor).toBeUndefined()
    expect(check(ctx)).toMatchObject({ outcome: 'fits', promptCache: 'protected', triggerTokens: 7200 })
  })

  it('over the trigger it compacts and records the cache rewrite', async () => {
    const ctx = mk({ window: 6500 })
    await compactorApply.run(ctx)
    expect(ctx.compactor).toMatchObject({ outcome: 'compacted', promptCache: 'protected', cacheRewrite: true })
    expect(check(ctx)).toMatchObject({ triggerTokens: 5850, cacheRewrite: true })
    expect(ctx.sentPrefix?.['r']).toMatchObject({ byCompactor: true })
  })

  it('nothing inhibited: compacts at every call and says the cache is rewritten', async () => {
    const ctx = mk({ inhibit: false, window: 8000 }) // over the 50% target, far from 90%
    await compactorApply.run(ctx)
    expect(ctx.compactor).toMatchObject({ promptCache: 'rewrite', cacheRewrite: true })
    expect(check(ctx)).not.toHaveProperty('triggerTokens')
    expect(ctx.sentPrefix).toBeUndefined()
  })

  it('a model without prompt cache behaves as before', async () => {
    const ctx = mk({ provider: 'ollama', window: 8000 })
    await compactorApply.run(ctx)
    expect(ctx.compactor).toBeDefined()
    expect(ctx.compactor).not.toHaveProperty('cacheRewrite')
    expect(ctx.compactor).not.toHaveProperty('promptCache')
    expect(check(ctx)).not.toHaveProperty('promptCache')
    expect(ctx.sentPrefix).toBeUndefined()
  })

  it('a skipped attempt sends nothing, so it is not a cache rewrite', async () => {
    const ctx = mk({ window: 500 })
    await compactorApply.run(ctx)
    expect(ctx.compactor).toMatchObject({ outcome: 'skipped' })
    expect(ctx.compactor).not.toHaveProperty('cacheRewrite')
  })

  it('a protected model without a declared window is never compacted', async () => {
    const ctx = mk()
    ctx.attempt!.model = { id: 'a', provider: 'anthropic' } as never
    await compactorApply.run(ctx)
    expect(ctx.compactor).toBeUndefined()
    expect(check(ctx)).toMatchObject({ outcome: 'unchecked', reason: 'no-context-window' })
  })

  it('the next attempt starts from the original request and drops what the compactor noted for the previous one', async () => {
    const ctx = mk({ window: 6500 })
    const original = JSON.stringify(ctx.request.messages)
    await compactorApply.run(ctx)
    expect(JSON.stringify(ctx.request.messages)).not.toBe(original)
    ctx.attempt!.model = { id: 'b', provider: 'ollama', contextWindow: 100_000 } as never
    ;(ctx.router as { compactor: unknown }).compactor = { ...compactor, mode: 'if-needed' }
    await compactorApply.run(ctx)
    expect(JSON.stringify(ctx.request.messages)).toBe(original)
    expect(ctx.sentPrefix?.['r']).toBeUndefined()
  })
})

describe('compactor.apply, accessory request under the router\'s rule (ROUT-1221)', () => {
  const rule = { enabled: true, serveWith: 'client-model' }
  it('sends it as it is: no check, no skip, no compaction; a request of work is checked as before', async () => {
    const compactor = { enabled: true, contextCheck: true, mode: 'always', policies: [{ id: 'clear-tool-results', enabled: true }] }
    const accessory = ctxFor({ window: 500, compactor })
    Object.assign(accessory, { auxiliary: 'classifier', router: { ...accessory.router, auxiliaryRequests: rule } })
    const before = JSON.stringify(accessory.request)
    await compactorApply.run(accessory)
    expect(accessory.skipAttempt).toBeUndefined()
    expect(accessory.emit).not.toHaveBeenCalled()
    expect(JSON.stringify(accessory.request)).toBe(before)
    const work = ctxFor({ window: 500, compactor })
    Object.assign(work, { router: { ...work.router, auxiliaryRequests: rule } })
    await compactorApply.run(work)
    expect(work.emit).toHaveBeenCalled()
    // The rule off: an accessory request is a request like any other.
    const off = ctxFor({ window: 500, compactor })
    Object.assign(off, { auxiliary: 'classifier', router: { ...off.router, auxiliaryRequests: { ...rule, enabled: false } } })
    await compactorApply.run(off)
    expect(off.emit).toHaveBeenCalled()
  })
})
