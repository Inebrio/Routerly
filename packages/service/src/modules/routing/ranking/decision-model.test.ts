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

function answers(scores: number[], confidence = 0.9): SafeDecision {
  return {
    ok: true,
    result: {
      model: 'jev', inputTokens: 100, outputTokens: 5, latencyMs: 12,
      answers: Object.fromEntries(scores.map((s, i) => [`c${i}`, { type: 'score' as const, score: s, confidence, probabilities: {} }])),
    },
  }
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
    const { input: inp, track } = input(vi.fn(async () => answers([2, 5, 3])))
    const out = await RANKING_MAP['decision-model'](inp)
    expect(out.models.map(m => m.model)).toEqual(['b', 'c', 'a'])
    expect(out.scored.map(s => [s.model, s.score])).toEqual([['a', 0.25], ['b', 1], ['c', 0.5]])
    expect(out.decision).toMatchObject({ model: 'jev', defaultApplied: false, confidence: 0.9 })
    expect(track).toHaveBeenCalledWith(expect.objectContaining({ callType: 'routing', inputTokens: 100, outputTokens: 5, outcome: 'success' }))
  })

  it('model unreachable on every attempt: default ranking, trace says why, never throws', async () => {
    const decide = vi.fn(async (): Promise<SafeDecision> => ({ ok: false, error: 'ECONNREFUSED', latencyMs: 3, timedOut: false }))
    const { input: inp, track } = input(decide)
    const out = await RANKING_MAP['decision-model'](inp)
    expect(out.models.map(m => m.model)).toEqual(['a', 'b', 'c']) // weighted mean of the policy
    expect(out.decision).toMatchObject({ defaultApplied: true, reason: 'unavailable', message: 'ECONNREFUSED' })
    expect(out.decision?.attempts.map(a => a.model)).toEqual(['jev', 'jev2'])
    expect(track).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', callType: 'routing' }))
  })

  it('a reserve answers when the main model fails', async () => {
    const decide = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'boom', latencyMs: 1, timedOut: false })
      .mockResolvedValueOnce(answers([1, 1, 5]))
    const out = await RANKING_MAP['decision-model'](input(decide).input)
    expect(out.models[0]!.model).toBe('c')
    expect(out.decision).toMatchObject({ model: 'jev2', defaultApplied: false })
  })

  it('too uncertain: default ranks, reason uncertain', async () => {
    const out = await RANKING_MAP['decision-model'](input(vi.fn(async () => answers([1, 5, 3], 0.2))).input)
    expect(out.decision).toMatchObject({ defaultApplied: true, reason: 'uncertain', confidence: 0.2 })
    expect(out.models.map(m => m.model)).toEqual(['a', 'b', 'c'])
  })

  it('answer missing a candidate is unusable: default ranks', async () => {
    const out = await RANKING_MAP['decision-model'](input(vi.fn(async () => answers([5, 5]))).input)
    expect(out.decision).toMatchObject({ defaultApplied: true, reason: 'unavailable' })
  })

  it('no decision model configured or not a decision model: default ranks', async () => {
    expect((await RANKING_MAP['decision-model'](input(vi.fn(), null).input)).decision).toMatchObject({ defaultApplied: true })
    const out = await rankWithDecisionModel([{ id: 'a', signals: [] }], { model: 'a' }, { request, router, deps: { models: async () => [chat('a')], decide: vi.fn() as never, track: vi.fn(async () => {}) as never } })
    expect(out).toMatchObject({ ok: false, reason: 'unavailable' })
  })

  it('state lists every candidate with every policy result', () => {
    const s = rankingState(request, [{ id: 'm1', label: 'Model 1', signals: [{ name: 'cheapest', value: 1 }] }])
    expect(s).toContain('c0 = Model 1: cheapest=1.00')
    expect(s).toContain('scrivi codice')
  })
})
