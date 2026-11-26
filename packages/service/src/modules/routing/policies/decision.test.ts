import { describe, it, expect, vi, beforeEach } from 'vitest'
import { DECISION_POLICY_MIN_CONFIDENCE, type ModelConfig, type TraceEntry } from '@routerly/shared'

vi.mock('../../config/loader.js', () => ({ readConfig: vi.fn(async () => []) }))
vi.mock('../../provider/list-effective.js', () => ({ listEffectiveModels: vi.fn() }))
vi.mock('../../usage/tracker.js', () => ({ trackUsage: vi.fn(async () => {}) }))
vi.mock('../../decision/dispatch.js', async (orig) => ({ ...(await orig<object>()), decideSafe: vi.fn() }))

import { decisionPolicy } from './decision.js'
import { listEffectiveModels } from '../../provider/list-effective.js'
import { trackUsage } from '../../usage/tracker.js'
import { decideSafe, type SafeDecision } from '../../decision/dispatch.js'
import type { PolicyInput } from './types.js'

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
    expect(state).toContain(`c0 = Name a: operator guidance "${'g'.repeat(400)}"; capabilities: vision, tools, thinking, context 128000 tokens`)
    expect(state).toContain('c1 = b: no operator guidance')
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
    expect(points(out)).toEqual([0.5, 0.5, 0.5])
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
    expect(points(out)).toEqual([0.5, 0.5, 0.5])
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
    ['unknown mode', { config: { mode: 'intents', model: 'jev' } }, ['a', 'b'], 'mode'],
  ])('abstains as skipped without calling: %s', async (_n, over, ids, message) => {
    const { inp, result } = input(over as Partial<PolicyInput>, ids)
    const out = await decisionPolicy(inp)
    expect(out.routing.map(r => r.model)).toEqual(ids)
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
