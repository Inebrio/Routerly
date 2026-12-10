import { describe, it, expect, afterEach, vi } from 'vitest'
import type { Limit, ModelConfig, RouterConfig } from '@routerly/shared'

let connections: unknown[] = []
let instances: unknown[] = []
vi.mock('../config/loader.js', () => ({
  readConfig: async (k: string) => (k === 'connections' ? connections : k === 'instances' ? instances : []),
}))
vi.mock('../usage/usageStore.js', () => ({ readUsageRecords: async () => [] }))

const { snapshotLimits, isAllowed, getConnectionQuotaWindows } = await import('./budget.js')
const { spendLimitEntrySchema } = await import('./spend-limits.js')
const { recordProviderQuota, clearProviderQuota } = await import('./provider-quota.js')
const { limitSchema, validateLimits, mcpCallsLimits } = await import('./limit-schema.js')
const { budgetStatusTool } = await import('../mcp/tools/read.js')

const base: Limit = { metric: 'calls', windowType: 'period', period: 'weekly', value: 100, providerWindow: 'unified-7d' }
const capped: Limit = { ...base, providerMaxPercent: 90 }

const header = (utilization: number) => recordProviderQuota('c1', {
  'anthropic-ratelimit-unified-7d-utilization': String(utilization),
  'anthropic-ratelimit-unified-7d-reset': String(Math.floor(Date.now() / 1000) + 3600),
})
const declared = (used: number) => ({ declared: [{ window: 'unified-7d', unit: 'percent' as const, used, declaredAt: new Date().toISOString() }] })
const snap = (lim: Limit, quota?: ReturnType<typeof declared>) =>
  snapshotLimits([lim], [], new Date(), { connectionId: 'c1', ...(quota ? { quota } : {}) })[0]!
const model = (lim: Limit) => ({ id: 'm1', connectionId: 'c1', limits: [lim] }) as unknown as ModelConfig
const router = { id: 'r1', models: [{ modelId: 'm1' }] } as unknown as RouterConfig

afterEach(() => { clearProviderQuota(); connections = []; instances = [] })

describe('providerMaxPercent (ROUT-1378)', () => {
  it.each([[0.89, 1, true], [0.9, 0, false], [0.91, -1, false]])('header reading %s: remaining %s, model usable %s', async (util, remaining, usable) => {
    header(util)
    expect(snap(capped)).toMatchObject({ value: 90, current: util * 100, remaining, quotaSource: 'header' })
    expect(await isAllowed(model(capped), router)).toBe(usable)
    // without the ceiling the same reading leaves the model usable
    expect(await isAllowed(model(base), router)).toBe(true)
  })

  it('applies to a declared reading', async () => {
    connections = [{ id: 'c1', quota: declared(91) }]
    expect(snap(capped, declared(91))).toMatchObject({ value: 90, current: 91, remaining: -1, quotaSource: 'declared' })
    expect(await isAllowed(model(capped), router)).toBe(false)
  })

  it('leaves the connection windows the quota policies read untouched', async () => {
    connections = [{ id: 'c1' }]
    instances = [{ id: 'm1', connectionId: 'c1', limits: [capped] }]
    header(0.91)
    expect(await getConnectionQuotaWindows('c1')).toMatchObject([{ window: 'unified-7d', limit: 100, used: 91, remaining: 9 }])
  })

  it.each([['spend', spendLimitEntrySchema], ['MCP', mcpCallsLimits.element]])('a %s limit refuses the field', (_name, schema) => {
    const r = schema.safeParse(capped)
    expect(r.error?.issues.map(i => i.path.join('.'))).toContain('providerMaxPercent')
  })

  it('MCP get_budget_status reports the effective ceiling', async () => {
    connections = [{ id: 'c1', providerId: 'anthropic', enabled: true }]
    instances = [{ id: 'm1', connectionId: 'c1', upstreamModelId: 'm', contextWindow: 1, limits: [capped] }]
    header(0.91)
    const res = await budgetStatusTool.handler({}, { routers: [router] } as never, {} as never)
    expect(JSON.parse((res.content[0] as { text: string }).text)[0].limits[0]).toMatchObject({ value: 90, current: 91, remaining: -1 })
  })

  it('applies to Routerly own measurement', () => {
    const now = new Date()
    const records = Array.from({ length: 9 }, (_, i) => ({ id: String(i), timestamp: now.toISOString(), routerId: 'r1', modelId: 'm1', outcome: 'success', inputTokens: 0, outputTokens: 0, cost: 0, latencyMs: 1 }))
    const s = snapshotLimits([{ ...capped, value: 10 }], records as never, now)[0]!
    expect(s).toMatchObject({ value: 9, current: 9, remaining: 0, quotaSource: 'measured' })
  })

  it('without the field the snapshot is unchanged', () => {
    header(0.91)
    expect(snap(base)).toMatchObject({ value: 100, current: 91, remaining: 9 })
    expect(snap({ ...base, providerMaxPercent: 100 })).toEqual(snap(base))
  })

  it('ceiling is a share of value, exact at the boundary despite floating point', () => {
    header(0.29)
    expect(snap({ ...base, providerMaxPercent: 29 })).toMatchObject({ value: 29, current: 29, remaining: 0 })
    expect(snap({ ...base, value: 200, providerMaxPercent: 90 })).toMatchObject({ value: 180, current: 58, remaining: 122 })
    expect(snap({ ...base, providerMaxPercent: 87.5 })).toMatchObject({ value: 87.5, remaining: 58.5 })
  })

  it('accepts the field with a provider window', () => {
    expect(limitSchema.parse(capped).providerMaxPercent).toBe(90)
    expect(validateLimits([{ ...base, providerMaxPercent: 1 }])).toBeNull()
    expect(validateLimits([{ ...base, providerMaxPercent: 100 }])).toBeNull()
  })

  it.each([
    [{ providerMaxPercent: 0 }],
    [{ providerMaxPercent: 101 }],
    [{ providerMaxPercent: '90' }],
    [{ providerMaxPercent: 90, providerWindow: undefined }],
    [{ providerMaxPercent: 90, providerWindow: 'balance', metric: 'cost' }],
  ])('rejects %j naming the field', patch => {
    expect(validateLimits([{ ...base, ...patch }])).toMatch(/^limits\[0\]\[providerMaxPercent\]/)
  })
})
