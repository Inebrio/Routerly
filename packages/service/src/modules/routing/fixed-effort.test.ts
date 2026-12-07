import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({ isAllowed: vi.fn(), getViolatedLimits: vi.fn(), getLimitUsageSnapshot: vi.fn() }))

import { routeRequest } from './router.js'
import { callEffortAdmitted, resolveAttemptCallConfig } from './call-config.js'
import {
  effortWriteFor, recallToolLoopRound, rememberToolLoopRound, resetToolLoopStoreForTests, toolLoopState,
} from './routingMemoryStore.js'
import { readConfig } from '../config/loader.js'
import { isAllowed, getViolatedLimits } from '../budget/budget.js'
import { responsesToChatRequest } from '../provider/responses-compat.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { CallConfig, ModelConfig, RouterConfig } from '@routerly/shared'

afterEach(() => { vi.clearAllMocks() })

const model = (id: string, extra: Partial<ModelConfig> = {}): ModelConfig => ({
  id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1',
  cost: { inputPerMillion: 1, outputPerMillion: 3 }, contextWindow: 128_000, ...extra,
})

function setup(models: ModelConfig[] = [model('openai/a'), model('openai/b')]): void {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  vi.mocked(readConfig).mockImplementation(async (key: string) => {
    if (key === 'connections') return connections as never
    if (key === 'instances') return instances as never
    return [] as never
  })
  vi.mocked(isAllowed).mockResolvedValue(true)
  vi.mocked(getViolatedLimits).mockResolvedValue([])
}

// low below 50 estimated tokens, high from 200: a long tool result moves the round to high.
const CC: CallConfig = {
  enabled: true,
  fixedEffortPerTask: true,
  policies: [{ type: 'tokens', enabled: true }],
  clientValues: { effort: 'override' },
  thresholds: { mediumFromTokens: 50, highFromTokens: 200 },
  tiers: { low: { effort: 'low', maxOutputTokens: 300 }, medium: { effort: 'medium' }, high: { effort: 'high', maxOutputTokens: 4000 } },
}

const router = (id: string, callConfig: CallConfig = CC, extra: Partial<RouterConfig> = {}): RouterConfig => ({
  id, name: id, tokens: [], members: [],
  models: ['openai/a', 'openai/b'].map(modelId => ({ modelId })),
  policies: [{ type: 'cheapest', enabled: true, config: {} }],
  callConfig,
  ...extra,
}) as RouterConfig

const LONG = 'tool output '.repeat(200)

// ── The three lanes, as routeRequest sees them ───────────────────────────────
const chatRound = (task: string, rounds: number): any => ({
  model: 'x',
  messages: [
    { role: 'user', content: task },
    ...Array.from({ length: rounds }, (_, i) => [
      { role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'search', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: `c${i}`, content: LONG },
    ]).flat(),
  ],
})
const messagesRound = (task: string, rounds: number): any => ({
  model: 'x',
  messages: [
    { role: 'user', content: [{ type: 'text', text: task }] },
    ...Array.from({ length: rounds }, (_, i) => [
      { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'search', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: LONG }] },
    ]).flat(),
  ],
})
const responsesRound = (task: string, rounds: number): any => responsesToChatRequest({
  model: 'x',
  input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: task }] },
    ...Array.from({ length: rounds }, (_, i) => [
      { type: 'function_call', call_id: `f${i}`, name: 'search', arguments: '{}' },
      { type: 'function_call_output', call_id: `f${i}`, output: LONG },
    ]).flat(),
  ],
} as never)

/** One round: routed, then remembered the way routing.tool-loop.memory does after a served round. */
async function round(request: any, r: RouterConfig) {
  const state = toolLoopState(request, r.id, undefined)
  const res = await routeRequest(request, r, undefined, undefined, undefined, undefined, undefined, undefined, undefined, state)
  const d = res.callDecision
  const write = effortWriteFor(d?.effortReason)
  if (d && write && state.key) await rememberToolLoopRound(state.key, { effort: { value: d.desired.effort ?? null, write } })
  return res
}

const effortEntry = (res: { trace: { message: string; details?: unknown }[] }) =>
  res.trace.find(t => t.message === 'router:call-config')?.details as { effortReason?: string; desired: { effort?: string; maxOutputTokens?: number }; tier: string }

describe('fixed effort per task: three tool rounds (ROUT-1132)', () => {
  it.each([
    ['/v1/messages', messagesRound],
    ['chat completions', chatRound],
    ['responses', responsesRound],
  ])('%s: the effort of round 1 holds while the tier moves; the output cap follows each round', async (lane, build) => {
    setup()
    const r = router(`fe-3r-${lane}`)
    const r1 = await round(build('fix the bug', 0), r)
    const r2 = await round(build('fix the bug', 1), r)
    const r3 = await round(build('fix the bug', 2), r)
    expect([r1, r2, r3].map(x => x.callDecision!.tier)).toEqual(['low', 'high', 'high'])
    expect([r1, r2, r3].map(x => x.callDecision!.desired.effort)).toEqual(['low', 'low', 'low'])
    expect([r1, r2, r3].map(x => x.callDecision!.effortReason)).toEqual(['first_round', 'remembered', 'remembered'])
    // Only the effort is fixed: the cap is the one of the round's own tier.
    expect(r2.callDecision!.desired.maxOutputTokens).toBe(4000)
    expect(effortEntry(r3)).toMatchObject({ effortReason: 'remembered', desired: { effort: 'low', maxOutputTokens: 4000 } })
  })

  it('option absent: every round decides its own effort, no reason, nothing remembered', async () => {
    setup()
    const { fixedEffortPerTask: _f, ...off } = CC
    const r = router('fe-off', off)
    const r1 = await round(chatRound('task off', 0), r)
    const r2 = await round(chatRound('task off', 1), r)
    expect([r1, r2].map(x => x.callDecision!.desired.effort)).toEqual(['low', 'high'])
    expect(r1.callDecision!.effortReason).toBeUndefined()
    expect(effortEntry(r2).effortReason).toBeUndefined()
    expect(await recallToolLoopRound(toolLoopState(chatRound('task off', 1), r.id, undefined).key)).toBeUndefined()
  })

  it('a remembered effort survives a restart of the service', async () => {
    setup()
    const r = router('fe-restart')
    await round(chatRound('restart task', 0), r)
    resetToolLoopStoreForTests() // the process restarts: the memory comes back from data/tool-loop.json
    const r2 = await round(chatRound('restart task', 1), r)
    expect(r2.callDecision).toMatchObject({ effortReason: 'remembered', desired: { effort: 'low' } })
  })

  it('the effort columns change mid-task so the value is no longer admitted: decided again, reason changed, then remembered', async () => {
    setup()
    const r = router('fe-changed')
    await round(chatRound('changing task', 0), r)
    const moved = router('fe-changed', { ...CC, tiers: { low: { effort: 'medium' }, medium: { effort: 'medium' }, high: { effort: 'high' } } })
    const r2 = await round(chatRound('changing task', 1), moved)
    expect(r2.callDecision).toMatchObject({ effortReason: 'changed', desired: { effort: 'high' } })
    const r3 = await round(chatRound('changing task', 2), moved)
    expect(r3.callDecision).toMatchObject({ effortReason: 'remembered', desired: { effort: 'high' } })
  })

  it('a column with no effort fixes "no effort" for the task, while a later column with effort would set one', async () => {
    setup()
    const cfg: CallConfig = { ...CC, tiers: { low: { maxOutputTokens: 300 }, medium: { effort: 'medium' }, high: { effort: 'high' } } }
    const r = router('fe-null', cfg)
    const r1 = await round(chatRound('null task', 0), r)
    expect(r1.callDecision!.desired.effort).toBeUndefined()
    const r2 = await round(chatRound('null task', 1), r)
    expect(r2.callDecision).toMatchObject({ tier: 'high', effortReason: 'remembered' })
    expect(r2.callDecision!.desired.effort).toBeUndefined()
  })

  it('no memory (expired, lost, never written, or no anchor): decided normally, reason not_remembered', async () => {
    setup()
    const r = router('fe-none')
    const cont = await round(chatRound('never seen', 1), r)
    expect(cont.callDecision).toMatchObject({ effortReason: 'not_remembered', desired: { effort: 'high' } })
    // The first continuation that writes is now the task's effort.
    const next = await round(chatRound('never seen', 2), r)
    expect(next.callDecision).toMatchObject({ effortReason: 'remembered', desired: { effort: 'high' } })
    const noAnchor: any = { model: 'x', messages: [{ role: 'assistant', content: null, tool_calls: [] }, { role: 'tool', tool_call_id: 'z', content: LONG }] }
    expect((await round(noAnchor, r)).callDecision!.effortReason).toBe('not_remembered')
  })

  it('a new task with the same opening text replaces the remembered effort (first_round)', async () => {
    setup()
    const r = router('fe-again')
    await round(chatRound('same words', 0), r)
    const key = toolLoopState(chatRound('same words', 0), r.id, undefined).key!
    await rememberToolLoopRound(key, { effort: { value: 'high', write: 'replace' } })
    await round(chatRound('same words', 0), r)
    expect((await recallToolLoopRound(key))?.effort).toBe('low')
  })

  it('route_preview (no ingress state) applies no fixed effort and does not slide the memory; the pin is still shown', async () => {
    setup()
    const r = router('fe-preview', CC, { keepModelInToolLoop: true })
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-07T10:00:00Z') })
    try {
      const req1 = chatRound('preview task', 0)
      const key = toolLoopState(req1, r.id, undefined).key!
      await rememberToolLoopRound(key, { model: 'openai/b', call: { tier: 'low', source: 'router', desired: { effort: 'low' } }, effort: { value: 'low', write: 'replace' } })
      vi.setSystemTime(new Date('2026-12-07T10:20:00Z'))
      const preview = await routeRequest(chatRound('preview task', 1), r)
      expect(preview.pinnedModel).toBe('openai/b')
      expect(preview.callDecision!.effortReason).toBeUndefined()
      expect((await recallToolLoopRound(key, { touch: false }))!.ts).toBe(new Date('2026-12-07T10:00:00Z').getTime())
      // The same request through the proxy (ingress state) is a remembered round and slides the memory.
      const real = await routeRequest(chatRound('preview task', 1), r, undefined, undefined, undefined, undefined, undefined, undefined, undefined, toolLoopState(chatRound('preview task', 1), r.id, undefined))
      expect(real.callDecision!.effortReason).toBe('remembered')
      expect((await recallToolLoopRound(key, { touch: false }))!.ts).toBe(new Date('2026-12-07T10:20:00Z').getTime())
    } finally { vi.useRealTimers() }
  })

  it('keepModelInToolLoop on: the pinned round reuses the whole first decision, reason remembered', async () => {
    setup()
    const r = router('fe-keep', CC, { keepModelInToolLoop: true })
    const req1 = chatRound('pinned task', 0)
    const state = toolLoopState(req1, r.id, undefined)
    const r1 = await routeRequest(req1, r, undefined, undefined, undefined, undefined, undefined, undefined, undefined, state)
    const d = r1.callDecision!
    await rememberToolLoopRound(state.key!, { model: r1.models[0]!.model, call: { tier: d.tier, source: d.source, desired: d.desired }, effort: { value: d.desired.effort ?? null, write: 'replace' } })
    const req2 = chatRound('pinned task', 1)
    const r2 = await routeRequest(req2, r, undefined, undefined, undefined, undefined, undefined, undefined, undefined, toolLoopState(req2, r.id, undefined))
    expect(r2.pinnedModel).toBe(r1.models[0]!.model)
    expect(r2.callDecision).toMatchObject({ tier: 'low', effortReason: 'remembered', desired: { effort: 'low', maxOutputTokens: 300 } })
  })

  it('keepModelInToolLoop on and the columns changed mid-task: the pinned round keeps tier and cap, takes the effort of the tier column as configured now, reason changed', async () => {
    setup()
    const r = router('fe-keep-changed', CC, { keepModelInToolLoop: true })
    const req2 = chatRound('pinned changed', 1)
    const state = toolLoopState(req2, r.id, undefined)
    await rememberToolLoopRound(state.key!, { model: 'openai/a', call: { tier: 'low', source: 'router', desired: { effort: 'low', maxOutputTokens: 300 } }, effort: { value: 'low', write: 'replace' } })
    const moved = router('fe-keep-changed', { ...CC, tiers: { low: { effort: 'medium', maxOutputTokens: 300 }, medium: { effort: 'medium' }, high: { effort: 'high' } } }, { keepModelInToolLoop: true })
    const r2 = await routeRequest(req2, moved, undefined, undefined, undefined, undefined, undefined, undefined, undefined, state)
    expect(r2.pinnedModel).toBe('openai/a')
    expect(r2.callDecision).toMatchObject({ tier: 'low', effortReason: 'changed', desired: { effort: 'medium', maxOutputTokens: 300 } })
  })

  it('an effort-only memory (keepModelInToolLoop was off) does not pin a model when the option is turned on', async () => {
    setup()
    const r = router('fe-nopin')
    await round(chatRound('no pin', 0), r)
    const req2 = chatRound('no pin', 1)
    const emitted: { message: string; details?: unknown }[] = []
    const r2 = await routeRequest(req2, { ...r, keepModelInToolLoop: true }, undefined, e => { emitted.push(e) }, undefined, undefined, undefined, undefined, undefined, toolLoopState(req2, r.id, undefined))
    expect(r2.pinnedModel).toBeUndefined()
    expect(emitted).toContainEqual(expect.objectContaining({ message: 'router:tool-loop', details: expect.objectContaining({ note: 'released', reason: 'no_memory' }) }))
    expect(r2.callDecision).toMatchObject({ effortReason: 'remembered', desired: { effort: 'low' } })
  })
})

describe('fixed effort per attempt (ROUT-1132)', () => {
  const decision = (desiredEffort: 'low' | 'high', clientValues: NonNullable<CallConfig['clientValues']>) => ({
    tier: 'high' as const, source: 'router' as const, config: { ...CC, clientValues }, desired: { effort: desiredEffort },
    signals: { estimatedInputTokens: 1, hasTools: false, messageCount: 1 }, thresholds: { mediumFromTokens: 50, highFromTokens: 200 },
    effortReason: 'remembered' as const,
  })
  const reasoning = model('openai/r', { capabilities: { reasoningEffort: true } as never })

  it('override: the remembered effort wins over the client; the reason reaches the usage record', () => {
    const applied = resolveAttemptCallConfig({ callDecision: decision('low', { effort: 'override' }), attempt: { model: reasoning }, original: { reasoning_effort: 'high' }, protocol: 'openai' })
    expect(applied).toMatchObject({ applied: { effort: 'low' }, effortReason: 'remembered' })
  })

  it('keep: the client effort passes, nothing is imposed (the router decision is still the remembered one)', () => {
    const applied = resolveAttemptCallConfig({ callDecision: decision('low', { effort: 'keep' }), attempt: { model: reasoning }, original: { reasoning_effort: 'high' }, protocol: 'openai' })
    expect(applied!.applied.effort).toBeUndefined()
    expect(applied!.skipped).toContainEqual({ setting: 'effort', reason: 'client_kept' })
  })
})

describe('remembered effort store (ROUT-1132)', () => {
  it('if_absent never overwrites a live value: two parallel continuations, the first write wins', async () => {
    await rememberToolLoopRound('fe-k1', { effort: { value: 'medium', write: 'if_absent' } })
    await rememberToolLoopRound('fe-k1', { effort: { value: 'high', write: 'if_absent' } })
    expect((await recallToolLoopRound('fe-k1'))?.effort).toBe('medium')
  })

  it('the model pin and the effort share one entry without erasing each other', async () => {
    await rememberToolLoopRound('fe-k2', { effort: { value: 'low', write: 'replace' } })
    await rememberToolLoopRound('fe-k2', { model: 'm1', call: null })
    expect(await recallToolLoopRound('fe-k2')).toMatchObject({ model: 'm1', effort: 'low' })
  })

  it('an expired entry is not merged into a new one', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-07T10:00:00Z') })
    try {
      await rememberToolLoopRound('fe-k3', { effort: { value: 'low', write: 'replace' } })
      vi.setSystemTime(new Date('2026-12-07T11:30:00Z'))
      await rememberToolLoopRound('fe-k3', { model: 'm2', call: null })
      expect((await recallToolLoopRound('fe-k3'))?.effort).toBeUndefined()
      await rememberToolLoopRound('fe-k3', { effort: { value: 'high', write: 'if_absent' } })
      expect((await recallToolLoopRound('fe-k3'))?.effort).toBe('high')
    } finally { vi.useRealTimers() }
  })

  it('an effort-only entry is read back from the file', async () => {
    await rememberToolLoopRound('fe-k4', { effort: { value: null, write: 'replace' } })
    resetToolLoopStoreForTests()
    expect(await recallToolLoopRound('fe-k4')).toMatchObject({ effort: null })
  })

  it('write rule per reason', () => {
    expect(['first_round', 'changed', 'not_remembered', 'remembered', undefined].map(r => effortWriteFor(r as never)))
      .toEqual(['replace', 'replace', 'if_absent', undefined, undefined])
  })
})

describe('callEffortAdmitted (ROUT-1132)', () => {
  it('a level is admitted when a column holds it; null when a column has no effort', () => {
    expect(callEffortAdmitted(CC, 'low')).toBe(true)
    expect(callEffortAdmitted({ ...CC, tiers: { low: { effort: 'low' }, high: { effort: 'high' } } }, 'medium')).toBe(false)
    expect(callEffortAdmitted(CC, null)).toBe(false)
    expect(callEffortAdmitted({ ...CC, tiers: { low: { effort: 'low' } } }, null)).toBe(true)
  })

  it('with a policy in values mode, any level inside the range of the columns is admitted', () => {
    const values: CallConfig = { ...CC, tiers: { low: { effort: 'low' }, medium: {}, high: { effort: 'high' } }, policies: [{ type: 'llm', enabled: true, config: { model: 'm', mode: 'values' } }] }
    expect(callEffortAdmitted(values, 'medium')).toBe(true)
    expect(callEffortAdmitted({ ...values, tiers: { low: { effort: 'medium' }, high: { effort: 'high' } } }, 'low')).toBe(false)
  })
})
