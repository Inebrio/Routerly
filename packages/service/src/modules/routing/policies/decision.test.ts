import { describe, it, expect, vi, beforeEach } from 'vitest'
import { DECISION_POLICY_MIN_CONFIDENCE, type ModelConfig, type TraceEntry } from '@routerly/shared'

vi.mock('../../config/loader.js', () => ({ readConfig: vi.fn(async () => []) }))
vi.mock('../../provider/list-effective.js', () => ({ listEffectiveModels: vi.fn() }))
vi.mock('../../catalog/fetcher.js', () => ({ catalogFetcher: { peek: vi.fn(() => ({ anthropic: { endpoint: '', models: [{ id: 'claude-sonnet-x', input: 3, output: 15 }] } })) } }))
vi.mock('../../usage/tracker.js', () => ({ trackUsage: vi.fn(async () => {}) }))
vi.mock('../../decision/dispatch.js', async (orig) => ({ ...(await orig<object>()), decideSafe: vi.fn() }))

import { decisionPolicy } from './decision.js'
import { readConfig } from '../../config/loader.js'
import { listEffectiveModels } from '../../provider/list-effective.js'
import { trackUsage } from '../../usage/tracker.js'
import { decideSafe, type SafeDecision } from '../../decision/dispatch.js'
import type { PolicyInput, PolicyOutput } from './types.js'

const chat = (id: string, extra: Partial<ModelConfig> = {}): ModelConfig => ({
  id, name: `Name ${id}`, provider: 'openai', endpoint: 'https://x', cost: { inputPerMillion: 1, outputPerMillion: 1 }, ...extra,
})
const decisionModel = (id: string): ModelConfig => chat(id, { provider: 'typesafe', capabilities: { decision: true } })

const decide = vi.mocked(decideSafe)

/** One score per candidate; `confidence` may differ per candidate. */
function scores(values: unknown[], confidence: number | number[] = 0.9): SafeDecision {
  const answers = Object.fromEntries(values.map((v, i) => [`s${i}`, {
    type: 'score' as const, score: v as number, confidence: Array.isArray(confidence) ? confidence[i]! : confidence, probabilities: {},
  }]))
  return { ok: true, result: { model: 'jev', inputTokens: 100, outputTokens: 5, latencyMs: 12, answers } }
}
const failed = (error = 'HTTP 401', timedOut = false): SafeDecision => ({ ok: false, error, latencyMs: 3, timedOut })

const config = { mode: 'models', model: 'jev', fallbackModelIds: ['jev2'] }

function input(over: Partial<PolicyInput> = {}, ids: string[] = ['a', 'b', 'c']) {
  const trace: TraceEntry[] = []
  const inp: PolicyInput = {
    request: { model: 'x', messages: [{ role: 'user', content: 'scrivi codice' }] } as never,
    candidates: ids.map(id => ({ model: chat(id) })),
    config,
    routerId: 'r',
    emit: e => trace.push(e),
    ...over,
  }
  return { inp, trace, result: () => trace.find(e => e.message === 'decision-policy:result')?.details as Record<string, unknown> }
}

const points = (out: { routing: { model: string; point: number }[] }) => out.routing.map(r => r.point)
/** An abstention scores nobody: no routing entry, every candidate unscored (ROUT-995). */
const expectAbstention = (out: PolicyOutput, ids: string[] = ['a', 'b', 'c']) => {
  expect(out.routing).toEqual([])
  expect(out.unscored?.map(u => u.model)).toEqual(ids)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(listEffectiveModels).mockResolvedValue([decisionModel('jev'), decisionModel('jev2'), chat('a')] as never)
})

describe('decision policy, models mode', () => {
  it('scores every candidate in one call: score / max, score and confidence kept, usage recorded as routing', async () => {
    decide.mockResolvedValue(scores([1, 4, 2], [0.5, 0.97, 0.4]))
    const { inp, trace, result } = input()
    const out = await decisionPolicy(inp)
    expect(out.routing).toEqual([
      { model: 'a', point: 0.25, score: 1, confidence: 0.5 },
      { model: 'b', point: 1, score: 4, confidence: 0.97 },
      { model: 'c', point: 0.5, score: 2, confidence: 0.4 },
    ])
    expect(out.excludes).toBeUndefined()
    expect(decide).toHaveBeenCalledTimes(1)
    const questions = decide.mock.calls[0]![2]
    expect(Object.keys(questions)).toEqual(['s0', 's1', 's2'])
    expect(questions['s0']).toMatchObject({ type: 'score', criteria: ['unsuitable', 'poor fit', 'acceptable', 'good fit', 'best fit'] })
    expect(result()).toMatchObject({ model: 'jev', confidence: 0.97, minConfidence: DECISION_POLICY_MIN_CONFIDENCE, inputTokens: 100, outputTokens: 5 })
    expect(trace.map(e => e.message)).toContain('decision:ok')
    expect(trackUsage).toHaveBeenCalledWith(expect.objectContaining({ callType: 'routing', routerId: 'r' }))
  })

  it('state: request, image and attachment counts, name, guidance (truncated at 400) and capabilities of each candidate', async () => {
    decide.mockResolvedValue(scores([1, 2]))
    const { inp } = input({
      request: { messages: [{ role: 'user', content: [
        { type: 'text', text: 'y'.repeat(4000) }, { type: 'image_url', image_url: { url: 'u' } }, { type: 'file', file: {} }, { type: 'document' },
      ] }], tools: [{}] } as never,
      candidates: [
        { model: chat('a', { capabilities: { vision: true, tools: true, thinking: true }, contextWindow: 128000 }), prompt: 'g'.repeat(500) },
        { model: chat('b', { name: '' }) },
      ],
    })
    await decisionPolicy(inp)
    const state = decide.mock.calls[0]![1]
    expect(state).toContain('Request (1 messages, 1 tools):')
    expect(state).toContain('y'.repeat(3000))
    expect(state).not.toContain('y'.repeat(3001))
    expect(state).toContain('Images: 1, attachments: 2')
    expect(state).toContain(`c0 = Name a: operator guidance "${'g'.repeat(400)}"; provider openai; price input 1 / output 1 USD per 1M tokens; capabilities: vision, tools, thinking, context 128000 tokens`)
    expect(state).toContain('c1 = b: no operator guidance; provider openai; price input 1 / output 1 USD per 1M tokens')
  })

  it('scores are limited to 0..4', async () => {
    decide.mockResolvedValue(scores([-1, 9, 2]))
    expect(points(await decisionPolicy(input().inp))).toEqual([0, 1, 0.5])
  })

  it('tie on the best score: every tied candidate is 1 and the highest confidence among them is compared', async () => {
    decide.mockResolvedValue(scores([3, 3, 1], [0.2, 0.8, 0.9]))
    const { inp, result } = input()
    expect(points(await decisionPolicy(inp))).toEqual([1, 1, 0.3333])
    expect(result()).toMatchObject({ confidence: 0.8 })
  })

  it.each([
    ['confidence below the threshold', scores([1, 4, 2], 0.2), 'confidence 0.2 below 0.6', 0.2],
    ['every candidate with the same score', scores([3, 3, 3], 0.95), 'every candidate got the same score', 0.95],
    ['every candidate unsuitable', scores([0, 0, 0], 0.95), 'every candidate got the same score', 0.95],
  ])('abstains as uncertain: %s, without asking the reserve', async (_n, answer, message, confidence) => {
    decide.mockResolvedValue(answer)
    const { inp, result } = input()
    const out = await decisionPolicy(inp)
    expectAbstention(out)
    expect(out.excludes).toBeUndefined()
    expect(result()).toMatchObject({ abstained: true, reason: 'uncertain', message, confidence })
    expect(decide).toHaveBeenCalledTimes(1)
  })

  it('minConfidence of the policy wins over the default', async () => {
    decide.mockResolvedValue(scores([1, 4, 2], 0.2))
    expect(points(await decisionPolicy(input({ config: { ...config, minConfidence: 0.1 } }).inp))).toEqual([0.25, 1, 0.5])
  })

  it('a reserve answers when the main model fails', async () => {
    decide.mockResolvedValueOnce(failed()).mockResolvedValueOnce(scores([1, 4, 2]))
    const { inp, trace, result } = input()
    expect(points(await decisionPolicy(inp))).toEqual([0.25, 1, 0.5])
    expect(result()).toMatchObject({ model: 'jev2' })
    expect(trace.map(e => e.message)).toEqual(['decision:error', 'decision:ok', 'decision-policy:result'])
  })

  it.each([
    ['a missing score', scores([1, 4])],
    ['a score that is not a number', scores([1, 4, 'x'])],
    ['an error', failed('ECONNREFUSED')],
    ['a timeout', failed('timeout', true)],
  ])('abstains as unavailable on %s from every model', async (_n, answer) => {
    decide.mockResolvedValue(answer)
    const { inp, result } = input()
    const out = await decisionPolicy(inp)
    expectAbstention(out)
    expect(result()).toMatchObject({ abstained: true, reason: 'unavailable' })
    expect((result()['attempts'] as unknown[]).length).toBe(2)
  })

  it('abstains as unavailable when no configured model is a decision model', async () => {
    const { inp, result } = input({ config: { mode: 'models', model: 'a', fallbackModelIds: ['gone'] } })
    await decisionPolicy(inp)
    expect(result()).toMatchObject({ reason: 'unavailable', attempts: [{ model: 'a', status: 'skipped' }, { model: 'gone', status: 'skipped' }] })
    expect(decide).not.toHaveBeenCalled()
  })

  it.each([
    ['one candidate', {}, ['a'], 'fewer than two candidates'],
    ['no config', { config: undefined }, ['a', 'b'], 'mode'],
    ['no mode', { config: { model: 'jev' } }, ['a', 'b'], 'mode'],
    ['no model', { config: { mode: 'models' } }, ['a', 'b'], 'model'],
    ['unknown mode', { config: { mode: 'bogus', model: 'jev' } }, ['a', 'b'], 'mode'],
  ])('abstains as skipped without calling: %s', async (_n, over, ids, message) => {
    const { inp, result } = input(over as Partial<PolicyInput>, ids)
    const out = await decisionPolicy(inp)
    expectAbstention(out, ids)
    expect(result()).toMatchObject({ abstained: true, reason: 'skipped' })
    expect(result()['message']).toContain(message)
    expect(decide).not.toHaveBeenCalled()
  })

  it('never throws: an unexpected error is an unavailable abstention', async () => {
    const { inp, result } = input({ candidates: [{ model: chat('a') }, { model: null as never }] })
    await expect(decisionPolicy(inp)).resolves.toBeDefined()
    expect(result()).toMatchObject({ reason: 'unavailable' })
  })
})

describe('decision policy, intents mode (ROUT-895)', () => {
  const intents = {
    'customer support': { examples: ['I want a refund', 'my order is late'], candidate_models: ['a', 'b'] },
    development: { examples: ['fix this function'], candidate_models: ['c'] },
  }
  const intentConfig = { mode: 'intents', model: 'jev', intents }
  /** A choice answer: `choice` is an option key (i0, i1 or none). */
  function choice(c: string, confidence = 0.9, probabilities: Record<string, number> = {}): SafeDecision {
    return { ok: true, result: { model: 'jev', inputTokens: 80, outputTokens: 4, latencyMs: 9, answers: { intent: { type: 'choice', choice: c, confidence, probabilities } } } }
  }
  const run = (over: Partial<PolicyInput> = {}, ids = ['a', 'b', 'c']) => input({ config: intentConfig, ...over }, ids)

  it('keeps the candidates of the recognised intent: the others are excluded, the rest keep the same point', async () => {
    decide.mockResolvedValue(choice('i0', 0.91, { i0: 0.91, i1: 0.06, none: 0.03 }))
    const { inp, trace, result } = run()
    const out = await decisionPolicy(inp)
    expect(out.routing.map(r => [r.model, r.point])).toEqual([['a', 1], ['b', 1], ['c', 0]])
    expect(out.excludes).toEqual(['c'])
    expect(out.yieldingExcludes).toBe(true)
    expect(result()).toMatchObject({ mode: 'intents', model: 'jev', intent: 'customer support', confidence: 0.91, minConfidence: DECISION_POLICY_MIN_CONFIDENCE, kept: ['a', 'b'] })
    expect(result()['intents']).toEqual([{ intent: 'customer support', probability: 0.91 }, { intent: 'development', probability: 0.06 }])
    expect(result()).toMatchObject({ noneProbability: 0.03, inputTokens: 80, outputTokens: 4 })
    expect(trace.map(e => e.message)).toContain('decision:ok')
    expect(trackUsage).toHaveBeenCalledWith(expect.objectContaining({ callType: 'routing' }))
  })

  it('asks one choice: an option per intent (name and examples, cut at 600 characters) plus none with no criterion', async () => {
    decide.mockResolvedValue(choice('i1'))
    const long = { ...intents, development: { examples: ['x'.repeat(900)], candidate_models: ['c'] } }
    const { inp } = run({ config: { ...intentConfig, intents: long } })
    await decisionPolicy(inp)
    const questions = decide.mock.calls[0]![2]
    expect(Object.keys(questions)).toEqual(['intent'])
    const criteria = questions['intent']!.criteria as Record<string, string | null>
    expect(Object.keys(criteria)).toEqual(['i0', 'i1', 'none'])
    expect(criteria['i0']).toBe('customer support: I want a refund; my order is late')
    expect(criteria['i1']!.length).toBe(600)
    expect(criteria['none']).toBeNull()
  })

  it('an intent recognised as development keeps only its model', async () => {
    decide.mockResolvedValue(choice('i1'))
    const { inp } = run()
    const out = await decisionPolicy(inp)
    expect(out.excludes).toEqual(['a', 'b'])
    expect(out.routing.map(r => r.point)).toEqual([0, 0, 1])
  })

  it('no candidate is excluded when all of them belong to the intent: not an abstention', async () => {
    decide.mockResolvedValue(choice('i0'))
    const { inp, result } = run({ config: { ...intentConfig, intents: { 'customer support': intents['customer support'] } } }, ['a', 'b'])
    const out = await decisionPolicy(inp)
    expect(out.routing.map(r => r.point)).toEqual([1, 1])
    expect(out.excludes).toBeUndefined()
    expect(result()['abstained']).toBeUndefined()
  })

  it('"none" is an abstention with reason no_intent and no exclude', async () => {
    decide.mockResolvedValue(choice('none', 0.8))
    const { inp, result } = run()
    const out = await decisionPolicy(inp)
    expectAbstention(out)
    expect(out.excludes).toBeUndefined()
    expect(result()).toMatchObject({ abstained: true, reason: 'no_intent', confidence: 0.8, model: 'jev' })
  })

  it('a low confidence is an uncertain abstention, without asking the reserves', async () => {
    decide.mockResolvedValue(choice('i0', 0.3))
    const { inp, result } = run({ config: { ...intentConfig, fallbackModelIds: ['jev2'] } })
    const out = await decisionPolicy(inp)
    expect(out.excludes).toBeUndefined()
    expectAbstention(out)
    expect(result()).toMatchObject({ abstained: true, reason: 'uncertain', confidence: 0.3, minConfidence: DECISION_POLICY_MIN_CONFIDENCE })
    expect(decide).toHaveBeenCalledTimes(1)
  })

  it('an intent with no active candidate abstains (no_candidate): never excludes everything', async () => {
    decide.mockResolvedValue(choice('i0'))
    const { inp, result } = run({ config: { ...intentConfig, intents: { 'customer support': { examples: ['refund'], candidate_models: ['gone'] } } } })
    const out = await decisionPolicy(inp)
    expect(out.excludes).toBeUndefined()
    expect(result()).toMatchObject({ abstained: true, reason: 'no_candidate' })
  })

  it('a choice that is not an option is unusable: the reserve is asked', async () => {
    decide
      .mockResolvedValueOnce(choice('i9'))
      .mockResolvedValueOnce(choice('i0'))
    const { inp, result } = run({ config: { ...intentConfig, fallbackModelIds: ['jev2'] } })
    const out = await decisionPolicy(inp)
    expect(decide).toHaveBeenCalledTimes(2)
    expect(out.excludes).toEqual(['c'])
    expect(result()).toMatchObject({ mode: 'intents', model: 'jev2', intent: 'customer support' })
  })

  it('every model failing is an unavailable abstention, with the attempts', async () => {
    decide.mockResolvedValue(failed('HTTP 503', false))
    const { inp, result } = run({ config: { ...intentConfig, fallbackModelIds: ['jev2'] } })
    const out = await decisionPolicy(inp)
    expectAbstention(out)
    expect(out.excludes).toBeUndefined()
    expect(result()).toMatchObject({ abstained: true, reason: 'unavailable', attempts: [{ model: 'jev', status: 'failed' }, { model: 'jev2', status: 'failed' }] })
  })

  it('an intent name that is "none" or has spaces is routed like any other', async () => {
    decide.mockResolvedValue(choice('i0'))
    const { inp } = run({ config: { ...intentConfig, intents: { none: { examples: ['x'], candidate_models: ['a'] }, 'a b': { examples: ['y'], candidate_models: ['b'] } } } })
    const out = await decisionPolicy(inp)
    expect(out.excludes).toEqual(['b', 'c'])
    expect(decide.mock.calls[0]![2]['intent']!.criteria).toMatchObject({ i0: 'none: x', i1: 'a b: y', none: null })
  })

  it.each([
    ['no intent', { intents: {} }],
    ['no intents key', { intents: undefined }],
  ])('abstains as skipped without calling when there is %s', async (_n, over) => {
    const { inp, result } = run({ config: { mode: 'intents', model: 'jev', ...over } })
    const out = await decisionPolicy(inp)
    expectAbstention(out)
    expect(result()).toMatchObject({ abstained: true, reason: 'skipped', message: 'no intent configured' })
    expect(decide).not.toHaveBeenCalled()
  })
})

describe('decision policy: what the deciding model reads, and the shape of an abstention (ROUT-995)', () => {
  it('describes provider, price (base and usable tiers) and capacities from the config, never credentials or endpoint', async () => {
    decide.mockResolvedValue(scores([1, 4, 2]))
    const priced = chat('a', {
      apiKey: 'sk-SECRET', cost: { inputPerMillion: 1, outputPerMillion: 2, pricingTiers: [
        { metric: 'context_tokens', above: 200000, inputPerMillion: 3, outputPerMillion: 6 },
        { metric: 'requests', above: 10, inputPerMillion: 9, outputPerMillion: 9 },
      ] }, contextWindow: 8000, capabilities: { tools: true },
    })
    const { inp } = input({ candidates: [{ model: priced }, { model: { ...chat('b'), cost: undefined } as unknown as ModelConfig }, { model: chat('c', { cost: { inputPerMillion: 0, outputPerMillion: 0 } }) }] })
    await decisionPolicy(inp)
    const state = decide.mock.calls[0]![1] as string
    expect(state).toContain('provider openai')
    expect(state).toContain('price input 1 / output 2 USD per 1M tokens, above 200000 tokens: 3 / 6')
    expect(state).not.toContain('requests')
    expect(state).toContain('price not tracked')
    expect(state).toContain('price free')
    expect(state).toContain('capabilities: tools, context 8000 tokens')
    expect(state).not.toContain('SECRET')
    expect(state).not.toContain('https://x')
  })

  it.each([
    ['the public pay-per-use price when the subscription entry says 0', 'anthropic-oauth', {}, 'equivalent price 9 USD per 1M tokens (input/output average)'],
    ['the quotaCost of the connection', 'anthropic-oauth', { quotaCost: { inputPerMillion: 4, outputPerMillion: 6 } }, 'equivalent price 5 USD per 1M tokens (input/output average)'],
    ['an unknown price for a subscription with no public one', 'github-copilot', {}, 'price unknown'],
  ])('tells a quota model apart from a free one: %s (ROUT-1049)', async (_n, providerId, extra, price) => {
    decide.mockResolvedValue(scores([1, 4]))
    const quota = { ...chat('claude-sonnet-x', { cost: { inputPerMillion: 0, outputPerMillion: 0 } }), connectionId: 'sub' }
    const local = { ...chat('local', { cost: { inputPerMillion: 0, outputPerMillion: 0 } }), connectionId: 'local' }
    vi.mocked(readConfig).mockImplementation(async key => (key === 'connections' ? [
      { id: 'sub', providerId, label: 's', credentials: {}, enabled: true, ...extra },
      { id: 'local', providerId: 'ollama', label: 'l', credentials: {}, enabled: true },
    ] : []) as never)
    const { inp } = input({ candidates: [{ model: quota }, { model: local }] })
    await decisionPolicy(inp)
    const state = decide.mock.calls[0]![1] as string
    expect(state).toContain(`c0 = Name claude-sonnet-x: no operator guidance; provider openai; price included in a subscription quota that every call consumes, ${price}`)
    // A pay-per-use model priced 0 really is free.
    expect(state).toContain('c1 = Name local: no operator guidance; provider openai; price free')
  })

  it('a subscription connection declared pay-per-use (quotaBased false) states its own price (ROUT-1049)', async () => {
    decide.mockResolvedValue(scores([1, 4]))
    vi.mocked(readConfig).mockImplementation(async key => (key === 'connections'
      ? [{ id: 'sub', providerId: 'anthropic-oauth', label: 's', credentials: {}, enabled: true, quotaBased: false }]
      : []) as never)
    const { inp } = input({ candidates: [{ model: { ...chat('a'), connectionId: 'sub' } as ModelConfig }, { model: chat('b') }] })
    await decisionPolicy(inp)
    const state = decide.mock.calls[0]![1] as string
    expect(state).not.toContain('subscription quota')
    expect(state).toContain('c0 = Name a: no operator guidance; provider openai; price input 1 / output 1 USD per 1M tokens')
  })

  it('cuts the operator guidance at 400 characters, and says nothing about capabilities or context the config does not state', async () => {
    decide.mockResolvedValue(scores([1, 4, 2]))
    const { inp } = input({ candidates: [{ model: chat('a'), prompt: 'g'.repeat(500) }, { model: chat('b') }, { model: chat('c') }] })
    await decisionPolicy(inp)
    const state = decide.mock.calls[0]![1] as string
    expect(state).toContain(`operator guidance "${'g'.repeat(400)}"`)
    expect(state).not.toContain('g'.repeat(401))
    expect(state).not.toContain('capabilities:')
    expect(state).not.toContain('context ')
  })

  it('gives each candidate its own unscored entry with the abstention code, and no point', async () => {
    decide.mockResolvedValue(scores([3, 3, 3], 0.95))
    const { inp, result } = input()
    const out = await decisionPolicy(inp)
    expect(out.unscored).toEqual([{ model: 'a', reason: 'uncertain' }, { model: 'b', reason: 'uncertain' }, { model: 'c', reason: 'uncertain' }])
    expect(result()).toMatchObject({ abstained: true, reason: 'uncertain' })
  })

  it('an unavailable decision model also leaves no point', async () => {
    decide.mockResolvedValue(failed('ECONNREFUSED'))
    const { inp } = input()
    const out = await decisionPolicy(inp)
    expect(out.routing).toEqual([])
    expect(out.unscored?.every(u => u.reason === 'unavailable')).toBe(true)
  })
})
