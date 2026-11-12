import { describe, it, expect, vi, afterEach } from 'vitest'
import type { CompactorConfig, Message } from '@routerly/shared'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { estimateInputTokens } from '../routing/policies/context.js'
import { compactorApply } from './index.js'
import { POLICIES } from './policies/index.js'

const big = (n: number) => 'x'.repeat(n)

/** Anthropic shape: one user prompt then `n` tool rounds of ~1000 tokens each. */
function anthropicAgent(n: number, withThinking = false): Message[] {
  const out: Message[] = [{ role: 'user', content: 'start' }]
  for (let i = 0; i < n; i++) {
    out.push({ role: 'assistant', content: [...(withThinking ? [{ type: 'thinking', thinking: `t${i}`, signature: 's' }] : []), { type: 'tool_use', id: `t${i}`, name: 'f', input: {} }] as never })
    out.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: big(4000) }] as never })
  }
  return out
}

/** OpenAI chat / Responses chat view. */
function openaiAgent(n: number): Message[] {
  const out: Message[] = [{ role: 'user', content: 'start' }]
  for (let i = 0; i < n; i++) {
    out.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'f', arguments: '{}' } }] })
    out.push({ role: 'tool', tool_call_id: `c${i}`, content: big(4000) })
  }
  return out
}

const cfg = (c: Partial<CompactorConfig> & Pick<CompactorConfig, 'mode'>): CompactorConfig => ({
  policies: [{ id: 'clear-tool-results', enabled: true }],
  ...c,
})

interface Opts { messages?: Message[]; window?: number; compactor?: CompactorConfig; provider?: string; last?: boolean; responses?: boolean }
function mk(o: Opts): ProxyContext {
  const a = { model: 'a', weight: 2 }
  const b = { model: 'b', weight: 1 }
  const body = { model: 'r', messages: o.messages ?? openaiAgent(10) }
  const ctx = {
    router: { id: 'r', kind: 'router', ...(o.compactor ? { compactor: o.compactor } : {}) },
    request: body,
    original: o.responses ? { model: 'r', input: [] } : body,
    candidates: [a, b],
    attempt: { model: { id: 'a', provider: o.provider ?? 'openai', contextWindow: o.window }, candidate: o.last ? b : a },
    emit: vi.fn(),
    log: { warn: vi.fn() },
  } as unknown as ProxyContext
  return ctx
}
const entries = (ctx: ProxyContext, kind: string) =>
  (ctx.emit as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).filter((e) => e.message === kind).map((e) => e.details)
const check = (ctx: ProxyContext) => entries(ctx, 'compactor:check')[0]
const stepIds = (ctx: ProxyContext) => entries(ctx, 'compactor:step').map((s) => `${s.id}:${s.outcome}`)
const msgs = (ctx: ProxyContext) => ctx.request.messages as Message[]
const stubbed = (ctx: ProxyContext) => msgs(ctx).filter((m) => m.content === '[Old tool result content cleared]').length

afterEach(() => vi.restoreAllMocks())

describe('compactor.apply modes', () => {
  it('never: no rewrite, the context check still applies', async () => {
    const ctx = mk({ window: 8000, compactor: cfg({ mode: 'never' }) })
    const before = JSON.stringify(ctx.request)
    await compactorApply.run(ctx)
    expect(JSON.stringify(ctx.request)).toBe(before)
    expect(check(ctx)).toMatchObject({ outcome: 'skipped' })
    expect(ctx.skipAttempt).toBe('exceeds-context-window')
    expect(ctx.compactor).toBeUndefined()
  })

  it('if-needed: compacts only when the estimate is over the window', async () => {
    const over = mk({ window: 8000, compactor: cfg({ mode: 'if-needed' }) })
    await compactorApply.run(over)
    expect(check(over)).toMatchObject({ outcome: 'compacted', tokensBefore: 10002 })
    expect(estimateInputTokens(over.request)).toBeLessThanOrEqual(6400)

    const under = mk({ window: 12000, compactor: cfg({ mode: 'if-needed' }) }) // 10002 tokens: above the 80% target, below the window
    await compactorApply.run(under)
    expect(check(under)).toMatchObject({ outcome: 'fits' })
    expect(stepIds(under)).toEqual([])
    expect(stubbed(under)).toBe(0)
  })

  it('over-threshold: compacts as soon as the estimate passes the target', async () => {
    const ctx = mk({ window: 12000, compactor: cfg({ mode: 'over-threshold' }) })
    await compactorApply.run(ctx)
    expect(check(ctx)).toMatchObject({ outcome: 'compacted' })
    expect(stubbed(ctx)).toBe(7)
    const high = mk({ window: 20000, compactor: cfg({ mode: 'over-threshold', targetPercent: 80 }) }) // 10002 < 16000
    await compactorApply.run(high)
    expect(stepIds(high)).toEqual([])
    expect(check(high)).toMatchObject({ outcome: 'fits' })
  })

  it('over-threshold honours targetPercent', async () => {
    const ctx = mk({ window: 20000, compactor: cfg({ mode: 'over-threshold', targetPercent: 50 }) })
    await compactorApply.run(ctx)
    expect(check(ctx)).toMatchObject({ outcome: 'compacted', target: 10000 })
  })

  it('always: every enabled, allowed step is visited, none stops early, on a small prompt too', async () => {
    const ctx = mk({
      messages: openaiAgent(5),
      window: 100000,
      compactor: cfg({ mode: 'always', allowedClasses: ['lossless', 'recoverable', 'lossy'], policies: [{ id: 'clear-tool-results', enabled: true }, { id: 'condense', enabled: true }, { id: 'truncate-oldest', enabled: true }] }),
    })
    await compactorApply.run(ctx)
    expect(stepIds(ctx)).toEqual(['clear-tool-results:applied', 'condense:noop', 'truncate-oldest:noop'])
    expect(stubbed(ctx)).toBe(2)
  })

  it('always without a context window still runs the window-independent steps', async () => {
    const ctx = mk({ compactor: cfg({ mode: 'always', policies: [{ id: 'clear-tool-results', enabled: true }] }) })
    await compactorApply.run(ctx)
    expect(check(ctx)).toMatchObject({ outcome: 'compacted' })
    expect(ctx.skipAttempt).toBeUndefined()
  })

  it('does nothing when the mode is on but every policy is disabled', async () => {
    const ctx = mk({ window: 8000, compactor: cfg({ mode: 'if-needed', policies: [{ id: 'clear-tool-results', enabled: false }] }) })
    await compactorApply.run(ctx)
    expect(check(ctx)).toMatchObject({ outcome: 'skipped' })
    expect(ctx.compactor).toBeUndefined()
  })
})

describe('compactor.apply policies', () => {
  const all: CompactorConfig['policies'] = [
    { id: 'clear-tool-results', enabled: true },
    { id: 'condense', enabled: true },
    { id: 'truncate-oldest', enabled: true },
  ]

  it('runs steps in list order and stops at the first that gets under the target', async () => {
    const ctx = mk({ window: 8000, compactor: cfg({ mode: 'if-needed', policies: all, allowedClasses: ['lossless', 'recoverable', 'lossy'] }) })
    await compactorApply.run(ctx)
    expect(stepIds(ctx)).toEqual(['clear-tool-results:applied'])
    expect(ctx.compactor!.steps).toHaveLength(1)
  })

  it('follows the configured order, not the catalog order', async () => {
    const ctx = mk({ window: 8000, compactor: cfg({ mode: 'if-needed', allowedClasses: ['lossless', 'recoverable', 'lossy'], policies: [{ id: 'truncate-oldest', enabled: true }, { id: 'clear-tool-results', enabled: true }] }) })
    await compactorApply.run(ctx)
    expect(stepIds(ctx)).toEqual(['truncate-oldest:applied'])
  })

  it('passes to the next step when one is not enough', async () => {
    const ctx = mk({ window: 8000, compactor: cfg({ mode: 'if-needed', allowedClasses: ['lossless', 'recoverable', 'lossy'], policies: [{ id: 'clear-tool-results', enabled: true, keep: 9 }, { id: 'truncate-oldest', enabled: true }] }) })
    await compactorApply.run(ctx)
    expect(stepIds(ctx)).toEqual(['clear-tool-results:applied', 'truncate-oldest:applied'])
    expect(check(ctx).outcome).toBe('compacted')
  })

  it('class gate: lossy policies are skipped-class by default, in the trace and the stat', async () => {
    const ctx = mk({ window: 8000, compactor: cfg({ mode: 'if-needed', policies: [{ id: 'truncate-oldest', enabled: true }, { id: 'llm-summary', enabled: true }] }) })
    await compactorApply.run(ctx)
    expect(stepIds(ctx)).toEqual(['truncate-oldest:skipped-class', 'llm-summary:skipped-class'])
    expect(ctx.compactor!.steps.map((s) => s.outcome)).toEqual(['skipped-class', 'skipped-class'])
    expect(stubbed(ctx)).toBe(0)
    expect(msgs(ctx)).toHaveLength(21)
  })

  it('class gate: allowedClasses without recoverable skips clear-tool-results and condense', async () => {
    const ctx = mk({ window: 8000, compactor: cfg({ mode: 'if-needed', allowedClasses: ['lossless'], policies: all }) })
    await compactorApply.run(ctx)
    expect(stepIds(ctx)).toEqual(['clear-tool-results:skipped-class', 'condense:skipped-class', 'truncate-oldest:skipped-class'])
  })

  it('llm-summary without a summary model fails open (the detailed cases live in llm-summary.test.ts)', async () => {
    const ctx = mk({ window: 8000, compactor: cfg({ mode: 'if-needed', allowedClasses: ['lossy'], policies: [{ id: 'llm-summary', enabled: true }] }) })
    await compactorApply.run(ctx)
    expect(entries(ctx, 'compactor:step')[0]).toMatchObject({ id: 'llm-summary', outcome: 'failed', reason: 'summary-model-not-configured' })
  })

  it('a disabled step is traced as skipped and never counted in the stat', async () => {
    const ctx = mk({ window: 8000, compactor: cfg({ mode: 'if-needed', policies: [{ id: 'condense', enabled: false }, { id: 'clear-tool-results', enabled: true }] }) })
    await compactorApply.run(ctx)
    expect(entries(ctx, 'compactor:step')[0]).toMatchObject({ id: 'condense', outcome: 'skipped', reason: 'disabled' })
    expect(ctx.compactor!.steps.map((s) => s.id)).toEqual(['clear-tool-results'])
  })

  it('fail open: a throwing policy is reported failed, the request is untouched and the next step runs', async () => {
    vi.spyOn(POLICIES, 'condense').mockImplementation(() => { throw new Error('boom') })
    const ctx = mk({ window: 8000, compactor: cfg({ mode: 'if-needed', policies: [{ id: 'condense', enabled: true }, { id: 'clear-tool-results', enabled: true }] }) })
    // POLICIES is looked up per call, so the spy on the map entry is what runs
    POLICIES.condense = () => { throw new Error('boom') }
    await compactorApply.run(ctx)
    expect(stepIds(ctx)).toEqual(['condense:failed', 'clear-tool-results:applied'])
    expect(entries(ctx, 'compactor:step')[0]).toMatchObject({ reason: 'boom' })
  })

  it('a policy that does not shrink the request is dropped (no-gain)', async () => {
    const ctx = mk({ window: 8000, compactor: cfg({ mode: 'if-needed', policies: [{ id: 'condense', enabled: true }] }) })
    POLICIES.condense = ({ messages }) => [...messages, { role: 'user', content: 'more' }]
    const before = msgs(ctx).length
    await compactorApply.run(ctx)
    expect(entries(ctx, 'compactor:step')[0]).toMatchObject({ outcome: 'noop', reason: 'no-gain' })
    expect(msgs(ctx)).toHaveLength(before)
  })
})

describe('compactor.apply outcomes', () => {
  it('target-missed: within the window but over the target', async () => {
    // 3 results kept (3000 tokens) + the rest stubbed ~ 3100 > target 2500, <= window 4000
    const ctx = mk({ window: 4000, compactor: cfg({ mode: 'if-needed', targetPercent: 62 }) })
    await compactorApply.run(ctx)
    expect(check(ctx)).toMatchObject({ outcome: 'target-missed', target: 2480 })
    expect(ctx.skipAttempt).toBeUndefined()
    expect(ctx.compactor!.outcome).toBe('target-missed')
  })

  it('over the window with a later candidate: skipped, the stat is kept for the trace', async () => {
    const ctx = mk({ window: 2000, compactor: cfg({ mode: 'if-needed' }) })
    await compactorApply.run(ctx)
    expect(check(ctx)).toMatchObject({ outcome: 'skipped', reason: 'exceeds-context-window' })
    expect(ctx.skipAttempt).toBe('exceeds-context-window')
  })

  it('over the window on the last candidate: the compacted request is sent, outcome unchecked/last-candidate', async () => {
    const ctx = mk({ window: 2000, last: true, compactor: cfg({ mode: 'if-needed' }) })
    await compactorApply.run(ctx)
    expect(check(ctx)).toMatchObject({ outcome: 'unchecked', reason: 'last-candidate' })
    expect(ctx.skipAttempt).toBeUndefined()
    expect(stubbed(ctx)).toBe(7)
  })

  it('context check off + compaction on: still compacts, and sends anyway when it cannot fit', async () => {
    const ctx = mk({ window: 2000, compactor: cfg({ mode: 'if-needed', contextCheck: false }) })
    await compactorApply.run(ctx)
    expect(stubbed(ctx)).toBe(7)
    expect(check(ctx)).toMatchObject({ outcome: 'target-missed', reason: 'over-window' })
    expect(ctx.skipAttempt).toBeUndefined()
  })

  it('records the stat on ctx.compactor and only when the compactor acted', async () => {
    const ctx = mk({ window: 8000, compactor: cfg({ mode: 'if-needed' }) })
    await compactorApply.run(ctx)
    expect(ctx.compactor).toMatchObject({ modelId: 'a', contextWindow: 8000, target: 6400, tokensBefore: 10002, outcome: 'compacted', steps: [{ id: 'clear-tool-results', outcome: 'applied', tokensBefore: 10002 }] })
    expect(ctx.compactor!.tokensAfter).toBe(estimateInputTokens(ctx.request))
    const fits = mk({ window: 80000, compactor: cfg({ mode: 'if-needed' }) })
    await compactorApply.run(fits)
    expect(fits.compactor).toBeUndefined()
  })

  it('check payload carries tokensBefore/tokensAfter when compaction ran, and not otherwise', async () => {
    const ctx = mk({ window: 8000, compactor: cfg({ mode: 'if-needed' }) })
    await compactorApply.run(ctx)
    expect(check(ctx)).toMatchObject({ tokensBefore: 10002, tokensAfter: estimateInputTokens(ctx.request) })
    const fits = mk({ window: 80000 })
    await compactorApply.run(fits)
    expect(check(fits)).not.toHaveProperty('tokensBefore')
  })

  it('does not run on an orchestrator-level or passthrough router', async () => {
    for (const kind of ['orchestrator', 'passthrough']) {
      const ctx = mk({ window: 8000, compactor: cfg({ mode: 'always' }) })
      ;(ctx.router as { kind: string }).kind = kind
      await compactorApply.run(ctx)
      expect(ctx.emit).not.toHaveBeenCalled()
      expect(stubbed(ctx)).toBe(0)
    }
  })
})

describe('compactor.apply snapshot / restore across attempts', () => {
  async function twoAttempts(shape: 'openai' | 'anthropic' | 'responses') {
    const messages = shape === 'anthropic' ? anthropicAgent(10) : openaiAgent(10)
    const pristine = structuredClone(messages)
    const ctx = mk({ messages, window: 2000, responses: shape === 'responses', compactor: cfg({ mode: 'if-needed', allowedClasses: ['lossless', 'recoverable', 'lossy'], policies: [{ id: 'clear-tool-results', enabled: true }, { id: 'truncate-oldest', enabled: true }] }) })
    const original = estimateInputTokens(ctx.request)
    await compactorApply.run(ctx) // attempt 1: small window, compacted, still skipped or compacted
    const afterFirst = estimateInputTokens(ctx.request)
    // attempt 2: another candidate with a huge window and the request must be the untouched one
    const b = ctx.candidates![1]!
    ctx.skipAttempt = undefined
    ctx.attempt = { model: { id: 'b', provider: 'openai', contextWindow: 1_000_000 } as never, candidate: b }
    ;(ctx.emit as ReturnType<typeof vi.fn>).mockClear()
    await compactorApply.run(ctx)
    return { ctx, pristine, original, afterFirst }
  }

  for (const shape of ['openai', 'anthropic', 'responses'] as const) {
    it(`${shape}: the next attempt starts from the pristine request and sees the original estimate`, async () => {
      const { ctx, pristine, original, afterFirst } = await twoAttempts(shape)
      expect(afterFirst).toBeLessThan(original)
      expect(msgs(ctx)).toEqual(pristine)
      expect(check(ctx)).toMatchObject({ outcome: 'fits', estimatedTokens: original })
      expect(ctx.compactor).toBeUndefined()
    })
  }

  it('the restore reaches ctx.original when it is the same object as ctx.request (chat and Anthropic lanes)', async () => {
    const { ctx, pristine } = await twoAttempts('anthropic')
    expect(ctx.original).toBe(ctx.request)
    expect((ctx.original as { messages: Message[] }).messages).toEqual(pristine)
  })

  it('responses lane: only the chat view is rewritten, the decoded Responses body is left alone', async () => {
    const ctx = mk({ window: 8000, responses: true, compactor: cfg({ mode: 'if-needed' }) })
    const original = JSON.stringify(ctx.original)
    await compactorApply.run(ctx)
    expect(stubbed(ctx)).toBe(7)
    expect(JSON.stringify(ctx.original)).toBe(original)
  })

  it('the snapshot is not shared with what policies rewrite (a third attempt restores again)', async () => {
    const { ctx, pristine } = await twoAttempts('openai')
    ctx.attempt = { model: { id: 'a', provider: 'openai', contextWindow: 2000 } as never, candidate: ctx.candidates![0]! }
    await compactorApply.run(ctx)
    expect(ctx.compactorSnapshot!.messages).toEqual(pristine)
    expect(ctx.compactor).toBeDefined()
    expect(estimateInputTokens(ctx.request)).toBeLessThan(estimateInputTokens({ messages: pristine }))
  })

  it('takes no snapshot when nothing was rewritten', async () => {
    const ctx = mk({ window: 80000, compactor: cfg({ mode: 'if-needed' }) })
    await compactorApply.run(ctx)
    expect(ctx.compactorSnapshot).toBeUndefined()
  })
})

describe('compactor.apply Anthropic thinking', () => {
  const thinkingCfg = cfg({ mode: 'if-needed' })
  const thinkingBlocks = (ctx: ProxyContext) => msgs(ctx).flatMap((m) => (Array.isArray(m.content) ? (m.content as { type?: string }[]) : [])).filter((b) => b.type === 'thinking' || b.type === 'redacted_thinking').length

  for (const provider of ['anthropic', 'anthropic-oauth']) {
    it(`${provider}: strips every thinking block when compaction rewrote the request`, async () => {
      const ctx = mk({ messages: anthropicAgent(10, true), window: 8000, provider, compactor: thinkingCfg })
      await compactorApply.run(ctx)
      expect(thinkingBlocks(ctx)).toBe(0)
      expect(check(ctx)).toMatchObject({ outcome: 'compacted', thinkingStripped: 10 })
      // tool_use survived next to the removed thinking block: no empty assistant message
      expect(msgs(ctx).filter((m) => m.role === 'assistant').every((m) => (m.content as unknown[]).length > 0)).toBe(true)
    })
  }

  it('leaves thinking blocks alone for other providers and when nothing was compacted', async () => {
    const other = mk({ messages: anthropicAgent(10, true), window: 8000, provider: 'openai', compactor: thinkingCfg })
    await compactorApply.run(other)
    expect(thinkingBlocks(other)).toBe(10)
    const fits = mk({ messages: anthropicAgent(10, true), window: 80000, provider: 'anthropic', compactor: thinkingCfg })
    await compactorApply.run(fits)
    expect(thinkingBlocks(fits)).toBe(10)
    expect(check(fits)).not.toHaveProperty('thinkingStripped')
  })

  it('a later attempt on a non-Anthropic provider gets the thinking blocks back', async () => {
    const ctx = mk({ messages: anthropicAgent(10, true), window: 2000, provider: 'anthropic', compactor: thinkingCfg })
    await compactorApply.run(ctx)
    expect(thinkingBlocks(ctx)).toBe(0)
    ctx.skipAttempt = undefined
    ctx.attempt = { model: { id: 'b', provider: 'openai', contextWindow: 1_000_000 } as never, candidate: ctx.candidates![1]! }
    await compactorApply.run(ctx)
    expect(thinkingBlocks(ctx)).toBe(10)
  })
})
