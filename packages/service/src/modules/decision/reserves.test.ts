import { describe, it, expect, vi } from 'vitest'
import type { ModelConfig, RouterConfig, TraceEntry } from '@routerly/shared'
import { decideWithReserves, trackDecisionCall, type DecideReservesEnv } from './reserves.js'
import type { SafeDecision } from './types.js'

const dm = (id: string, extra: object = {}): ModelConfig =>
  ({ id, provider: 'typesafe', capabilities: { decision: true }, cost: { inputPerMillion: 1, outputPerMillion: 1 }, ...extra }) as unknown as ModelConfig
const chat = { id: 'chat', provider: 'openai', capabilities: {} } as unknown as ModelConfig
const router = { id: 'r1' } as RouterConfig
const ok: SafeDecision = { ok: true, result: { model: 'jev', inputTokens: 10, outputTokens: 2, latencyMs: 5, answers: {} } }
const fail = (error: string, timedOut = false): SafeDecision => ({ ok: false, error, latencyMs: 3, timedOut })

function setup(answers: SafeDecision[], over: Partial<DecideReservesEnv<string>> = {}, models = [dm('a'), dm('b'), chat]) {
  const decide = vi.fn(async (..._args: unknown[]) => answers.shift() ?? ok)
  const track = vi.fn(async (_r: unknown) => {})
  const env: DecideReservesEnv<string> = {
    router, timeoutMs: 2000, interpret: () => ({ ok: true, value: 'v' }),
    deps: { decide: decide as never, models: async () => models, track: track as never, requirements: async () => ({}) as never, limits: async () => {} },
    ...over,
  }
  const run = (ids: string[]) => decideWithReserves(ids, 'state', {}, env)
  return { run, decide, track, env }
}
const attemptsOf = (o: { attempts: { model: string; status: string }[] }) => o.attempts.map(a => [a.model, a.status])

describe('decideWithReserves', () => {
  it('a model refused by its budget is skipped, not called, and its refusal is not recorded twice (ROUT-1105)', async () => {
    const { BudgetExceededError } = await import('../reverse-proxy/execute.js')
    const limits = vi.fn(async (m: ModelConfig) => { if (m.id === 'a') throw new BudgetExceededError('a') })
    const { run, decide, track, env } = setup([ok])
    env.deps!.limits = limits as never
    const out = await run(['a', 'b'])
    expect(out).toMatchObject({ ok: true, model: 'b' })
    expect(attemptsOf(out)).toEqual([['a', 'skipped'], ['b', 'ok']])
    expect(out.attempts[0]).toMatchObject({ code: 'budget_exhausted' })
    expect(decide.mock.calls.map(c => (c[0] as ModelConfig).id)).toEqual(['b'])
    expect(track).toHaveBeenCalledTimes(1)
  })

  it('uses the reserve when the first fails, and records both calls', async () => {
    const emitted: TraceEntry[] = []
    const { run, track } = setup([fail('upstream 500'), ok], {
      emit: e => emitted.push(e), traceId: 't1', token: { id: 'tk' } as never, orchestratorId: 'o1',
    })
    const out = await run(['a', 'b'])
    expect(out).toMatchObject({ ok: true, model: 'b', value: 'v' })
    expect(attemptsOf(out)).toEqual([['a', 'failed'], ['b', 'ok']])
    expect(emitted.map(e => [e.message, e.details.totalCostUsd])).toEqual([['decision:error', 0], ['decision:ok', 0.000012]])
    const [first, second] = track.mock.calls.map(c => c[0] as Record<string, unknown>)
    expect(first).toMatchObject({ callType: 'routing', routerId: 'r1', outcome: 'error', errorMessage: 'upstream 500', inputTokens: 0, outputTokens: 0, latencyMs: 3, traceId: 't1', token: { id: 'tk' }, orchestratorId: 'o1' })
    expect(first).not.toHaveProperty('tokensUnknown')
    expect(second).toMatchObject({ callType: 'routing', outcome: 'success', inputTokens: 10, outputTokens: 2, latencyMs: 5 })
  })

  it('records a timeout as an error with no tokens and tries the reserve', async () => {
    const { run, track } = setup([fail('aborted', true), ok])
    expect(attemptsOf(await run(['a', 'b']))).toEqual([['a', 'timeout'], ['b', 'ok']])
    expect(track.mock.calls[0]![0]).toMatchObject({ outcome: 'error', inputTokens: 0 })
    expect(track.mock.calls[0]![0]).not.toHaveProperty('tokensUnknown')
  })

  it('skips models not found or not decisional', async () => {
    const { run, decide, track } = setup([ok])
    const out = await run(['gone', 'chat', 'a'])
    expect(attemptsOf(out)).toEqual([['gone', 'skipped'], ['chat', 'skipped'], ['a', 'ok']])
    expect(decide).toHaveBeenCalledTimes(1)
    expect(track).toHaveBeenCalledTimes(1)
  })

  it('never sends the state to a model the privacy requirements exclude', async () => {
    const eu = dm('b', { effectivePrivacy: { retention: { value: 'zero', source: 'operator', verifiedAt: '2026-01-01' } } })
    const { run, decide } = setup([ok], { privacy: { zeroRetention: true } }, [dm('a'), eu])
    const out = await run(['a', 'b'])
    expect(out.attempts[0]).toMatchObject({ model: 'a', status: 'skipped', code: 'privacy_ineligible' })
    expect(out.attempts[0]!.reason).toMatch(/^privacy_ineligible: a/)
    expect(decide.mock.calls.every(c => (c[0] as ModelConfig).id !== 'a')).toBe(true)
  })

  it('shares the budget among the models left, at least 500 ms and never more than what remains', async () => {
    const { run, decide } = setup([fail('x'), fail('y')], { timeoutMs: 4000 })
    await run(['a', 'b', 'a'])
    expect(decide).toHaveBeenCalledTimes(2) // the repeated id is asked once
    const share = (decide.mock.calls[0]![3] as { timeoutMs: number }).timeoutMs
    expect(share).toBeGreaterThan(1900)
    expect(share).toBeLessThanOrEqual(2000) // half of 4000: two distinct models
    const short = setup([ok], { timeoutMs: 300 })
    await short.run(['a', 'b'])
    expect((short.decide.mock.calls[0]![3] as { timeoutMs: number }).timeoutMs).toBeLessThanOrEqual(300)
  })

  it('asks no further model once the budget is over', async () => {
    const { run, env, decide } = setup([], { timeoutMs: 20 })
    env.deps!.decide = (async () => { await new Promise(r => setTimeout(r, 40)); return fail('slow', true) }) as never
    const out = await run(['a', 'b'])
    expect(out).toMatchObject({ ok: false, code: 'timeout', message: 'slow' })
    expect(out.attempts[0]).toMatchObject({ code: 'timeout' })
    expect(attemptsOf(out)).toEqual([['a', 'timeout']])
    expect(decide).not.toHaveBeenCalled()
  })

  it('a refused answer goes to the reserve; all refused gives the last reason', async () => {
    let n = 0
    const one = setup([ok, ok], { interpret: () => (n++ === 0 ? { ok: false, reason: 'unusable' } : { ok: true, value: 'v' }) })
    expect(attemptsOf(await one.run(['a', 'b']))).toEqual([['a', 'failed'], ['b', 'ok']])
    const none = setup([ok, ok], { interpret: () => ({ ok: false, reason: 'unusable' }) })
    expect(await none.run(['a', 'b'])).toMatchObject({ ok: false, code: 'unusable_answer', message: 'unusable', attempts: [{ code: 'unusable_answer' }, { code: 'unusable_answer' }] })
  })

  it('does not wait for the record: a slow or failing write changes nothing', async () => {
    const hang = setup([ok], { timeoutMs: 500 })
    hang.env.deps!.track = (() => new Promise(() => {})) as never
    expect(await hang.run(['a'])).toMatchObject({ ok: true, attempts: [{ status: 'ok' }] })
    const broken = setup([ok])
    broken.env.deps!.track = (async () => { throw new Error('disk full') }) as never
    expect(await broken.run(['a'])).toMatchObject({ ok: true })
    await expect(trackDecisionCall(dm('a'), ok, { routerId: 'r1' }, (() => { throw new Error('sync') }) as never)).resolves.toBeUndefined()
  })

  it('never throws: no model, unreadable models or requirements', async () => {
    expect(await setup([]).run([])).toMatchObject({ ok: false, code: 'no_model', message: 'no decision model configured', attempts: [] })
    const m = setup([])
    m.env.deps!.models = async () => { throw new Error('config unreadable') }
    expect(await m.run(['a'])).toMatchObject({ ok: false, message: 'config unreadable' })
    const r = setup([])
    r.env.deps!.requirements = async () => { throw new Error('no profile') }
    expect(await r.run(['a'])).toMatchObject({ ok: false, message: 'no profile' })
  })
})

describe('decideWithReserves: resilience of the decision models (ROUT-1086)', () => {
  it('a model in cooldown is not asked: the reserve answers, the attempt carries the code cooldown', async () => {
    const { InMemoryResilienceStore } = await import('../resilience/store.js')
    const { setResilienceStore } = await import('../resilience/index.js')
    const store = new InMemoryResilienceStore()
    store.record({ level: 'connection', id: 'a' }, { category: 'rate-limit', retryAfterMs: 60_000 })
    setResilienceStore(store)
    try {
      const { run, decide } = setup([ok], {}, [dm('a', { connectionId: 'a' }), dm('b', { connectionId: 'b' })])
      const out = await run(['a', 'b'])
      expect(out).toMatchObject({ ok: true, model: 'b' })
      expect(decide).toHaveBeenCalledTimes(1)
      expect(out.attempts.map(a => [a.model, a.status, a.code])).toEqual([['a', 'skipped', 'cooldown'], ['b', 'ok', undefined]])
    } finally {
      setResilienceStore(undefined)
    }
  })

  it('the whole chain in cooldown: no call, the outcome says cooldown', async () => {
    const { InMemoryResilienceStore } = await import('../resilience/store.js')
    const { setResilienceStore } = await import('../resilience/index.js')
    const store = new InMemoryResilienceStore()
    store.record({ level: 'connection', id: 'a' }, { category: 'rate-limit', retryAfterMs: 60_000 })
    store.record({ level: 'connection', id: 'b' }, { category: 'quota', retryAfterMs: 60_000 })
    setResilienceStore(store)
    try {
      const { run, decide } = setup([ok], {}, [dm('a', { connectionId: 'a' }), dm('b', { connectionId: 'b' })])
      const out = await run(['a', 'b'])
      expect(decide).not.toHaveBeenCalled()
      expect(out).toMatchObject({ ok: false, code: 'cooldown' })
    } finally {
      setResilienceStore(undefined)
    }
  })

  it('a decision fault is recorded on the connection of the decision model, a timeout is not', async () => {
    const { InMemoryResilienceStore } = await import('../resilience/store.js')
    const { setResilienceStore } = await import('../resilience/index.js')
    const store = new InMemoryResilienceStore()
    setResilienceStore(store)
    try {
      const { run } = setup([{ ok: false, error: 'HTTP 429', latencyMs: 2, timedOut: false, fault: { category: 'rate-limit', retryAfterMs: 30_000 } }, { ok: false, error: 'aborted', latencyMs: 2, timedOut: true }], {}, [dm('a', { connectionId: 'a' }), dm('b', { connectionId: 'b' })])
      await run(['a'])
      expect(store.snapshot().entries.find(e => e.key.id === 'a')?.cooldownUntil).toBeGreaterThan(Date.now())
      await run(['b'])
      expect(store.snapshot().entries.find(e => e.key.id === 'b')).toBeUndefined()
    } finally {
      setResilienceStore(undefined)
    }
  })
})
