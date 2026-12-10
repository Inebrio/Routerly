import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))

import { isAllowed, getViolatedLimits, getLimitUsageSnapshot, isAllowedForRoutingModel } from './budget.js'
import { spendLimitEntrySchema, spendLimitKey, spendLimitOrphan, validateSpendLimitScope } from './spend-limits.js'
import { readConfig } from '../config/loader.js'
import type { ModelConfig, RouterConfig, RouterToken, SpendGroupConfig, SpendLimitConfig, UsageRecord } from '@routerly/shared'

const calls = (value: number) => [{ metric: 'calls' as const, windowType: 'period' as const, period: 'daily' as const, value }]
const model = (id: string) => ({ id, name: `Model ${id}`, provider: 'openai', endpoint: 'x', cost: { inputPerMillion: 1, outputPerMillion: 3 } }) as ModelConfig
const routerIn = (id: string): RouterConfig => ({ id, name: id, tokens: [], members: [], models: [{ modelId: 'x' }, { modelId: 'y' }] })
const tokenOf = (userId?: string) => ({ id: 't', ...(userId ? { userId } : {}) }) as unknown as RouterToken
const A = tokenOf('ua')
const B = tokenOf('ub')
const anon = tokenOf()
const group = (id: string, routerIds: string[], limits: SpendGroupConfig['limits'] = [], parentId?: string): SpendGroupConfig =>
  ({ id, name: `Group ${id}`, routerIds, limits, createdAt: '', ...(parentId ? { parentId } : {}) })
const rule = (target: Partial<SpendLimitConfig>, value: number): SpendLimitConfig =>
  ({ id: JSON.stringify(target), limits: calls(value), createdAt: '', ...target })

let limits: SpendLimitConfig[]
let groups: SpendGroupConfig[]
let records: UsageRecord[]
let reads: string[]
const users = [{ id: 'ua', email: 'a@x.io' }, { id: 'ub', email: 'b@x.io' }]

let seq = 0
const used = (userId: string | undefined, modelId: string, routerId = 'r', extra: Partial<UsageRecord> = {}) =>
  records.push({
    id: `rec-${seq++}`, timestamp: new Date().toISOString(), routerId, modelId, inputTokens: 1, outputTokens: 1,
    cost: 1, outcome: 'success', ...(userId ? { userId } : {}), ...extra,
  } as UsageRecord)

beforeEach(() => {
  limits = []; groups = []; records = []; reads = []
  vi.mocked(readConfig).mockImplementation((async (key: string) => {
    reads.push(key)
    return key === 'spendLimits' ? limits : key === 'spendGroups' ? groups : key === 'users' ? users : records
  }) as never)
})

const allowed = (m: string, t: RouterToken, r = 'r') => isAllowed(model(m), routerIn(r), t)

describe('user limit (AC1)', () => {
  it('stops the user who has one even with group budget left; the others go up to the group cap', async () => {
    groups = [group('g', ['r'], calls(5))]
    limits = [rule({ userId: 'ua' }, 2)]
    used('ua', 'x'); used('ua', 'y')
    expect(await allowed('x', A)).toBe(false)
    expect(await allowed('x', B)).toBe(true)
    used('ub', 'x'); used('ub', 'x'); used('ub', 'x')
    expect(await allowed('x', B)).toBe(false) // group cap of 5 reached
  })

  it('leaves a user without a limit unbounded when the router is in no group', async () => {
    limits = [rule({ userId: 'ua' }, 1)]
    for (let i = 0; i < 20; i++) used('ub', 'x')
    expect(await allowed('x', B)).toBe(true)
  })

  it('counts the user on every router and reports level and email', async () => {
    limits = [rule({ userId: 'ua' }, 2)]
    used('ua', 'x', 'other'); used('ua', 'y', 'r'); used('ua', 'x', 'r', { outcome: 'error' })
    expect(await allowed('x', A)).toBe(false)
    expect(await getViolatedLimits(model('x'), routerIn('r'), A)).toStrictEqual([expect.objectContaining({
      level: 'user', user: 'a@x.io', metric: 'calls', window: 'daily', value: 2, current: 2, remaining: 0,
    })])
    expect(await isAllowedForRoutingModel(model('x'), 'r', A)).toBe(false)
    expect(await isAllowedForRoutingModel(model('x'), 'r', B)).toBe(true)
    expect(await isAllowedForRoutingModel(model('x'), 'r')).toBe(true)
  })
})

describe('user + model limit (AC2)', () => {
  it('takes only that model away from only that user', async () => {
    limits = [rule({ userId: 'ua', modelId: 'x' }, 1)]
    used('ua', 'x')
    expect(await allowed('x', A)).toBe(false)
    expect(await allowed('y', A)).toBe(true)
    expect(await allowed('x', B)).toBe(true)
    expect((await getViolatedLimits(model('x'), routerIn('r'), A))[0]).toMatchObject({ level: 'user', user: 'a@x.io', model: 'Model x' })
  })
})

describe('several levels (AC3)', () => {
  it('counts one call on every level and stops at the first exhausted one', async () => {
    groups = [group('g', ['r'], calls(10))]
    limits = [rule({ userId: 'ua' }, 3), rule({ userId: 'ua', modelId: 'x' }, 2), rule({ modelId: 'x', spendGroupId: 'g' }, 5)]
    used('ua', 'x')
    const usage = await getLimitUsageSnapshot(model('x'), routerIn('r'), A)
    expect(usage.map(s => [s.level, s.value, s.current])).toStrictEqual([['user', 3, 1], ['user', 2, 1], ['model', 5, 1]])
    expect(await allowed('x', A)).toBe(true)
    used('ua', 'x')
    expect(await allowed('x', A)).toBe(false) // user+model
    expect(await allowed('y', A)).toBe(true)
    used('ua', 'y')
    expect(await allowed('y', A)).toBe(false) // user
    expect((await getViolatedLimits(model('x'), routerIn('r'), A)).map(s => s.value)).toStrictEqual([3, 2])
  })
})

describe('group scoped limits (AC4 and group tree)', () => {
  it('an exhausted group cap stops every user of the group', async () => {
    groups = [group('g', ['r'], calls(1))]
    used('ua', 'x')
    expect(await allowed('x', A)).toBe(false)
    expect(await allowed('x', B)).toBe(false)
    expect(await allowed('x', anon)).toBe(false)
  })

  it('a group + model limit stops the model for everybody, token without a user included', async () => {
    groups = [group('g', ['r'])]
    limits = [rule({ modelId: 'x', spendGroupId: 'g' }, 1)]
    used('ua', 'x')
    for (const t of [A, B, anon]) expect(await allowed('x', t)).toBe(false)
    expect(await allowed('y', B)).toBe(true)
    expect((await getViolatedLimits(model('x'), routerIn('r'), anon))[0]).toMatchObject({ level: 'model', model: 'Model x', group: 'Group g' })
  })

  it('a limit on a parent group holds on child routers and sums the whole subtree', async () => {
    groups = [group('org', ['o']), group('team', ['r'], [], 'org')]
    limits = [rule({ userId: 'ua', spendGroupId: 'org' }, 2)]
    used('ua', 'x', 'o'); used('ua', 'x', 'r'); used('ua', 'x', 'elsewhere')
    expect(await allowed('x', A, 'r')).toBe(false)
    expect(await allowed('x', A, 'o')).toBe(false)
    expect(await allowed('x', A, 'elsewhere')).toBe(true) // router in no group
    expect((await getViolatedLimits(model('x'), routerIn('r'), A))[0]).toMatchObject({ level: 'user', group: 'Group org', current: 2 })
  })

  it('a limit on a child group does not count nor stop the parent routers', async () => {
    groups = [group('org', ['o']), group('team', ['r'], [], 'org')]
    limits = [rule({ userId: 'ua', modelId: 'x', spendGroupId: 'team' }, 2)]
    used('ua', 'x', 'o'); used('ua', 'x', 'r')
    expect(await allowed('x', A, 'r')).toBe(true)
    used('ua', 'x', 'r')
    expect(await allowed('x', A, 'r')).toBe(false)
    expect(await allowed('x', A, 'o')).toBe(true)
  })
})

describe('inert limits (AC6, AC7)', () => {
  it('has nothing to enforce and reads no usage when no limit exists', async () => {
    used('ua', 'x')
    expect(await getLimitUsageSnapshot(model('x'), routerIn('r'), A)).toStrictEqual([])
    expect(await allowed('x', A)).toBe(true)
    expect(reads).not.toContain('usage')
  })

  it('a token without a user is under no user limit; records without a user count for none', async () => {
    limits = [rule({ userId: 'ua' }, 1)]
    used('ua', 'x')
    expect(await allowed('x', anon)).toBe(true)
    records = []
    used(undefined, 'x')
    expect(await allowed('x', A)).toBe(true)
  })

  const known = { users, models: [{ id: 'x' }], groups: [group('g', ['r'])] }
  it.each([
    ['user', { userId: 'gone' }, tokenOf('gone')],
    ['model', { userId: 'ua', modelId: 'gone' }, A],
    ['group', { userId: 'ua', spendGroupId: 'gone' }, A],
  ] as const)('a limit naming a deleted %s blocks nothing and is flagged orphan', async (_kind, target, t) => {
    groups = known.groups
    limits = [rule(target, 1)]
    used(t.userId, 'x')
    expect(await allowed('x', t)).toBe(true)
    expect(await getLimitUsageSnapshot(model('x'), routerIn('r'), t)).toStrictEqual([])
    expect(spendLimitOrphan(limits[0]!, known)).toBe(true)
  })

  it('does not flag a limit whose targets all exist', () => {
    expect(spendLimitOrphan({ userId: 'ua', modelId: 'x', spendGroupId: 'g' }, known)).toBe(false)
  })
})

describe('shape of a limit', () => {
  it.each([
    [{ userId: 'u' }, true],
    [{ userId: 'u', modelId: 'm' }, true],
    [{ userId: 'u', spendGroupId: 'g' }, true],
    [{ userId: 'u', spendGroupId: 'g', modelId: 'm' }, true],
    [{ spendGroupId: 'g', modelId: 'm' }, true],
    [{ modelId: 'm' }, /on the model, with the "all routers" scope/],
    [{ spendGroupId: 'g' }, /on the spend group/],
    [{}, /userId/],
  ])('scope %j', (scope, expected) => {
    if (expected === true) expect(validateSpendLimitScope(scope)).toBeNull()
    else expect(validateSpendLimitScope(scope)).toMatch(expected as RegExp)
  })

  it('identifies a limit by the (user, model, group) triple', () => {
    expect(spendLimitKey({ userId: 'a', modelId: 'b' })).toBe(spendLimitKey({ modelId: 'b', userId: 'a' }))
    const triples = [{ userId: 'a' }, { modelId: 'a' }, { spendGroupId: 'a' }, { userId: 'a', modelId: 'b' }]
    expect(new Set(triples.map(spendLimitKey)).size).toBe(triples.length)
  })

  const entry = { metric: 'cost', windowType: 'period', period: 'monthly', value: 20 }
  it('accepts calendar and rolling windows', () => {
    expect(spendLimitEntrySchema.safeParse(entry).success).toBe(true)
    expect(spendLimitEntrySchema.safeParse({ metric: 'calls', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'day', value: 1 }).success).toBe(true)
  })

  it.each([
    [{ metric: 'provider_units' }, /metric must be one of/],
    [{ windowType: 'session', sessionHours: 5 }, /"period" or "rolling"/],
    [{ windowType: 'days', periodDays: 30, anchorDate: '2026-01-01' }, /"period" or "rolling"/],
    [{ providerWindow: 'unified-5h' }, /providerWindow/],
    [{ scope: 'global' }, /scope/],
    [{ windowType: 'rolling', rollingAmount: 0, rollingUnit: 'day' }, /positive integer/],
    [{ value: 0 }, /greater than 0/],
  ])('refuses %j', (patch, message) => {
    const result = spendLimitEntrySchema.safeParse({ ...entry, ...patch })
    expect(result.success).toBe(false)
    expect(result.error!.issues.map(i => i.message).join(' ')).toMatch(message)
  })
})
