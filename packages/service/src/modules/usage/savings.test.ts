import { describe, it, expect } from 'vitest'
import type { ModelConfig, UsageRecord } from '@routerly/shared'
import { computeSavings, computeSeries, tokenizerRatio } from './savings.js'

function model(id: string, inputPerMillion: number, outputPerMillion: number, cachePerMillion?: number): ModelConfig {
  return {
    id, name: id, provider: 'openai',
    cost: { inputPerMillion, outputPerMillion, ...(cachePerMillion !== undefined ? { cachePerMillion } : {}) },
  } as ModelConfig
}

let seq = 0
function record(partial: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id: `r${++seq}`,
    timestamp: '2026-08-01T10:00:00.000Z',
    routerId: 'p1',
    modelId: 'cheap',
    inputTokens: 1000,
    outputTokens: 1000,
    cost: 0,
    latencyMs: 1000,
    outcome: 'success',
    callType: 'completion',
    ...partial,
  }
}

// cheap: $1/$2 per 1M — expensive: $10/$20 per 1M
const MODELS = [model('cheap', 1, 2), model('expensive', 10, 20)]

describe('computeSavings', () => {
  it('reprices the compared calls against every baseline model', () => {
    // 1000 in + 1000 out on cheap = 0.001 + 0.002 = 0.003
    const s = computeSavings([record({ cost: 0.003 })], MODELS, ['cheap', 'expensive'])
    expect(s.comparedCalls).toBe(1)
    expect(s.comparedCost).toBe(0.003)
    expect(s.comparedInputTokens).toBe(1000)
    expect(s.comparedOutputTokens).toBe(1000)
    expect(s.baselines).toHaveLength(2)
    const cheap = s.baselines.find(b => b.modelId === 'cheap')!
    const expensive = s.baselines.find(b => b.modelId === 'expensive')!
    expect(cheap.cost).toBe(0.003)
    expect(cheap.costDelta).toBe(0)
    expect(expensive.cost).toBe(0.03)
    // routing picked the cheap model: 0.003 actual vs 0.03 on the expensive baseline
    expect(expensive.costDelta).toBe(0.027)
    expect(expensive.costDeltaPercent).toBe(90)
  })

  it('sorts baselines cheapest first', () => {
    const s = computeSavings([record({ cost: 0.003 })], MODELS, ['expensive', 'cheap'])
    expect(s.baselines.map(b => b.modelId)).toEqual(['cheap', 'expensive'])
  })

  it('reports a negative delta when routing cost more than the baseline', () => {
    // all traffic served by the expensive model, cheap as the baseline
    const s = computeSavings([record({ modelId: 'expensive', cost: 0.03 })], MODELS, ['cheap'])
    expect(s.baselines[0]!.cost).toBe(0.003)
    expect(s.baselines[0]!.costDelta).toBe(-0.027)
  })

  it('skips routing, guardrail, failed and zero-token records', () => {
    const s = computeSavings([
      record({ cost: 0.003 }),
      record({ callType: 'routing', cost: 1 }),
      record({ callType: 'guardrail', cost: 1 }),
      record({ outcome: 'error', cost: 1 }),
      record({ outcome: 'blocked', cost: 1 }),
      // pass-through records carry no tokens (T60): nothing to reprice
      record({ inputTokens: 0, outputTokens: 0, cost: 0 }),
    ], MODELS, ['cheap'])
    expect(s.comparedCalls).toBe(1)
    expect(s.comparedCost).toBe(0.003)
  })

  it('treats a record without callType as a client call', () => {
    const noCallType = record({ cost: 0.003 })
    delete noCallType.callType
    const s = computeSavings([noCallType], MODELS, ['cheap'])
    expect(s.comparedCalls).toBe(1)
  })

  it('estimates baseline latency from the model own throughput', () => {
    const s = computeSavings([
      // cheap: 1000ms for 1000 output tokens -> 1 ms/token
      record({ cost: 0.003 }),
      // expensive: 400ms for 1000 output tokens -> 0.4 ms/token
      record({ modelId: 'expensive', latencyMs: 400, cost: 0.03 }),
    ], MODELS, ['cheap', 'expensive'])
    expect(s.comparedOutputTokens).toBe(2000)
    expect(s.comparedLatencyMs).toBe(1400)
    const expensive = s.baselines.find(b => b.modelId === 'expensive')!
    expect(expensive.latencySamples).toBe(1)
    expect(expensive.latencyMs).toBe(800) // 0.4 ms/token x 2000 tokens
    expect(expensive.latencyDeltaMs).toBe(-600) // routing took 1400ms, this baseline would have taken 800ms
  })

  it('leaves the time estimate out when a baseline produced no output token', () => {
    const s = computeSavings([record({ cost: 0.003 })], MODELS, ['expensive'])
    const expensive = s.baselines[0]!
    expect(expensive.latencySamples).toBe(0)
    expect(expensive.latencyMs).toBeUndefined()
    expect(expensive.latencyDeltaMs).toBeUndefined()
    expect(expensive.cost).toBe(0.03) // money is still exact
  })

  it('uses the median throughput, not the mean', () => {
    const s = computeSavings([
      record({ modelId: 'expensive', latencyMs: 100, cost: 0 }),
      record({ modelId: 'expensive', latencyMs: 200, cost: 0 }),
      record({ modelId: 'expensive', latencyMs: 9000, cost: 0 }), // outlier
      record({ cost: 0.003 }),
    ], MODELS, ['expensive'])
    // medians of 0.1, 0.2, 9 ms/token -> 0.2, applied to 4000 output tokens
    expect(s.baselines[0]!.latencyMs).toBe(800)
    expect(s.baselines[0]!.latencySamples).toBe(3)
  })

  it('counts prompt-cache savings against the serving model full input price', () => {
    // cached: $1/M input, $0.10/M cache read -> 1M cached tokens save $0.90
    const models = [model('cached', 1, 2, 0.1)]
    const s = computeSavings(
      [record({ modelId: 'cached', inputTokens: 1_000_000, outputTokens: 10, cachedInputTokens: 1_000_000, cost: 0.1 })],
      models,
      ['cached'],
    )
    expect(s.cache.inputTokens).toBe(1_000_000)
    expect(s.cache.cost).toBe(0.9)
  })

  it('reports no cache saving when the model has no cache price', () => {
    const s = computeSavings(
      [record({ inputTokens: 1000, cachedInputTokens: 1000, cost: 0.003 })],
      MODELS,
      ['cheap'],
    )
    expect(s.cache.inputTokens).toBe(1000)
    expect(s.cache.cost).toBe(0)
  })

  it('keeps cache cost finite when the model has no input price', () => {
    const m = { ...model('free', 0, 0), cost: {} } as unknown as ModelConfig
    const s = computeSavings([record({ modelId: 'free', cachedInputTokens: 500, cost: 0 })], [m], ['free'])
    expect(s.cache.inputTokens).toBe(500)
    expect(s.cache.cost).toBe(0)
  })

  it('drops a baseline whose model no longer exists', () => {
    const s = computeSavings([record({ cost: 0.003 })], MODELS, ['cheap', 'deleted-model'])
    expect(s.baselines.map(b => b.modelId)).toEqual(['cheap'])
  })

  it('returns an empty summary when nothing matches', () => {
    const s = computeSavings([], MODELS, ['cheap'])
    expect(s.comparedCalls).toBe(0)
    expect(s.comparedCost).toBe(0)
    expect(s.cache).toEqual({ inputTokens: 0, cost: 0 })
    expect(s.baselines).toEqual([
      { modelId: 'cheap', cost: 0, costDelta: 0, costDeltaPercent: 0, latencySamples: 0, tokensEstimated: 0, tokenDelta: 0 },
    ])
    expect(s.optimizers).toEqual([])
  })
})

// ── Per-optimizer measured savings (T63) ──────────────────────────────────────

describe('tokenizerRatio', () => {
  it('places each family against o200k, first match winning', () => {
    expect(tokenizerRatio('anthropic/claude-sonnet-4-6')).toBe(1.15)
    expect(tokenizerRatio('gemini/gemini-2.5-pro')).toBe(1.05)
    expect(tokenizerRatio('ollama/qwen3:4b')).toBe(1.1)
    expect(tokenizerRatio('openai/gpt-5.2')).toBe(1)
    expect(tokenizerRatio('openai/text-embedding-3-small')).toBe(1.05)
  })

  it('falls back to the reference for a model it does not recognise', () => {
    expect(tokenizerRatio('acme/whatever')).toBe(1)
  })
})

describe('computeSavings — token counterfactual', () => {
  const TOKENIZED = [model('openai/gpt-5', 1, 2), model('anthropic/claude-x', 10, 20)]

  it('rescales the observed tokens by the ratio between the two tokenizers', () => {
    const s = computeSavings(
      [record({ modelId: 'openai/gpt-5', cost: 0.003 })],
      TOKENIZED,
      ['openai/gpt-5', 'anthropic/claude-x'],
    )
    const same = s.baselines.find(b => b.modelId === 'openai/gpt-5')!
    const claude = s.baselines.find(b => b.modelId === 'anthropic/claude-x')!
    // same family: nothing to rescale
    expect(same.tokensEstimated).toBe(2000)
    expect(same.tokenDelta).toBe(0)
    // 2000 tokens at 1.15 tokens per o200k token
    expect(claude.tokensEstimated).toBe(2300)
    expect(claude.tokenDelta).toBe(300)
  })

  it('reads the ratio of the model that served each call, not one global family', () => {
    const s = computeSavings(
      [record({ modelId: 'anthropic/claude-x', cost: 0.03 })],
      TOKENIZED,
      ['openai/gpt-5'],
    )
    // the same conversation costs fewer tokens on o200k than it did on Claude
    expect(s.baselines[0]!.tokensEstimated).toBe(Math.round(2000 / 1.15))
    expect(s.baselines[0]!.tokenDelta).toBe(Math.round(2000 / 1.15) - 2000)
  })
})

describe('computeSavings — optimizers', () => {
  it('sums tokens removed by each optimizer and prices them on the serving model', () => {
    const s = computeSavings(
      [
        record({ modelId: 'cheap', optimizers: [{ id: 'ccr', tokensBefore: 1000, tokensAfter: 400 }] }),
        record({ modelId: 'expensive', optimizers: [{ id: 'ccr', tokensBefore: 500, tokensAfter: 100 }] }),
      ],
      MODELS,
      ['cheap'],
    )
    const ccr = s.optimizers.find(o => o.id === 'ccr')!
    expect(ccr.calls).toBe(2)
    expect(ccr.tokensSaved).toBe(1000)
    // 600 tokens at $1/1M + 400 tokens at $10/1M
    expect(ccr.costSaved).toBe(0.0006 + 0.004)
    expect(ccr.rolledBack).toBe(0)
  })

  it('keeps one entry per optimizer, most tokens saved first', () => {
    const s = computeSavings(
      [
        record({
          optimizers: [
            { id: 'rtk', tokensBefore: 1000, tokensAfter: 950 },
            { id: 'ccr', tokensBefore: 950, tokensAfter: 300 },
          ],
        }),
      ],
      MODELS,
      ['cheap'],
    )
    expect(s.optimizers.map(o => o.id)).toEqual(['ccr', 'rtk'])
    expect(s.optimizers.map(o => o.tokensSaved)).toEqual([650, 50])
  })

  it('counts a rolled-back step without crediting it any saving', () => {
    const s = computeSavings(
      [record({ optimizers: [{ id: 'caveman', tokensBefore: 1000, tokensAfter: 1000, rolledBack: true }] })],
      MODELS,
      ['cheap'],
    )
    expect(s.optimizers).toEqual([{ id: 'caveman', calls: 0, tokensSaved: 0, costSaved: 0, rolledBack: 1 }])
  })

  it('ignores a step that grew the prompt instead of shrinking it', () => {
    const s = computeSavings(
      [record({ optimizers: [{ id: 'ccr', tokensBefore: 100, tokensAfter: 140 }] })],
      MODELS,
      ['cheap'],
    )
    expect(s.optimizers[0]!.tokensSaved).toBe(0)
    expect(s.optimizers[0]!.costSaved).toBe(0)
  })

  it('still counts tokens when the serving model no longer exists, at no cost', () => {
    const s = computeSavings(
      [record({ modelId: 'deleted', optimizers: [{ id: 'ccr', tokensBefore: 1000, tokensAfter: 400 }] })],
      MODELS,
      ['cheap'],
    )
    expect(s.optimizers).toEqual([{ id: 'ccr', calls: 1, tokensSaved: 600, costSaved: 0, rolledBack: 0 }])
  })

  it('leaves out records the counterfactual already excludes', () => {
    const s = computeSavings(
      [
        record({ callType: 'routing', optimizers: [{ id: 'ccr', tokensBefore: 1000, tokensAfter: 400 }] }),
        record({ outcome: 'error', optimizers: [{ id: 'ccr', tokensBefore: 1000, tokensAfter: 400 }] }),
      ],
      MODELS,
      ['cheap'],
    )
    expect(s.optimizers).toEqual([])
  })
})

describe('computeSavings — compactor', () => {
  const stat = (outcome: string, tokensBefore: number, tokensAfter: number) =>
    ({ modelId: 'cheap', contextWindow: 8000, target: 6400, tokensBefore, tokensAfter, outcome, steps: [] }) as NonNullable<UsageRecord['compactor']>

  it('is zeros when nothing happened, and stays apart from optimizers', () => {
    const s = computeSavings([record()], MODELS, [])
    expect(s.compactor).toEqual({ calls: 0, tokensSaved: 0, summaryCostUsd: 0, cacheRewrites: 0 })
    expect(s.optimizers).toEqual([])
  })

  it('counts compacted and target-missed compared calls, sums the non-negative saving', () => {
    const s = computeSavings(
      [
        record({ compactor: stat('compacted', 9000, 5000) }),
        record({ compactor: stat('target-missed', 9000, 7000) }),
        record({ compactor: stat('fits', 1000, 1000) }),
        record({ compactor: stat('skipped', 9000, 9000) }),
        record({ compactor: stat('compacted', 100, 150) }),
      ],
      MODELS,
      [],
    )
    expect(s.compactor).toEqual({ calls: 3, tokensSaved: 6000, summaryCostUsd: 0, cacheRewrites: 0 })
  })

  it('counts the compactions that rewrote a provider prompt cache (ROUT-1069)', () => {
    const s = computeSavings(
      [
        record({ compactor: { ...stat('compacted', 9000, 5000), cacheRewrite: true } }),
        record({ compactor: { ...stat('unchecked', 9000, 8000), cacheRewrite: true } }),
        record({ compactor: stat('compacted', 9000, 5000) }),
        record({ outcome: 'error', compactor: { ...stat('compacted', 9000, 5000), cacheRewrite: true } }),
      ],
      MODELS,
      [],
    )
    expect(s.compactor!.cacheRewrites).toBe(2)
  })

  it('ignores records outside the compared set for calls and saving', () => {
    const s = computeSavings(
      [
        record({ outcome: 'error', compactor: stat('compacted', 9000, 5000) }),
        record({ callType: 'routing', compactor: stat('compacted', 9000, 5000) }),
      ],
      MODELS,
      [],
    )
    expect(s.compactor).toMatchObject({ calls: 0, tokensSaved: 0 })
  })

  it('sums the cost of successful compaction records over every record, not only compared ones', () => {
    const s = computeSavings(
      [
        record({ callType: 'compaction', cost: 0.0004 }),
        record({ callType: 'compaction', cost: 0.0006 }),
        record({ callType: 'compaction', cost: 0.5, outcome: 'error' }),
        record({ callType: 'completion', cost: 0.003 }),
      ],
      MODELS,
      [],
    )
    expect(s.compactor!.summaryCostUsd).toBe(0.001)
    expect(s.comparedCalls).toBe(1)
    expect(s.comparedCost).toBe(0.003)
  })
})

describe('computeSeries', () => {
  const at = (timestamp: string, partial: Partial<UsageRecord> = {}) => record({ timestamp, cost: 0.003, ...partial })

  const seriesOf = (records: UsageRecord[], bucket: 'hour' | 'day', baselines = ['cheap', 'expensive']) =>
    computeSeries(records, MODELS, computeSavings(records, MODELS, baselines), bucket)

  it('buckets by hour', () => {
    const s = seriesOf([at('2026-08-01T10:15:00.000Z'), at('2026-08-01T10:47:00.000Z'), at('2026-08-01T11:02:00.000Z')], 'hour')
    expect(s.bucket).toBe('hour')
    expect(s.points.map(p => p.bucket)).toEqual(['2026-08-01T10', '2026-08-01T11'])
    expect(s.points[0]!.calls).toBe(2)
    expect(s.points[1]!.calls).toBe(1)
  })

  it('buckets by day', () => {
    const s = seriesOf([at('2026-07-31T23:00:00.000Z'), at('2026-08-01T01:00:00.000Z')], 'day')
    expect(s.points.map(p => p.bucket)).toEqual(['2026-07-31', '2026-08-01'])
  })

  it('sums cost and tokens inside a bucket', () => {
    const s = seriesOf([at('2026-08-01T10:00:00.000Z'), at('2026-08-01T10:30:00.000Z', { cachedInputTokens: 400 })], 'hour')
    expect(s.points[0]!.cost).toBe(0.006)
    expect(s.points[0]!.inputTokens).toBe(2000)
    expect(s.points[0]!.outputTokens).toBe(2000)
    expect(s.points[0]!.cachedInputTokens).toBe(400)
    expect(s.points[0]!.latencyMs).toBe(2000)
  })

  it('prices the counterfactual against the costliest baseline', () => {
    const s = seriesOf([at('2026-08-01T10:00:00.000Z')], 'hour')
    expect(s.baselineModelId).toBe('expensive')
    // 1000 in + 1000 out at $10/$20 per 1M
    expect(s.points[0]!.baselineCost).toBe(0.03)
  })

  it('prices every paid baseline, cheapest first', () => {
    const s = seriesOf([at('2026-08-01T10:00:00.000Z')], 'hour')
    expect(s.baselineModelIds).toEqual(['cheap', 'expensive'])
    expect(s.points[0]!.baselineCosts).toEqual({ cheap: 0.003, expensive: 0.03 })
  })

  it('leaves a free baseline out of the per-model repricing', () => {
    const models = [...MODELS, model('free', 0, 0)]
    const records = [at('2026-08-01T10:00:00.000Z')]
    const s = computeSeries(records, models, computeSavings(records, models, ['free', 'cheap']), 'hour')
    expect(s.baselineModelIds).toEqual(['cheap'])
    expect(s.points[0]!.baselineCosts).toEqual({ cheap: 0.003 })
  })

  it('estimates baseline latency from that baseline own throughput', () => {
    const records = [
      at('2026-08-01T10:00:00.000Z'),
      at('2026-08-01T11:00:00.000Z', { modelId: 'expensive', cost: 0.03, latencyMs: 4000 }),
    ]
    const s = seriesOf(records, 'hour')
    // expensive runs at 4 ms per output token, each bucket produced 1000 output tokens
    expect(s.points.map(p => p.baselineLatencyMs)).toEqual([4000, 4000])
  })

  it('leaves the counterfactual empty when there is no baseline', () => {
    const s = seriesOf([at('2026-08-01T10:00:00.000Z')], 'hour', [])
    expect(s.baselineModelId).toBeUndefined()
    expect(s.baselineModelIds).toEqual([])
    expect(s.points[0]!.baselineCost).toBe(0)
    expect(s.points[0]!.baselineCosts).toEqual({})
    expect(s.points[0]!.baselineLatencyMs).toBe(0)
  })

  it('counts only the records the savings summary compares', () => {
    const s = seriesOf([
      at('2026-08-01T10:00:00.000Z'),
      at('2026-08-01T10:10:00.000Z', { outcome: 'error' }),
      at('2026-08-01T10:20:00.000Z', { callType: 'routing' }),
      at('2026-08-01T10:30:00.000Z', { inputTokens: 0, outputTokens: 0 }),
    ], 'hour')
    expect(s.points[0]!.calls).toBe(1)
  })

  it('leaves quiet buckets out instead of zero filling them', () => {
    const s = seriesOf([at('2026-08-01T10:00:00.000Z'), at('2026-08-01T14:00:00.000Z')], 'hour')
    expect(s.points).toHaveLength(2)
  })

  it('keeps the most recent 60 buckets, oldest first', () => {
    const records = Array.from({ length: 70 }, (_, i) =>
      at(`2026-08-01T${String(i % 24).padStart(2, '0')}:00:00.000Z`.replace('2026-08-01', `2026-06-${String((i % 28) + 1).padStart(2, '0')}`)))
    const s = seriesOf(records, 'day')
    expect(s.points.length).toBeLessThanOrEqual(60)
    const buckets = s.points.map(p => p.bucket)
    expect([...buckets].sort()).toEqual(buckets)
  })

  it('returns no point at all when nothing is comparable', () => {
    const s = seriesOf([at('2026-08-01T10:00:00.000Z', { outcome: 'blocked' })], 'hour')
    expect(s.points).toEqual([])
  })
})

describe('computeSavings — pricing tiers (ROUT-974)', () => {
  // tiered: $1/$2 base, $3/$6 above 500k input tokens, $0.3 cache read in that tier
  const tiered = {
    ...model('tiered', 1, 2, 0.1),
    cost: {
      inputPerMillion: 1, outputPerMillion: 2, cachePerMillion: 0.1,
      pricingTiers: [{ metric: 'context_tokens', above: 500_000, inputPerMillion: 3, outputPerMillion: 6, cachePerMillion: 0.3 }],
    },
  } as ModelConfig

  it('prices optimizer savings at the tier the call input reaches', () => {
    const s = computeSavings(
      [record({ modelId: 'tiered', inputTokens: 600_000, optimizers: [{ id: 'ccr', tokensBefore: 1000, tokensAfter: 400 }] })],
      [...MODELS, tiered],
      ['cheap'],
    )
    // 600 tokens at $3/1M (tier), not $1/1M (base)
    expect(s.optimizers.find(o => o.id === 'ccr')!.costSaved).toBeCloseTo(0.0018, 9)
  })

  it('prices the cache saving at the tier cache rate', () => {
    const s = computeSavings(
      [record({ modelId: 'tiered', inputTokens: 600_000, outputTokens: 0, cachedInputTokens: 100_000, cost: 0 })],
      [...MODELS, tiered],
      ['cheap'],
    )
    // 100k cached: tier input 3 - tier cache 0.3 = 2.7 per 1M
    expect(s.cache.cost).toBeCloseTo(0.27, 9)
  })

  it('reprices a baseline model with its tier', () => {
    const s = computeSavings([record({ inputTokens: 600_000, outputTokens: 0, cost: 0 })], [...MODELS, tiered], ['tiered'])
    expect(s.baselines.find(b => b.modelId === 'tiered')!.cost).toBeCloseTo(1.8, 9)
  })
})
