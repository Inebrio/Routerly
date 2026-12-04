import { describe, it, expect } from 'vitest'
import type { EffectiveModel, UsageRecord } from '@routerly/shared'
import { computeModelHealth } from './model-health.js'

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0)

function model(id: string): EffectiveModel {
  return { id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1' } as unknown as EffectiveModel
}

function rec(modelId: string, secondsAgo: number, outcome: UsageRecord['outcome'], extra: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id: `${modelId}-${secondsAgo}-${outcome}-${Math.random()}`,
    timestamp: new Date(NOW - secondsAgo * 1000).toISOString(),
    routerId: 'r1', modelId,
    inputTokens: 1, outputTokens: 1, cost: 0, latencyMs: 100,
    outcome, callType: 'completion',
    ...extra,
  } as UsageRecord
}

describe('computeModelHealth (ROUT-1128)', () => {
  it('toolRequests is null when the model had no request with tools in the window (no data, not 0%)', () => {
    const [h] = computeModelHealth([model('a')], [rec('a', 10, 'success')], NOW, [])
    expect(h!.toolRequests).toBeNull()
    expect(h!.status).toBe('healthy')
  })

  it('reports the tool class error rate and its own status, apart from the overall rate', () => {
    const records = [
      rec('a', 10, 'success'),
      rec('a', 20, 'success'),
      rec('a', 30, 'success'),
      rec('a', 40, 'error', { withTools: true, requestRejected: true }),
      rec('a', 50, 'success', { withTools: true }),
    ]
    const [h] = computeModelHealth([model('a')], records, NOW, [])
    expect(h!.errorRate).toBeCloseTo(1 / 5)
    expect(h!.toolRequests).toEqual({ total: 2, errors: 1, errorRate: 0.5, status: 'unavailable' })
  })

  it('a moderation refusal on a request with tools is not a tool-class error', () => {
    const records = [rec('a', 10, 'error', { withTools: true, moderationRefusal: true })]
    const [h] = computeModelHealth([model('a')], records, NOW, [])
    expect(h!.toolRequests).toEqual({ total: 1, errors: 0, errorRate: 0, status: 'healthy' })
  })

  it('records older than five minutes are not in the tool class', () => {
    const records = [rec('a', 400, 'error', { withTools: true, requestRejected: true })]
    const [h] = computeModelHealth([model('a')], records, NOW, [])
    expect(h!.toolRequests).toBeNull()
  })

  it('keeps the existing fields unchanged', () => {
    const [h] = computeModelHealth([model('a')], [rec('a', 10, 'success')], NOW, [])
    expect(h).toMatchObject({ modelId: 'a', name: 'a', provider: 'openai', requestsLastHour: 1, circuitState: 'closed', cooldownUntil: null, lockoutUntil: null })
    expect(h!.p95LatencyMs).toBe(100)
  })
})
