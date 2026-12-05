import { describe, it, expect, vi } from 'vitest'
import type { ModelConfig, RankingDecisionConfig } from '@routerly/shared'
import { RANKING_MAP } from './index.js'
import type { RankingInput } from './index.js'
import { rankWithDecisionModel, rankingState } from './decision-model.js'
import type { SafeDecision } from '../../decision/dispatch.js'

const chat = (id: string, provider: ModelConfig['provider'] = 'openai'): ModelConfig => ({
  id, name: id, provider, endpoint: 'https://x', cost: { inputPerMillion: 1, outputPerMillion: 1 },
})
const decisionModel = (id: string): ModelConfig => ({ ...chat(id, 'typesafe'), capabilities: { decision: true } } as ModelConfig)

/** Pair answers from a strength per candidate: i beats j with probability s_i / (s_i + s_j). */
function answers(strength: number[], confidence = 0.9): SafeDecision {
  const out: Record<string, { type: 'choice'; choice: string; confidence: number; probabilities: Record<string, number> }> = {}
  for (let i = 0; i < strength.length; i++) for (let j = i + 1; j < strength.length; j++) {
    const pi = strength[i]! + strength[j]! > 0 ? strength[i]! / (strength[i]! + strength[j]!) : 0.5
    out[`p${i}_${j}`] = { type: 'choice', choice: pi >= 0.5 ? `c${i}` : `c${j}`, confidence, probabilities: { [`c${i}`]: pi, [`c${j}`]: 1 - pi } }
  }
  return { ok: true, result: { model: 'jev', inputTokens: 100, outputTokens: 5, latencyMs: 12, answers: out } }
}

const router = { id: 'r', name: 'r', models: [] } as never
const request = { model: 'x', messages: [{ role: 'user', content: 'scrivi codice' }] } as never
const config: RankingDecisionConfig = { model: 'jev', fallbackModelIds: ['jev2'] }

function input(decide: unknown, cfg: RankingDecisionConfig | null = config): { input: RankingInput; track: ReturnType<typeof vi.fn> } {
  const track = vi.fn(async () => {})
  return {
    track,
    input: {
      scoringCandidates: ['a', 'b', 'c'].map(id => ({ model: chat(id) })),
      successfulResults: [
        { type: 'cheapest', weight: 2, routing: [{ model: 'a', point: 1 }, { model: 'b', point: 0.5 }, { model: 'c', point: 0 }] },
      ],
      selector: 'argmax',
      selectorCtx: { routerId: 'r' },
      ...(cfg ? { decision: cfg } : {}),
      env: { request, router, deps: { decide: decide as never, models: async () => [decisionModel('jev'), decisionModel('jev2'), chat('a')], track: track as never } },
    },
  }
}

describe('decision-model ranking', () => {
  it('ranks by the decision model scores, full order, and records the routing cost', async () => {
    const { input: inp, track } = input(vi.fn(async () => answers([1, 4, 2])))
    const out = await RANKING_MAP['decision-model'](inp)
    expect(out.models.map(m => m.model)).toEqual(['b', 'c', 'a'])
    expect(out.scored.map(s => [s.model, s.score])).toEqual([['a', 0.2667], ['b', 0.7333], ['c', 0.5]])
    expect(out.decision).toMatchObject({ model: 'jev', defaultApplied: false, confidence: 0.9 })
    expect(track).toHaveBeenCalledWith(expect.objectContaining({ callType: 'routing', purpose: 'ranking', inputTokens: 100, outputTokens: 5, outcome: 'success' }))
  })

  it('model unreachable on every attempt: default ranking, trace says why, never throws', async () => {
    const decide = vi.fn(async (): Promise<SafeDecision> => ({ ok: false, error: 'ECONNREFUSED', latencyMs: 3, timedOut: false }))
    const { input: inp, track } = input(decide)
    const out = await RANKING_MAP['decision-model'](inp)
    expect(out.models.map(m => m.model)).toEqual(['a', 'b', 'c']) // weighted mean of the policy
    expect(out.decision).toMatchObject({ defaultApplied: true, reason: 'unavailable', code: 'unreachable', message: 'ECONNREFUSED' })
    expect(out.decision?.attempts.map(a => a.model)).toEqual(['jev', 'jev2'])
    expect(track).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', callType: 'routing' }))
  })

  it('a reserve answers when the main model fails', async () => {
    const decide = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'boom', latencyMs: 1, timedOut: false })
      .mockResolvedValueOnce(answers([0, 0, 4]))
    const out = await RANKING_MAP['decision-model'](input(decide).input)
    expect(out.models[0]!.model).toBe('c')
    expect(out.decision).toMatchObject({ model: 'jev2', defaultApplied: false })
  })

  it('too uncertain: default ranks, reason uncertain', async () => {
    const out = await RANKING_MAP['decision-model'](input(vi.fn(async () => answers([0, 4, 2], 0.2))).input)
    expect(out.decision).toMatchObject({ defaultApplied: true, reason: 'uncertain', confidence: 0.2 })
    expect(out.models.map(m => m.model)).toEqual(['a', 'b', 'c'])
  })

  it('real jev-latest pair answers (probabilities only on the two options) rank by win rate', async () => {
    const pair = (choice: string, confidence: number, probabilities: Record<string, number>) => ({ type: 'choice' as const, choice, confidence, probabilities })
    const decide = vi.fn(async (): Promise<SafeDecision> => ({
      ok: true,
      result: { model: 'jev-latest', inputTokens: 1300, outputTokens: 100, latencyMs: 180, answers: {
        p0_1: pair('c1', 0.94, { c0: 0.03, c1: 0.97 }),
        p0_2: pair('c2', 0.71, { c0: 0.15, c2: 0.85 }),
        p1_2: pair('c1', 0.88, { c1: 0.94, c2: 0.06 }),
      } },
    }))
    const out = await RANKING_MAP['decision-model'](input(decide).input)
    expect(out.decision).toMatchObject({ defaultApplied: false, model: 'jev', confidence: 0.8433 })
    expect(out.models.map(m => m.model)).toEqual(['b', 'c', 'a'])
    expect(out.scored.find(s => s.model === 'b')!.score).toBeCloseTo(0.955, 3)
  })

  it('asks one choice per pair, each option with the policy results', async () => {
    const decide = vi.fn(async (_m: unknown, _s: string, _q: unknown) => answers([1, 4, 2]))
    await RANKING_MAP['decision-model'](input(decide).input)
    const q = decide.mock.calls[0]![2] as Record<string, { type: string; criteria: Record<string, string> }>
    expect(Object.keys(q)).toEqual(['p0_1', 'p0_2', 'p1_2'])
    expect(q['p0_1']).toMatchObject({ type: 'choice', criteria: { c0: 'a: cheapest excellent (1.00)', c1: 'b: cheapest fair (0.50)' } })
  })

  it('fewer than two or more than ten candidates: no call, default ranks and the trace says why', async () => {
    const decide = vi.fn()
    const env = { request, router, deps: { models: async () => [decisionModel('jev')], decide: decide as never, track: vi.fn(async () => {}) as never } }
    expect(await rankWithDecisionModel([{ id: 'a', signals: [] }], { model: 'jev' }, env)).toMatchObject({ ok: false, reason: 'skipped', code: 'few_candidates', message: /fewer than two/ })
    const many = Array.from({ length: 11 }, (_, i) => ({ id: `m${i}`, signals: [] }))
    expect(await rankWithDecisionModel(many, { model: 'jev' }, env)).toMatchObject({ ok: false, reason: 'skipped', code: 'too_many_candidates', max: 10, message: /at most 10/ })
    expect(decide).not.toHaveBeenCalled()
  })

  it('minConfidence from the configuration overrides the default threshold', async () => {
    const strict = await RANKING_MAP['decision-model'](input(vi.fn(async () => answers([0, 4, 2], 0.6)), { model: 'jev', minConfidence: 0.7 }).input)
    expect(strict.decision).toMatchObject({ defaultApplied: true, reason: 'uncertain', message: 'confidence 0.6 below 0.7' })
    const loose = await RANKING_MAP['decision-model'](input(vi.fn(async () => answers([0, 4, 2], 0.2)), { model: 'jev', minConfidence: 0 }).input)
    expect(loose.decision).toMatchObject({ defaultApplied: false })
  })

  it('answer missing a pair is unusable: default ranks', async () => {
    const out = await RANKING_MAP['decision-model'](input(vi.fn(async () => answers([4, 4]))).input)
    expect(out.decision).toMatchObject({ defaultApplied: true, reason: 'unavailable', code: 'unusable_answer' })
  })

  it('no decision model configured or not a decision model: default ranks', async () => {
    expect((await RANKING_MAP['decision-model'](input(vi.fn(), null).input)).decision).toMatchObject({ defaultApplied: true, code: 'no_model' })
    const out = await rankWithDecisionModel([{ id: 'a', signals: [{ name: 'cheapest', value: 1 }] }, { id: 'b', signals: [{ name: 'cheapest', value: 0 }] }], { model: 'a' }, { request, router, deps: { models: async () => [chat('a')], decide: vi.fn() as never, track: vi.fn(async () => {}) as never } })
    expect(out).toMatchObject({ ok: false, reason: 'unavailable', code: 'not_decision_model', message: 'model a is not a decision model' })
  })

  it('state lists every candidate with every policy result', () => {
    const s = rankingState(request, [{ id: 'm1', label: 'Model 1', signals: [{ name: 'cheapest', value: 1 }] }])
    expect(s).toContain('c0 = Model 1: cheapest excellent (1.00)')
    expect(s).toContain('scrivi codice')
  })

  it('state lists the policies by weight, most important first', () => {
    const s = rankingState(request, [{ id: 'm1', signals: [{ name: 'health', value: 1, weight: 1 }, { name: 'cheapest', value: 0.2, weight: 4 }] }])
    expect(s).toContain('most important first (weight): cheapest (4), health (1)')
  })

  it('a policy that gives every candidate the same score abstains and is not sent, as in the default', async () => {
    const decide = vi.fn(async (_m: unknown, _state: string) => answers([1, 4, 2]))
    const { input: inp } = input(decide)
    inp.successfulResults.push({ type: 'health', weight: 1, routing: [{ model: 'a', point: 1 }, { model: 'b', point: 1 }, { model: 'c', point: 1 }] })
    await RANKING_MAP['decision-model'](inp)
    expect(decide.mock.calls[0]![1]).toContain('cheapest (2)')
    expect(decide.mock.calls[0]![1]).not.toContain('health')
  })

  it('a candidate without data for a policy gets no signal (not "fair"), and the header still lists the policy (ROUT-572)', async () => {
    const decide = vi.fn(async (_m: unknown, _state: string, _q: unknown) => answers([1, 4, 2]))
    const { input: inp } = input(decide)
    inp.successfulResults.push({ type: 'window-pacing', weight: 3, routing: [{ model: 'b', point: 0.9 }, { model: 'c', point: 0.2 }] })
    await RANKING_MAP['decision-model'](inp)
    const state = decide.mock.calls[0]![1]
    expect(state).toContain('window-pacing (3), cheapest (2)')                     // candidate a (first) has no window-pacing signal
    expect(state).toContain('c0 = a: cheapest excellent (1.00)\n')                 // and none is invented for it
    expect(state).toContain('window-pacing excellent (0.90)')
    const q = decide.mock.calls[0]![2] as Record<string, { criteria: Record<string, string> }>
    expect(q['p0_1']!.criteria['c0']).toBe('a: cheapest excellent (1.00)')
  })

  it('header is unchanged when every candidate has the same signals', () => {
    const items = [{ id: 'a', signals: [{ name: 'health', value: 1, weight: 1 }, { name: 'cheapest', value: 0.2, weight: 4 }] }, { id: 'b', signals: [{ name: 'health', value: 0, weight: 1 }, { name: 'cheapest', value: 0.5, weight: 4 }] }]
    expect(rankingState(request, items)).toContain('most important first (weight): cheapest (4), health (1). ')
  })

  it('every policy abstains: no call, default ranks, reason skipped', async () => {
    const decide = vi.fn()
    const { input: inp } = input(decide)
    inp.successfulResults = [{ type: 'health', weight: 1, routing: [{ model: 'a', point: 1 }, { model: 'b', point: 1 }, { model: 'c', point: 1 }] }]
    const out = await RANKING_MAP['decision-model'](inp)
    expect(out.decision).toMatchObject({ defaultApplied: true, reason: 'skipped', code: 'no_signal', message: /nothing to arbitrate/ })
    expect(decide).not.toHaveBeenCalled()
  })

  it('router ranking passes each policy weight to the decision model', async () => {
    const decide = vi.fn(async (_m: unknown, _state: string) => answers([1, 4, 2]))
    await RANKING_MAP['decision-model'](input(decide).input)
    expect(decide.mock.calls[0]![1]).toContain('cheapest (2)')
  })
})
