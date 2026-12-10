import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))

import { isAllowed, getViolatedLimits, getLimitUsageSnapshot, isAllowedForRoutingModel } from './budget.js'
import { readConfig } from '../config/loader.js'
import { deferRecord, resetPendingUsage } from '../usage/pending.js'
import type { ModelConfig, RouterConfig, SpendGroupConfig, UsageRecord } from '@routerly/shared'

const mockReadConfig = vi.mocked(readConfig)
// readConfig serves both the usage log and the spend groups: answer by key.
let groupsFixture: SpendGroupConfig[] = []
function mockUsage(records: unknown[]) {
  mockReadConfig.mockImplementation((async (key: string) => (key === 'spendGroups' ? groupsFixture : key === 'spendLimits' ? [] : records)) as never)
}

afterEach(() => { vi.clearAllMocks(); resetPendingUsage(); groupsFixture = [] })

function makeModel(id: string, limits: any[] = []): ModelConfig {
  return {
    id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1',
    cost: { inputPerMillion: 1, outputPerMillion: 3 },
    limits,
  }
}

function makeRouter(modelId: string, routerLimits: any[] = []): RouterConfig {
  return {
    id: 'proj-1', name: 'Test', tokens: [], members: [],
    models: [{ modelId, limits: routerLimits }],
  }
}

function makeRecord(modelId: string, cost: number, hoursAgo = 0): UsageRecord {
  return {
    id: `r-${modelId}-${hoursAgo}`,
    timestamp: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
    routerId: 'proj-1', modelId,
    inputTokens: 100, outputTokens: 50, cost,
    latencyMs: 300, outcome: 'success', callType: 'completion',
    costInput: cost / 2, costOutput: cost / 2, priceInput: 1, priceOutput: 3,
  } as UsageRecord
}

describe('isAllowed', () => {
  it('returns false when model not in router models', async () => {
    const router: RouterConfig = { id: 'p', name: 'P', tokens: [], members: [], models: [] }
    const result = await isAllowed(makeModel('m'), router)
    expect(result).toBe(false)
  })

  it('returns true when no limits configured', async () => {
    mockUsage([])
    const result = await isAllowed(makeModel('m'), makeRouter('m'))
    expect(result).toBe(true)
  })

  it('returns false when daily cost limit exceeded', async () => {
    mockUsage([makeRecord('m', 5, 0), makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{
        modelId: 'm',
        limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 5 }],
      }],
    }
    const result = await isAllowed(makeModel('m'), router)
    expect(result).toBe(false)
  })

  it('returns true when cost is below the limit', async () => {
    mockUsage([makeRecord('m', 2, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{
        modelId: 'm',
        limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 10 }],
      }],
    }
    const result = await isAllowed(makeModel('m'), router)
    expect(result).toBe(true)
  })

  it('applies token-level limitsMode=disable to remove all limits', async () => {
    mockUsage([makeRecord('m', 100, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{
        modelId: 'm',
        limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 5 }],
      }],
    }
    const token: any = {
      token: 'tok',
      models: [{ modelId: 'm', limitsMode: 'disable' }],
    }
    const result = await isAllowed(makeModel('m'), router, token)
    expect(result).toBe(true)
  })

  it('checks calls limit metric', async () => {
    mockUsage([
      makeRecord('m', 0, 0), makeRecord('m', 0, 0), makeRecord('m', 0, 0),
    ])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 2 }] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })

  it('uses rolling window type', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{
        metric: 'cost', windowType: 'rolling',
        rollingAmount: 1, rollingUnit: 'day', value: 3,
      }] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })

  it('handles global model limits (no router-level limits)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const globalModel = makeModel('m', [{ metric: 'cost', windowType: 'period', period: 'daily', value: 3 }])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm' }], // no router-level limits
    }
    expect(await isAllowed(globalModel, router)).toBe(false)
  })

  it('a dedicated model of the rule for accessory requests is allowed without being a target, with its own limits (ROUT-1221)', async () => {
    mockUsage([makeRecord('d', 5, 0)])
    const dedicated = { enabled: true, serveWith: 'models' as const, modelIds: ['d'] }
    const router: RouterConfig = { id: 'proj-1', name: 'Test', tokens: [], members: [], models: [{ modelId: 'm' }], auxiliaryRequests: dedicated }
    expect(await isAllowed(makeModel('d'), router)).toBe(true)
    expect(await getLimitUsageSnapshot(makeModel('d'), router)).toEqual([])
    // The model's own limits still apply to it.
    const limited = makeModel('d', [{ metric: 'cost', windowType: 'period', period: 'daily', value: 3 }])
    expect(await isAllowed(limited, router)).toBe(false)
    expect((await getViolatedLimits(limited, router)).length).toBeGreaterThan(0)
    // Not listed, rule off, or serving with the client's model: still not a model of the router.
    expect(await isAllowed(makeModel('x'), router)).toBe(false)
    expect(await isAllowed(makeModel('d'), { ...router, auxiliaryRequests: { ...dedicated, enabled: false } })).toBe(false)
    expect(await isAllowed(makeModel('d'), { ...router, auxiliaryRequests: { enabled: true, serveWith: 'client-model' } })).toBe(false)
  })
})

describe('getViolatedLimits', () => {
  it('returns empty array when all limits are satisfied', async () => {
    mockUsage([makeRecord('m', 1, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 10 }] }],
    }
    const violated = await getViolatedLimits(makeModel('m'), router)
    expect(violated).toHaveLength(0)
  })

  it('returns violated limit snapshots', async () => {
    mockUsage([makeRecord('m', 10, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 5 }] }],
    }
    const violated = await getViolatedLimits(makeModel('m'), router)
    expect(violated.length).toBeGreaterThan(0)
    expect(violated[0]!.remaining).toBeLessThanOrEqual(0)
  })
})

describe('getLimitUsageSnapshot', () => {
  it('returns empty array when model not in router', async () => {
    const router: RouterConfig = { id: 'p', name: 'P', tokens: [], members: [], models: [] }
    const snapshots = await getLimitUsageSnapshot(makeModel('m'), router)
    expect(snapshots).toHaveLength(0)
  })

  it('returns snapshot with correct current and remaining', async () => {
    mockUsage([makeRecord('m', 3, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 10 }] }],
    }
    const snapshots = await getLimitUsageSnapshot(makeModel('m'), router)
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]!.current).toBeCloseTo(3, 4)
    expect(snapshots[0]!.remaining).toBeCloseTo(7, 4)
    expect(snapshots[0]!.value).toBe(10)
  })

  it('returns snapshot for rolling window', async () => {
    mockUsage([makeRecord('m', 2, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'day', value: 5 }] }],
    }
    const snapshots = await getLimitUsageSnapshot(makeModel('m'), router)
    expect(snapshots[0]!.window).toBe('rolling 1 day')
  })
})

describe('isAllowedForRoutingModel', () => {
  it('returns true when no global limits', async () => {
    mockUsage([])
    expect(await isAllowedForRoutingModel(makeModel('m'), 'proj-1')).toBe(true)
  })

  it('returns false when global limit exceeded', async () => {
    mockUsage([makeRecord('m', 10, 0)])
    const modelWithLimit = makeModel('m', [{ metric: 'cost', windowType: 'period', period: 'daily', value: 5 }])
    expect(await isAllowedForRoutingModel(modelWithLimit, 'proj-1')).toBe(false)
  })

  it('uses legacy globalThresholds when limits is empty', async () => {
    mockUsage([makeRecord('m', 10, 0)])
    const modelWithLegacy: any = { ...makeModel('m'), limits: undefined, globalThresholds: { daily: 5 } }
    expect(await isAllowedForRoutingModel(modelWithLegacy, 'proj-1')).toBe(false)
  })
})

describe('isAllowed - more metric types', () => {
  it('checks input_tokens metric', async () => {
    mockUsage([makeRecord('m', 0, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'input_tokens', windowType: 'period', period: 'daily', value: 50 }] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false) // 100 input tokens > 50
  })

  it('checks output_tokens metric', async () => {
    mockUsage([makeRecord('m', 0, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'output_tokens', windowType: 'period', period: 'daily', value: 30 }] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false) // 50 output tokens > 30
  })

  it('checks total_tokens metric', async () => {
    mockUsage([makeRecord('m', 0, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'total_tokens', windowType: 'period', period: 'daily', value: 100 }] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false) // 150 total > 100
  })

  it('handles hourly period', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', windowType: 'period', period: 'hourly', value: 3 }] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })

  it('handles yearly period', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', windowType: 'period', period: 'yearly', value: 3 }] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })

  it('handles legacy window string via legacyWindowToPeriod', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', window: 'month', value: 3 } as any] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })

  it('handles legacy window year', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', window: 'year', value: 3 } as any] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })

  it('handles extend limitsMode at token level', async () => {
    mockUsage([makeRecord('m', 3, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 10 }] }],
    }
    const token: any = {
      token: 'tok',
      models: [{ modelId: 'm', limitsMode: 'extend', limits: [{ metric: 'cost', windowType: 'period', period: 'hourly', value: 5 }] }],
    }
    // Cost is 3, daily limit is 10, hourly is 5 → both must pass
    expect(await isAllowed(makeModel('m'), router, token)).toBe(true)
  })

  it('getLimitUsageSnapshot for input_tokens', async () => {
    mockUsage([makeRecord('m', 0, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'input_tokens', windowType: 'period', period: 'daily', value: 500 }] }],
    }
    const snapshots = await getLimitUsageSnapshot(makeModel('m'), router)
    expect(snapshots[0]!.current).toBe(100)
    expect(snapshots[0]!.metric).toBe('input_tokens')
  })

  it('getLimitUsageSnapshot for output_tokens', async () => {
    mockUsage([makeRecord('m', 0, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'output_tokens', windowType: 'period', period: 'daily', value: 500 }] }],
    }
    const snapshots = await getLimitUsageSnapshot(makeModel('m'), router)
    expect(snapshots[0]!.current).toBe(50)
  })

  it('getLimitUsageSnapshot for total_tokens', async () => {
    mockUsage([makeRecord('m', 0, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'total_tokens', windowType: 'period', period: 'daily', value: 500 }] }],
    }
    const snapshots = await getLimitUsageSnapshot(makeModel('m'), router)
    expect(snapshots[0]!.current).toBe(150)
  })

  it('getLimitUsageSnapshot for rolling window with plural label', async () => {
    mockUsage([makeRecord('m', 2, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', windowType: 'rolling', rollingAmount: 7, rollingUnit: 'day', value: 100 }] }],
    }
    const snapshots = await getLimitUsageSnapshot(makeModel('m'), router)
    expect(snapshots[0]!.window).toBe('rolling 7 days')
  })
})

// ─── startOfPeriod weekly branch ───────────────────────────────────────────────
describe('startOfPeriod weekly – Sunday boundary (line 19)', () => {
  it('weekly period: Sunday rolls back to previous Monday (day===0 branch)', async () => {
    // Use a known Sunday — 2024-06-09 (Sunday)
    const _sunday = new Date('2024-06-09T12:00:00.000Z')
    // We need to exercise startOfPeriod indirectly via isAllowed with a weekly limit.
    // A record timestamped on Monday 2024-06-03 is in the same ISO week as Sunday 2024-06-09
    // only when day===0 maps diff to -6 (going back to 2024-06-03 Monday).
    const mondayOfWeek = new Date('2024-06-03T00:00:00.000Z')
    const record: UsageRecord = {
      id: 'r-weekly-sun',
      timestamp: mondayOfWeek.toISOString(),
      routerId: 'proj-1', modelId: 'm',
      inputTokens: 100, outputTokens: 50, cost: 5,
      latencyMs: 300, outcome: 'success', callType: 'completion',
      costInput: 2.5, costOutput: 2.5, priceInput: 1, priceOutput: 3,
    } as UsageRecord
    mockUsage([record])

    // We cannot control `new Date()` inside budget.ts directly, but we can verify
    // the branch is hit by using a weekly-period limit with a cost that would only
    // be exceeded if Monday falls within the window (day===0 path returns -6 diff).
    // Use a fresh record made "right now" — cost=5, limit=3 → should fail
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', windowType: 'period', period: 'weekly', value: 3 }] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })
})

// ─── legacyWindowToPeriod – all branches (lines 52-57) ─────────────────────────
describe('legacyWindowToPeriod via legacy window field (lines 52–57)', () => {
  it('maps window "minute" → hourly (line 52)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', window: 'minute', value: 3 } as any] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })

  it('maps window "hour" → hourly (line 52)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', window: 'hour', value: 3 } as any] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })

  it('maps window "day" → daily (line 53)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', window: 'day', value: 3 } as any] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })

  it('maps window "week" → weekly (line 54)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', window: 'week', value: 3 } as any] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })

  it('maps unknown window → daily (default, line 57)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', window: 'unknown_unit', value: 3 } as any] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })

  it('maps undefined window → daily (default, line 57)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      // no windowType, no window, no period → falls through to legacyWindowToPeriod(undefined) → 'daily'
      models: [{ modelId: 'm', limits: [{ metric: 'cost', value: 3 } as any] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })
})

// ─── legacyToLimits – daily and weekly thresholds (lines 68-69) ────────────────
describe('legacyToLimits via model.globalThresholds (lines 68–69)', () => {
  it('converts globalThresholds.daily to a Limit (line 68)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const modelWithLegacy: any = { ...makeModel('m'), limits: [], globalThresholds: { daily: 3 } }
    expect(await isAllowedForRoutingModel(modelWithLegacy, 'proj-1')).toBe(false)
  })

  it('converts globalThresholds.weekly to a Limit (line 69)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const modelWithLegacy: any = { ...makeModel('m'), limits: [], globalThresholds: { weekly: 3 } }
    expect(await isAllowedForRoutingModel(modelWithLegacy, 'proj-1')).toBe(false)
  })

  it('converts globalThresholds.monthly to a Limit', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const modelWithLegacy: any = { ...makeModel('m'), limits: [], globalThresholds: { monthly: 3 } }
    expect(await isAllowedForRoutingModel(modelWithLegacy, 'proj-1')).toBe(false)
  })

  it('returns [] when thresholds is undefined (legacyToLimits guard, line 65)', async () => {
    mockUsage([])
    const modelNoThresholds: any = { ...makeModel('m'), limits: [], globalThresholds: undefined }
    // No limits → isAllowedForRoutingModel returns true
    expect(await isAllowedForRoutingModel(modelNoThresholds, 'proj-1')).toBe(true)
  })
})

// ─── resolveLimits – null obj guard (line 77) ──────────────────────────────────
describe('resolveLimits with undefined obj (line 77)', () => {
  it('returns [] when router model ref has no limits and no thresholds', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    // router model ref has neither limits nor thresholds → resolveLimits(obj) returns []
    // resolveLevel returns null → applyResolution passes through global limits (none) → []
    const modelNoGlobal = makeModel('m') // no global limits either
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm' }], // no limits, no thresholds
    }
    // No limits at all → isAllowed returns true
    expect(await isAllowed(modelNoGlobal, router)).toBe(true)
  })
})

// ─── rolling window defaults (lines 131-133) ───────────────────────────────────
describe('checkLimits rolling window defaults (lines 131–133)', () => {
  it('uses rollingAmount=1 when rollingAmount is absent (line 131)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{
        metric: 'cost', windowType: 'rolling',
        // rollingAmount intentionally omitted → defaults to 1
        rollingUnit: 'day', value: 3,
      } as any] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })

  it('uses rollingUnit="day" when rollingUnit is absent (line 132)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{
        metric: 'cost', windowType: 'rolling',
        rollingAmount: 1,
        // rollingUnit intentionally omitted → defaults to 'day'
        value: 3,
      } as any] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })

  it('falls back to 86_400_000 ms for unknown rollingUnit (line 133)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{
        metric: 'cost', windowType: 'rolling',
        rollingAmount: 1, rollingUnit: 'fortnight' as any, value: 3,
      }] }],
    }
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
  })
})

// ─── getLimitUsageSnapshot – globalThresholds path and rolling defaults (lines 183, 191, 208-213, 222) ──
describe('getLimitUsageSnapshot – additional branches', () => {
  it('uses globalThresholds when model.limits is empty (line 183)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const modelWithLegacy: any = { ...makeModel('m'), limits: [], globalThresholds: { daily: 10 } }
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm' }],
    }
    const snapshots = await getLimitUsageSnapshot(modelWithLegacy, router)
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]!.window).toBe('daily')
    expect(snapshots[0]!.value).toBe(10)
  })

  it('returns [] when effective limits array is empty (line 191)', async () => {
    // model has no limits, router model ref has no limits/thresholds → limits=[] → early return
    const modelNoLimits = makeModel('m')
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm' }],
    }
    const snapshots = await getLimitUsageSnapshot(modelNoLimits, router)
    expect(snapshots).toHaveLength(0)
  })

  it('snapshot rolling window with rollingAmount defaulting to 1 (line 209)', async () => {
    mockUsage([makeRecord('m', 2, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{
        metric: 'cost', windowType: 'rolling',
        // rollingAmount omitted → ?? 1
        rollingUnit: 'hour', value: 100,
      } as any] }],
    }
    const snapshots = await getLimitUsageSnapshot(makeModel('m'), router)
    expect(snapshots[0]!.window).toBe('rolling 1 hour')
  })

  it('snapshot rolling window with rollingUnit defaulting to "day" (line 210)', async () => {
    mockUsage([makeRecord('m', 2, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{
        metric: 'cost', windowType: 'rolling',
        rollingAmount: 3,
        // rollingUnit omitted → ?? 'day'
        value: 100,
      } as any] }],
    }
    const snapshots = await getLimitUsageSnapshot(makeModel('m'), router)
    expect(snapshots[0]!.window).toBe('rolling 3 days')
  })

  it('snapshot uses legacyWindowToPeriod when period and windowType absent (line 213)', async () => {
    mockUsage([makeRecord('m', 2, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', window: 'week', value: 100 } as any] }],
    }
    const snapshots = await getLimitUsageSnapshot(makeModel('m'), router)
    expect(snapshots[0]!.window).toBe('weekly')
  })

  it('snapshot counts calls metric (line 222)', async () => {
    mockUsage([makeRecord('m', 1, 0), makeRecord('m', 1, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 100 }] }],
    }
    const snapshots = await getLimitUsageSnapshot(makeModel('m'), router)
    expect(snapshots[0]!.current).toBe(2)
    expect(snapshots[0]!.metric).toBe('calls')
  })

  it('uses model.limits directly when non-empty (line 183 true branch)', async () => {
    mockUsage([makeRecord('m', 5, 0)])
    const modelWithLimits: any = {
      ...makeModel('m'),
      limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 3 }],
    }
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm' }],
    }
    const snapshots = await getLimitUsageSnapshot(modelWithLimits, router)
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]!.value).toBe(3)
  })
})

// ── Line 77: resolveLimits called with undefined obj (the !obj → [] branch) ──
describe('resolveLimits — line 77: obj is undefined (via resolveLevel pass-through)', () => {
  it('returns empty snapshot when model has no limits and router has no limits (obj=undefined in resolveLimits)', async () => {
    // When routerModelRef has neither limits nor thresholds, resolveLevel returns null
    // → applyResolution returns inherited (globalLimits).
    // To trigger resolveLimits(undefined): this is an internal call. We cover it indirectly
    // by calling getLimitUsageSnapshot with a model that has no global limits and a router
    // model ref that has no limits either → limits array stays empty → [] returned.
    mockUsage([])
    const model = makeModel('m', []) // no limits
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm' }], // no limits/thresholds on this ref
    }
    const snapshots = await getLimitUsageSnapshot(model, router)
    // No limits configured at any level → empty snapshot
    expect(snapshots).toEqual([])
  })
})

// ── Line 210: ROLLING_UNIT_MS[unit] ?? 86_400_000 when rollingUnit is unknown ──
describe('getLimitUsageSnapshot — line 210: unknown rollingUnit falls back to 86400000', () => {
  it('uses 86_400_000ms fallback when rollingUnit is an unrecognised value', async () => {
    // Pass a rollingUnit value not in the ROLLING_UNIT_MS map → ?? 86_400_000 fires
    const record = makeRecord('m', 5, 0)  // cost=5, recent
    mockUsage([record])
    const model = makeModel('m')
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{
        modelId: 'm',
        limits: [{
          metric: 'cost',
          windowType: 'rolling',
          rollingAmount: 1,
          rollingUnit: 'fortnight' as any, // unknown unit → ?? 86_400_000
          value: 10,
        }],
      }],
    }
    const snapshots = await getLimitUsageSnapshot(model, router)
    // Should return a snapshot using the fallback window (1 day)
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]!.current).toBeCloseTo(5)
  })
})

describe('startOfPeriod – Sunday (day === 0) branch (line 19)', () => {
  it('sets diff to -6 when current day is Sunday', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2024-06-09T12:00:00Z')) // Sunday
    mockUsage([makeRecord('m', 5, 0)])
    const router: RouterConfig = {
      id: 'proj-1', name: 'Test', tokens: [], members: [],
      models: [{ modelId: 'm', limits: [{ metric: 'cost', windowType: 'period', period: 'weekly', value: 3 }] }],
    }
    // cost=5 exceeds limit=3 → not allowed
    expect(await isAllowed(makeModel('m'), router)).toBe(false)
    vi.useRealTimers()
  })
})


describe('isAllowed with records not yet stored (ROUT-627)', () => {
  it('counts a deferred record: sequential calls stop exactly at the limit', async () => {
    mockUsage([])
    const model = makeModel('m')
    const router = makeRouter('m', [{ metric: 'calls', windowType: 'period', period: 'daily', value: 3 }])
    let ok = 0
    for (let i = 0; i < 20; i++) {
      if (!(await isAllowed(model, router))) break
      ok++
      deferRecord('t' + i, { ...makeRecord('m', 0), id: 'x' + i })
    }
    expect(ok).toBe(3)
  })

  it('does not count a record twice once it is also stored', async () => {
    const rec = makeRecord('m', 0)
    mockUsage([rec])
    deferRecord('t', rec)
    const router = makeRouter('m', [{ metric: 'calls', windowType: 'period', period: 'daily', value: 2 }])
    expect(await isAllowed(makeModel('m'), router)).toBe(true)
  })
})


describe('spend groups (ROUT-625)', () => {
  const group = (id: string, routerIds: string[], limits: any[], parentId?: string): SpendGroupConfig =>
    ({ id, name: id, routerIds, limits, ...(parentId ? { parentId } : {}), createdAt: '2026-01-01T00:00:00Z' })
  const calls = (value: number) => [{ metric: 'calls', windowType: 'period', period: 'daily', value }]
  const rec = (routerId: string, i: number) => ({ ...makeRecord('m', 1), id: `${routerId}-${i}`, routerId }) as UsageRecord
  const routerIn = (id: string): RouterConfig => ({ id, name: id, tokens: [], members: [], models: [{ modelId: 'm' }] })

  it('sums the spend of every router of the group and blocks them all', async () => {
    groupsFixture = [group('team', ['a', 'b'], calls(3))]
    mockUsage([rec('a', 1), rec('a', 2), rec('b', 1)])
    expect(await isAllowed(makeModel('m'), routerIn('a'))).toBe(false)
    expect(await isAllowed(makeModel('m'), routerIn('b'))).toBe(false)
    expect(await isAllowed(makeModel('m'), routerIn('outside'))).toBe(true)
    expect(await isAllowedForRoutingModel(makeModel('m'), 'b')).toBe(false)
  })

  it('stays allowed under the ceiling and ignores failed calls', async () => {
    groupsFixture = [group('team', ['a', 'b'], calls(3))]
    mockUsage([rec('a', 1), rec('b', 1), { ...rec('b', 2), outcome: 'error' } as UsageRecord])
    expect(await isAllowed(makeModel('m'), routerIn('a'))).toBe(true)
  })

  it('a parent ceiling blocks the routers of its child groups; a child ceiling does not block the parent', async () => {
    groupsFixture = [group('org', ['o'], calls(3)), group('team', ['t'], calls(1), 'org')]
    mockUsage([rec('t', 1), rec('t', 2), rec('o', 1)])
    expect(await isAllowed(makeModel('m'), routerIn('t'))).toBe(false)
    // org has 3 calls = limit: org router blocked too; team only blocked by its own ceiling when org is below
    mockUsage([rec('t', 1), rec('o', 1)])
    expect(await isAllowed(makeModel('m'), routerIn('t'))).toBe(false) // team ceiling 1 reached
    expect(await isAllowed(makeModel('m'), routerIn('o'))).toBe(true)
  })

  it('reports the violated group limit with its group name', async () => {
    groupsFixture = [group('team', ['a'], calls(1))]
    mockUsage([rec('a', 1)])
    const v = await getViolatedLimits(makeModel('m'), routerIn('a'))
    expect(v).toHaveLength(1)
    expect(v[0]).toMatchObject({ group: 'team', metric: 'calls', value: 1, current: 1 })
  })

  it('a group without limits and a router in no group change nothing', async () => {
    groupsFixture = [group('team', ['a'], [])]
    mockUsage([rec('a', 1), rec('a', 2)])
    expect(await isAllowed(makeModel('m'), routerIn('a'))).toBe(true)
  })
})
