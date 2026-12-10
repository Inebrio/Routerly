import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))

import { isAllowed, getViolatedLimits, getLimitUsageSnapshot, isAllowedForRoutingModel } from './budget.js'
import { readConfig } from '../config/loader.js'
import type { ModelConfig, RouterConfig, RouterToken, UsageRecord } from '@routerly/shared'

/**
 * ROUT-1360 AC5: an install without spend limits behaves exactly as before. The expected values were
 * produced by the budget module as it was before spend limits existed (nested groups, router, token
 * and model limits, tokens and records with and without a user).
 */
const NOW = '2026-06-10T12:00:00.000Z'
const daily = (metric: 'cost' | 'calls', value: number) => ({ metric, windowType: 'period' as const, period: 'daily' as const, value })

const model = { id: 'm', name: 'm', provider: 'openai', endpoint: 'x', cost: { inputPerMillion: 1, outputPerMillion: 3 }, limits: [daily('cost', 100)] } as ModelConfig
const router = (id: string, limits: unknown[] = []) =>
  ({ id, name: id, tokens: [], members: [], models: [{ modelId: 'm', ...(limits.length ? { limits } : {}) }] }) as unknown as RouterConfig
const routers = [router('a', [daily('calls', 10)]), router('b'), router('free')]
const groups = [
  { id: 'org', name: 'Org', routerIds: [], limits: [daily('cost', 10)], createdAt: NOW },
  { id: 'team', name: 'Team', parentId: 'org', routerIds: ['a', 'b'], limits: [daily('calls', 3)], createdAt: NOW },
]
const token = (userId?: string) => ({ id: 't', ...(userId ? { userId } : {}) }) as unknown as RouterToken
const record = (routerId: string, i: number, userId?: string) => ({
  id: `${routerId}-${i}`, timestamp: '2026-06-10T10:00:00.000Z', routerId, modelId: 'm', inputTokens: 10, outputTokens: 5,
  cost: 1, outcome: 'success', ...(userId ? { userId } : {}),
}) as unknown as UsageRecord
const records = [record('a', 1, 'u1'), record('a', 2), record('b', 1, 'u2'), record('free', 1, 'u1')]

const resetsAt = '2026-06-11T00:00:00.000Z'
const snap = (metric: string, value: number, current: number) =>
  ({ metric, window: 'daily', value, current, remaining: value - current, resetsAt, source: 'estimated' })
const teamViolation = { ...snap('calls', 3, 3), group: 'Team' }

const expected: Record<string, { allowed: boolean; routing: boolean; violated: unknown[]; usage: unknown[] }> = {
  a: { allowed: false, routing: false, violated: [teamViolation], usage: [snap('calls', 10, 2)] },
  b: { allowed: false, routing: false, violated: [teamViolation], usage: [snap('cost', 100, 1)] },
  free: { allowed: true, routing: true, violated: [], usage: [snap('cost', 100, 1)] },
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(NOW)) })
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })

describe.each([['no spend limit (missing file reads as [])', []]])('current configuration, %s', (_label, spendLimits) => {
  beforeEach(() => {
    vi.mocked(readConfig).mockImplementation((async (key: string) =>
      key === 'spendGroups' ? groups : key === 'spendLimits' ? spendLimits : records) as never)
  })

  it.each([undefined, 'u1', 'nobody'])('decisions and snapshots are unchanged (token user %s)', async (userId) => {
    const t = token(userId)
    for (const r of routers) {
      const want = expected[r.id]!
      expect(await isAllowed(model, r, t), r.id).toBe(want.allowed)
      expect(await isAllowedForRoutingModel(model, r.id, t), r.id).toBe(want.routing)
      expect(await getViolatedLimits(model, r, t), r.id).toStrictEqual(want.violated)
      expect(await getLimitUsageSnapshot(model, r, t), r.id).toStrictEqual(want.usage)
    }
  })
})
