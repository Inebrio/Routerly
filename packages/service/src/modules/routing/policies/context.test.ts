import { describe, it, expect } from 'vitest'
import { contextPolicy } from './context.js'
import type { PolicyInput } from './types.js'
import type { ModelConfig } from '@routerly/shared'

function makeModel(id: string, contextWindow?: number): ModelConfig {
  return {
    id,
    name: id,
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1',
    cost: { inputPerMillion: 1, outputPerMillion: 3 },
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  }
}

function makeInput(messages: any[], candidates: PolicyInput['candidates']): PolicyInput {
  return { request: { model: 'auto', messages }, candidates } as PolicyInput
}

describe('contextPolicy', () => {
  it('returns 1.0 for model without contextWindow configured', async () => {
    const result = await contextPolicy(makeInput(
      [{ role: 'user', content: 'hello' }],
      [{ model: makeModel('unlimited') }],
    ))
    expect(result.routing[0]!.point).toBe(1.0)
    expect(result.routing[0]!.contextWindow).toBeNull()
  })

  it('returns 1.0 when request easily fits in contextWindow', async () => {
    // 80 chars → ~20 tokens, well within 1000
    const msg = 'x'.repeat(80)
    const result = await contextPolicy(makeInput(
      [{ role: 'user', content: msg }],
      [{ model: makeModel('m', 1000) }],
    ))
    expect(result.routing[0]!.point).toBe(1.0)
  })

  it('hard blocks model when estimatedTokens >= contextWindow', async () => {
    // 4000 chars → ~1000 tokens → exactly at contextWindow of 1000
    const msg = 'x'.repeat(4000)
    const result = await contextPolicy(makeInput(
      [{ role: 'user', content: msg }],
      [{ model: makeModel('m', 1000) }],
    ))
    expect(result.routing[0]!.point).toBe(0.0)
    expect(result.excludes).toContain('m')
  })

  it('hard blocks when request clearly exceeds contextWindow', async () => {
    // 8000 chars → ~2000 tokens > contextWindow of 100
    const msg = 'x'.repeat(8000)
    const result = await contextPolicy(makeInput(
      [{ role: 'user', content: msg }],
      [{ model: makeModel('m', 100) }],
    ))
    expect(result.routing[0]!.point).toBe(0.0)
  })

  it('applies linear penalty in warning zone (80-100% usage)', async () => {
    // 90% usage: 3600 chars → ~900 tokens for contextWindow=1000 → 90%
    const msg = 'x'.repeat(3600)
    const result = await contextPolicy(makeInput(
      [{ role: 'user', content: msg }],
      [{ model: makeModel('m', 1000) }],
    ))
    const point = result.routing[0]!.point
    expect(point).toBeGreaterThan(0)
    expect(point).toBeLessThan(1)
  })

  it('does not add excludes field when all models pass', async () => {
    const result = await contextPolicy(makeInput(
      [{ role: 'user', content: 'hi' }],
      [{ model: makeModel('m', 10000) }],
    ))
    expect(result.excludes).toBeUndefined()
  })

  it('handles array content parts', async () => {
    const result = await contextPolicy(makeInput(
      [{ role: 'user', content: [{ type: 'text', text: 'hello world' }] }],
      [{ model: makeModel('m', 10000) }],
    ))
    expect(result.routing[0]!.point).toBe(1.0)
    expect(result.routing[0]!.estimatedTokens).toBeGreaterThan(0)
  })

  it('handles content parts without text field', async () => {
    const result = await contextPolicy(makeInput(
      [{ role: 'user', content: [{ type: 'image_url' }] }],
      [{ model: makeModel('m', 100) }],
    ))
    expect(result.routing[0]!.estimatedTokens).toBe(0)
  })

  it('handles empty messages array', async () => {
    const result = await contextPolicy(makeInput(
      [],
      [{ model: makeModel('m', 100) }],
    ))
    expect(result.routing[0]!.point).toBe(1.0)
    expect(result.routing[0]!.estimatedTokens).toBe(0)
  })

  it('returns estimatedTokens in routing entry', async () => {
    const msg = 'a'.repeat(400) // 400 chars → 100 tokens
    const result = await contextPolicy(makeInput(
      [{ role: 'user', content: msg }],
      [{ model: makeModel('m', 10000) }],
    ))
    expect(result.routing[0]!.estimatedTokens).toBe(100)
  })

  it('handles request without messages property (messages ?? [] branch, line 25)', async () => {
    // Pass a request that has no messages field at all → hits the ?? [] fallback
    const result = await contextPolicy({
      request: { model: 'auto' } as any,
      candidates: [{ model: makeModel('m', 1000) }],
    } as PolicyInput)
    expect(result.routing[0]!.estimatedTokens).toBe(0)
    expect(result.routing[0]!.point).toBe(1.0)
  })

  it('handles message with null/undefined content (return sum branch, line 30)', async () => {
    // A message whose content is neither string nor array → hits the bare `return sum` branch
    const result = await contextPolicy(makeInput(
      [{ role: 'user', content: null as any }],
      [{ model: makeModel('m', 1000) }],
    ))
    expect(result.routing[0]!.estimatedTokens).toBe(0)
    expect(result.routing[0]!.point).toBe(1.0)
  })

  it('counts Anthropic system, tools, tool_use and tool_result content', async () => {
    const big = 'x'.repeat(60_000) // ~15k tokens each
    const candidates = [{ model: makeModel('small', 12_000) }, { model: makeModel('large', 100_000) }]
    const run = (req: Record<string, unknown>) =>
      contextPolicy({ request: { model: 'auto', ...req }, candidates } as PolicyInput)
    expect((await run({ messages: [{ role: 'user', content: 'hi' }], system: big })).excludes).toEqual(['small'])
    expect((await run({ messages: [{ role: 'user', content: 'hi' }], system: [{ type: 'text', text: big }] })).excludes).toEqual(['small'])
    expect((await run({ messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 't', description: big }] })).excludes).toEqual(['small'])
    expect((await run({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: big }] }] })).excludes).toEqual(['small'])
    expect((await run({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: big }] }] }] })).excludes).toEqual(['small'])
    expect((await run({ messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 't', input: { v: big } }] }] })).excludes).toEqual(['small'])
  })

  describe('soft mode (allowCompaction + compactorActive)', () => {
    // window 1000; chars/4 = tokens
    const run = (tokens: number, config: unknown, compactorActive?: boolean) =>
      contextPolicy({
        request: { model: 'auto', messages: [{ role: 'user', content: 'x'.repeat(tokens * 4) }] },
        candidates: [{ model: makeModel('m', 1000) }],
        config,
        ...(compactorActive !== undefined ? { compactorActive } : {}),
      } as PolicyInput)

    it('over the window within the default ratio: not excluded, point 0.8', async () => {
      const r = await run(1300, { allowCompaction: true }, true)
      expect(r.routing[0]!.point).toBe(0.8)
      expect(r.excludes).toBeUndefined()
      expect(r.routing[0]).toEqual({ model: 'm', point: 0.8, estimatedTokens: 1300, contextWindow: 1000 })
    })

    it('inside the window warn zone: point is min(penalty, compactScore)', async () => {
      const mild = await run(810, { allowCompaction: true }, true) // formula ~0.96 > 0.8
      expect(mild.routing[0]!.point).toBe(0.8)
      const harsh = await run(990, { allowCompaction: true }, true) // formula ~0.15 < 0.8
      expect(harsh.routing[0]!.point).toBeLessThan(0.2)
      expect(harsh.excludes).toBeUndefined()
    })

    it('request within 80% of the window keeps the full point', async () => {
      expect((await run(500, { allowCompaction: true }, true)).routing[0]!.point).toBe(1.0)
    })

    it('above the feasibility ratio: excluded as today', async () => {
      const r = await run(2500, { allowCompaction: true }, true)
      expect(r.routing[0]!.point).toBe(0)
      expect(r.excludes).toEqual(['m'])
    })

    it('exactly at the feasibility ratio is still a candidate', async () => {
      expect((await run(2000, { allowCompaction: true }, true)).excludes).toBeUndefined()
    })

    it('compactor not active (false or absent): excluded as today', async () => {
      expect((await run(1300, { allowCompaction: true }, false)).excludes).toEqual(['m'])
      expect((await run(1300, { allowCompaction: true })).excludes).toEqual(['m'])
    })

    it('allowCompaction false or absent: excluded as today', async () => {
      expect((await run(1300, { allowCompaction: false }, true)).excludes).toEqual(['m'])
      expect((await run(1300, {}, true)).excludes).toEqual(['m'])
      expect((await run(1300, undefined, true)).excludes).toEqual(['m'])
    })

    it('custom feasibilityRatio and compactScore', async () => {
      const cfg = { allowCompaction: true, feasibilityRatio: 1.5, compactScore: 0.4 }
      const inside = await run(1400, cfg, true)
      expect(inside.routing[0]!.point).toBe(0.4)
      expect(inside.excludes).toBeUndefined()
      expect((await run(1600, cfg, true)).excludes).toEqual(['m'])
    })

    it('compactScore 0 keeps the candidate in the pool only by the ratio rule', async () => {
      const r = await run(1300, { allowCompaction: true, compactScore: 0 }, true)
      expect(r.routing[0]!.point).toBe(0)
    })
  })
})
