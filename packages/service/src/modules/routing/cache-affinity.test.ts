import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_PATHS } from '../../lib/paths.js'

// inertia in `always` mode (ROUT-1214): the real router and the real conversation cache. Only the data around them is faked:
// config, limits, the resilience filter, and the policies that ask a model (spies) or whose answer the test needs to choose (health).
const H = vi.hoisted(() => ({
  remotePrefer: 'c',
  health: { demotes: [] as string[], excludes: [] as string[] },
  resil: { excluded: [] as string[], demoted: [] as string[] },
}))
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({ isAllowed: vi.fn(), getViolatedLimits: vi.fn(), getLimitUsageSnapshot: vi.fn(), getConnectionQuotaWindows: vi.fn() }))
vi.mock('../resilience/filter.js', () => ({
  filterAvailable: vi.fn((cands: { model: { id: string } }[]) => ({
    available: cands.filter(c => !H.resil.excluded.includes(c.model.id)).map(c => (H.resil.demoted.includes(c.model.id) ? { ...c, resilienceDemoted: true } : c)),
    excluded: cands.filter(c => H.resil.excluded.includes(c.model.id)).map(c => ({ modelId: c.model.id, level: 'model', reason: 'cooldown' })),
  })),
}))
const remote = (c: { candidates: { model: { id: string } }[] }) => ({ routing: c.candidates.map(x => ({ model: x.model.id, point: x.model.id === H.remotePrefer ? 1 : 0 })) })
vi.mock('./policies/llm.js', () => ({ llmPolicy: vi.fn(async (c: never) => remote(c)) }))
vi.mock('./policies/decision.js', () => ({ decisionPolicy: vi.fn(async (c: never) => remote(c)) }))
vi.mock('./policies/semantic-intent.js', () => ({ semanticIntentPolicy: vi.fn(async (c: never) => remote(c)) }))
vi.mock('./policies/health.js', () => ({
  healthPolicy: vi.fn(async (c: { candidates: { model: { id: string } }[] }) => ({
    routing: c.candidates.map(x => ({ model: x.model.id, point: 0.5 })), demotes: H.health.demotes, excludes: H.health.excludes,
  })),
}))

import { routeRequest, type RouteResult } from './router.js'
import { readConfig } from '../config/loader.js'
import { isAllowed, getViolatedLimits } from '../budget/budget.js'
import { llmPolicy } from './policies/llm.js'
import { decisionPolicy } from './policies/decision.js'
import { semanticIntentPolicy } from './policies/semantic-intent.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import { attachConversationTurn, beginConversationTurn, resetConversationCache, settleConversationTurn, type ConversationTurn } from './conversationCache.js'
import type { ModelConfig, RouterConfig, RoutingPolicy, TraceEntry } from '@routerly/shared'

const base = { inputPerMillion: 3, outputPerMillion: 15, cachePerMillion: 0.3, cacheWritePerMillion: 3.75 }
// a: full price, b: slightly cheaper (a switch does not pay), c: much cheaper (a switch pays). `cheapest` alone ranks c, b, a.
const FACTOR: Record<string, number> = { a: 1, b: 0.9, c: 0.05, d: 0.5 }
const scaled = (f: number) => Object.fromEntries(Object.entries(base).map(([k, v]) => [k, v * f]))
const model = (id: string): ModelConfig => ({ id, name: id, provider: 'anthropic', endpoint: 'https://api.anthropic.com/v1', cost: scaled(FACTOR[id] ?? 1) as never, contextWindow: 200_000 })

const P = (type: RoutingPolicy['type'], config?: Record<string, unknown>): RoutingPolicy => ({ type, enabled: true, ...(config ? { config } : {}) })
const always = P('inertia', { mode: 'always' })
const cheapest = P('cheapest')
const MIN = 60_000

beforeEach(async () => {
  vi.clearAllMocks(); resetConversationCache()
  vi.spyOn(CONFIG_PATHS, 'conversationCache', 'get').mockReturnValue(join(await mkdtemp(join(tmpdir(), 'cc-')), 'conversation-cache.json'))
  H.remotePrefer = 'c'; H.health = { demotes: [], excludes: [] }; H.resil = { excluded: [], demoted: [] }
})

interface Opts {
  ids?: string[]
  /** Model that served the previous turn; null = no previous turn. */
  held?: string | null
  ageMs?: number
  limited?: string[]
  /** Models whose connection declares no zero retention while the request requires it. */
  privacyOut?: string[]
  router?: Partial<RouterConfig>
  requestModel?: string
  identity?: 'conversation' | 'none'
  compacted?: boolean
}

async function turn(policies: RoutingPolicy[], o: Opts = {}): Promise<{ res: RouteResult; turn: ConversationTurn | undefined; request: object }> {
  const ids = o.ids ?? ['a', 'b', 'c']
  const { instances, connections } = splitModelsIntoInstancesConnections(ids.map(model))
  const fresh = new Date().toISOString().slice(0, 10)
  const conns = o.privacyOut ? connections.map(c => (o.privacyOut!.some(id => c.id === `conn-${id}`) ? c : { ...c, privacy: { retention: { value: 'zero', source: 'verified', verifiedAt: fresh } } })) : connections
  vi.mocked(readConfig).mockImplementation(async (key: string) => (key === 'connections' ? conns : key === 'instances' ? instances : []) as never)
  vi.mocked(isAllowed).mockImplementation((async (m: { id: string }) => !(o.limited ?? []).includes(m.id)) as never)
  vi.mocked(getViolatedLimits).mockResolvedValue([{ metric: 'cost', window: 'day', value: 1, current: 2, remaining: 0 }] as never)
  const router = { id: 'r1214', name: 'r', tokens: [], members: [], models: ids.map(m => ({ modelId: m })), policies, ...o.router } as RouterConfig
  const now = Date.now()
  const conv = o.identity === 'none' ? undefined : 'conv'
  const held = o.held === undefined ? 'a' : o.held
  if (held && conv) {
    const first = { model: 'auto', messages: [{ role: 'user', content: 'task one' }] }
    const t1 = beginConversationTurn(router.id, undefined, conv, first as never, now - (o.ageMs ?? MIN))!
    t1.persist = true
    settleConversationTurn(t1, { model: held, cacheTokens: 100_000, compacted: false }, now - (o.ageMs ?? MIN))
    if (o.compacted) settleConversationTurn(t1, { model: held, cacheTokens: 0, compacted: true }, now - (o.ageMs ?? MIN) + 1)
  }
  const request = o.identity === 'none'
    ? { model: o.requestModel ?? 'auto', messages: [{ role: 'system', content: 'no user input' }] }
    : { model: o.requestModel ?? 'auto', messages: [{ role: 'user', content: 'task one' }, { role: 'assistant', content: 'done' }, { role: 'user', content: 'task two' }] }
  const t2 = beginConversationTurn(router.id, undefined, conv, request as never, now)
  if (t2) attachConversationTurn(request, t2)
  const emitted: TraceEntry[] = []
  const routed = await routeRequest(request as never, router, undefined, e => emitted.push(e), undefined, undefined, conv, {} as never, o.privacyOut ? { zeroRetention: true } : undefined)
  // Entries only streamed (router:demotes) and those the result carries, as one list.
  const res = { ...routed, trace: [...routed.trace, ...emitted.filter(e => !routed.trace.includes(e))] }
  return { res, turn: t2, request }
}

const entry = (res: RouteResult, message: string) => res.trace.find(t => t.message === message)?.details as Record<string, any> | undefined
const order = (res: RouteResult) => res.models.map(m => m.model)
const remoteCalls = () => vi.mocked(llmPolicy).mock.calls.length + vi.mocked(decisionPolicy).mock.calls.length + vi.mocked(semanticIntentPolicy).mock.calls.length
const REMOTE = [P('llm'), P('decision'), P('semantic-intent')]

describe('inertia always: the held model is a constraint (ROUT-1214)', () => {
  it('keeps the model that served the conversation, with a trace; nothing that asks a model is called', async () => {
    const { res, turn: t } = await turn([...REMOTE, always, cheapest])
    expect(order(res)[0]).toBe('a')
    expect(remoteCalls()).toBe(0)
    expect(entry(res, 'router:cache-affinity')).toMatchObject({ note: 'kept', model: 'a', skippedPolicies: ['llm', 'decision', 'semantic-intent'] })
    expect(entry(res, 'router:result')).toMatchObject({ note: 'cache_affinity_kept' })
    expect(t!.pin).toEqual({ held: 'a' })
  })

  it('without always the same router is decided by the policies that ask a model', async () => {
    const { res } = await turn([...REMOTE, P('inertia'), cheapest])
    expect(remoteCalls()).toBe(3)
    expect(order(res)[0]).toBe('c')
    expect(entry(res, 'router:cache-affinity')).toBeUndefined()
  })

  it('reserves follow the local policies: [cheapest, inertia(always)] puts the cheapest after the held model', async () => {
    const { res } = await turn([cheapest, always])
    expect(order(res)).toEqual(['a', 'c', 'b'])
  })

  it('a reserve demoted by a policy goes after the others; the weights stay positional over the whole list', async () => {
    H.health.demotes = ['c']
    const { res } = await turn([...REMOTE, always, cheapest, P('health')])
    expect(order(res)).toEqual(['a', 'b', 'c'])
    expect(entry(res, 'router:policies')!.policies.map((p: { type: string; weight: number }) => [p.type, p.weight])).toEqual([['llm', 6], ['decision', 5], ['semantic-intent', 4], ['inertia', 3], ['cheapest', 2], ['health', 1]])
    expect(entry(res, 'policy:result:cheapest')!.weight).toBe(2)
    expect(res.trace.some(t => t.message === 'policy:result:llm')).toBe(false)
    expect(entry(res, 'policy:result:inertia')!.routing.find((e: { model: string }) => e.model === 'a').detail).toMatchObject({ cachedModel: 'a' })
  })

  it('a reserve with an open breaker goes last', async () => {
    H.resil.demoted = ['b']
    const { res } = await turn([cheapest, always])
    expect(order(res)).toEqual(['a', 'c', 'b'])
    expect(entry(res, 'router:demotes')!.demoted).toEqual({ b: ['resilience'] })
  })

  it('the state lasts one hour: a turn 30 minutes later still holds the model, past an hour it does not', async () => {
    expect(order((await turn([...REMOTE, always, cheapest], { ageMs: 30 * MIN })).res)[0]).toBe('a')
    const late = await turn([...REMOTE, always, cheapest], { ageMs: 61 * MIN })
    expect(entry(late.res, 'router:cache-affinity')).toMatchObject({ note: 'not_applied', reason: 'no_state' })
    expect(order(late.res)[0]).toBe('c')
  })
})

describe('inertia always: release', () => {
  const released = (res: RouteResult) => entry(res, 'router:cache-affinity')

  it.each<[string, Opts]>([
    ['limit', { limited: ['a'] }],
    ['privacy', { privacyOut: ['a'] }],
    ['model_unavailable', { held: 'z' }],
  ])('%s: the model is released and the policies that ask a model decide', async (reason, opts) => {
    const { res, turn: t } = await turn([...REMOTE, always, cheapest], opts)
    expect(released(res)).toMatchObject({ note: 'released', reason })
    expect(t!.pin).toEqual({ held: opts.held ?? 'a', released: reason })
    expect(remoteCalls()).toBe(3)
    expect(order(res)[0]).toBe('c')
    expect(order(res)).not.toContain(opts.held === 'z' ? 'z' : opts.limited?.[0] ?? opts.privacyOut?.[0] ?? 'none')
  })

  it('resilience: a model excluded by the pre-filter, and one whose breaker is open', async () => {
    H.resil.excluded = ['a']
    expect(released((await turn([...REMOTE, always, cheapest])).res)).toMatchObject({ reason: 'resilience' })
    H.resil = { excluded: [], demoted: ['a'] }
    const { res, turn: t } = await turn([...REMOTE, always, cheapest])
    expect(released(res)).toMatchObject({ reason: 'resilience' })
    expect(t!.pin?.released).toBe('resilience')
    expect(order(res).at(-1)).toBe('a')
  })

  it('excluded by a policy: released, then everything is scored', async () => {
    H.health.excludes = ['a']
    const { res, turn: t } = await turn([...REMOTE, always, cheapest, P('health')])
    expect(released(res)).toMatchObject({ note: 'released', reason: 'excluded_by_policy' })
    expect(t!.pin?.released).toBe('excluded_by_policy')
    expect(remoteCalls()).toBe(3)
    expect(order(res)).not.toContain('a')
  })

  it('demoted by a policy: released with the policies that demoted it', async () => {
    H.health.demotes = ['a']
    const { res, turn: t } = await turn([...REMOTE, always, cheapest, P('health')])
    expect(released(res)).toMatchObject({ note: 'released', reason: 'demoted', policies: ['health'] })
    expect(t!.pin?.released).toBe('demoted')
    expect(remoteCalls()).toBe(3)
    expect(order(res)[0]).toBe('c')
    expect(order(res).at(-1)).toBe('a')
  })

  it('client model: with model-preference on, a client that names another model releases the hold', async () => {
    H.remotePrefer = 'b'
    const { res, turn: t } = await turn([...REMOTE, always, P('model-preference'), cheapest], { requestModel: 'b' })
    expect(released(res)).toMatchObject({ note: 'released', reason: 'client_model' })
    expect(t!.pin?.released).toBe('client_model')
    expect(order(res)[0]).toBe('b')
    // naming the held model keeps it; without model-preference the name is ignored
    expect(entry((await turn([...REMOTE, always, P('model-preference'), cheapest], { requestModel: 'a' })).res, 'router:cache-affinity')).toMatchObject({ note: 'kept' })
    expect(entry((await turn([...REMOTE, always, cheapest], { requestModel: 'b' })).res, 'router:cache-affinity')).toMatchObject({ note: 'kept' })
  })

  it('a single valid candidate left by the limit: served, and the release is traced', async () => {
    const { res, turn: t } = await turn([always, cheapest], { ids: ['a', 'b'], limited: ['a'] })
    expect(order(res)).toEqual(['b'])
    expect(released(res)).toMatchObject({ note: 'released', reason: 'limit' })
    expect(t!.pin).toEqual({ held: 'a', released: 'limit' })
  })

  it('route preview and simulation read the memory and never write it', async () => {
    const { turn: t } = await turn([always, cheapest], { limited: ['a'] })
    expect(t!.pin?.released).toBe('limit')
    // a routed turn that released the model has not changed what the conversation remembers
    const next = { model: 'auto', messages: [{ role: 'user', content: 'task one' }, { role: 'assistant', content: 'done' }, { role: 'user', content: 'task two' }] }
    expect(beginConversationTurn('r1214', undefined, 'conv', next as never)!.last?.model).toBe('a')
  })
})

describe('inertia always: where it does not apply', () => {
  const applied = (res: RouteResult) => entry(res, 'router:cache-affinity')

  it('first turn: no state, scored as usual', async () => {
    const { res } = await turn([...REMOTE, always, cheapest], { held: null })
    expect(applied(res)).toMatchObject({ note: 'not_applied', reason: 'no_state' })
    expect(remoteCalls()).toBe(3)
  })

  it('a compacted history was forgotten', async () => {
    const { res } = await turn([...REMOTE, always, cheapest], { compacted: true })
    expect(applied(res)).toMatchObject({ note: 'not_applied', reason: 'no_state' })
  })

  it('a request that cannot be identified is scored as usual', async () => {
    const { res } = await turn([...REMOTE, always, cheapest], { identity: 'none' })
    expect(applied(res)).toMatchObject({ note: 'not_applied', reason: 'no_identity' })
    expect(remoteCalls()).toBe(3)
  })

  it('a failed call leaves the state as it was: the next turn still holds the model', async () => {
    const first = await turn([always, cheapest])
    expect(order(first.res)[0]).toBe('a')
    // nothing settled (the call failed): same state, same answer
    const again = await turn([always, cheapest])
    expect(order(again.res)[0]).toBe('a')
  })

  it('a passthrough router is not touched', async () => {
    const { res } = await turn([...REMOTE, always, cheapest], { router: { kind: 'passthrough' } as never })
    expect(applied(res)).toBeUndefined()
    expect(remoteCalls()).toBe(3)
  })

  it('model-preference required decides before it', async () => {
    const { res } = await turn([always, P('model-preference', { required: true }), cheapest], { requestModel: 'b' })
    expect(order(res)[0]).toBe('b')
    expect(applied(res)).toBeUndefined()
    expect(entry(res, 'router:result')).toMatchObject({ note: 'client_model_required' })
  })

  it('a single candidate that is the held model: the trace says it is kept', async () => {
    const { res, turn: t } = await turn([...REMOTE, always, cheapest], { ids: ['a'] })
    expect(order(res)).toEqual(['a'])
    expect(entry(res, 'router:cache-affinity')).toMatchObject({ note: 'kept', model: 'a', skippedPolicies: ['llm', 'decision', 'semantic-intent'] })
    expect(entry(res, 'router:result')).toMatchObject({ note: 'cache_affinity_kept' })
    expect(remoteCalls()).toBe(0)
    expect(t!.pin).toEqual({ held: 'a' })
  })

  it('a single candidate with nothing held (first turn) is served as it always was', async () => {
    const { res } = await turn([always, cheapest], { ids: ['a'], held: null })
    expect(order(res)).toEqual(['a'])
    expect(entry(res, 'router:result')).toMatchObject({ note: 'single_candidate_bypass' })
    expect(res.trace.some(e => e.message === 'router:cache-affinity' && (e.details as { note?: string }).note === 'kept')).toBe(false)
  })

  it('a single candidate that is not the held model: the release is traced and the note stays single_candidate_bypass', async () => {
    const { res } = await turn([always, cheapest], { ids: ['b'], held: 'a' })
    expect(order(res)).toEqual(['b'])
    expect(entry(res, 'router:cache-affinity')).toMatchObject({ note: 'released', model: 'a' })
    expect(entry(res, 'router:result')).toMatchObject({ note: 'single_candidate_bypass' })
  })

  it('every candidate excluded by the policies: the error is the same as without it', async () => {
    H.health.excludes = ['a', 'b', 'c']
    await expect(turn([always, cheapest, P('health')])).rejects.toThrow(/all_models_excluded_by_policies/)
  })
})

describe('inertia savings: the switch that does not pay goes last (ROUT-1214)', () => {
  const savings = P('inertia', { mode: 'savings' })

  it('[cheapest, inertia(savings)]: the cheaper model does not repay the rewrite, the turn stays', async () => {
    const { res } = await turn([cheapest, savings], { ids: ['a', 'b'] })
    expect(order(res)).toEqual(['a', 'b'])
    expect(entry(res, 'router:demotes')!.demoted).toEqual({ b: ['inertia'] })
    expect(entry(res, 'policy:result:inertia')!.routing.find((e: { model: string }) => e.model === 'b').detail).toMatchObject({ switchWorthwhile: false, rewriteCost: expect.any(Number), expectedSaving: expect.any(Number) })
  })

  it('the much cheaper model repays it: the turn changes, the one that does not is last', async () => {
    const { res } = await turn([cheapest, savings])
    expect(order(res)).toEqual(['c', 'a', 'b'])
    const c = entry(res, 'policy:result:inertia')!.routing.find((e: { model: string }) => e.model === 'c').detail
    expect(c.switchWorthwhile).toBe(true)
    expect(c.expectedSaving).toBeGreaterThan(c.rewriteCost)
    expect(entry(res, 'router:demotes')!.demoted).toEqual({ b: ['inertia'] })
  })

  it('cold cache: abstains with no_cache and demotes nobody', async () => {
    const { res } = await turn([cheapest, savings], { ageMs: 6 * MIN })
    expect(order(res)[0]).toBe('c')
    expect(entry(res, 'router:demotes')).toBeUndefined()
    expect(entry(res, 'policy:result:inertia')!.routing.every((e: { detail: { reason: string } }) => e.detail.reason === 'no_cache')).toBe(true)
  })

  it('without a mode nothing is demoted: the score alone, as before', async () => {
    const { res } = await turn([cheapest, P('inertia')], { ids: ['a', 'b'] })
    expect(entry(res, 'router:demotes')).toBeUndefined()
    expect(order(res)).toEqual(['a', 'b'])
  })
})
