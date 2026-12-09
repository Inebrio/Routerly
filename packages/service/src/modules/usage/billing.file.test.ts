import { describe, it, expect, beforeAll } from 'vitest'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { ModelInstance, ProviderConnection, UsageRecord } from '@routerly/shared'
import { CONFIG_PATHS } from '../../lib/paths.js'
import { appendUsageRecords, initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { withBilling } from './billing.js'
import { figures } from './aggregate.js'
import { groupTimeline, timelineTotals } from './timeline.js'

/** Criterion 5 of ROUT-1337 on a real file (isolated ROUTERLY_HOME): reading never rewrites usage.ndjson. */
const sha = async () => createHash('sha256').update(await readFile(CONFIG_PATHS.usage)).digest('hex')

describe('withBilling on the real usage file (ROUT-1337)', () => {
  beforeAll(async () => {
    await initConfigDirs()
    await writeConfig('connections', [{ id: 'c1', label: 'Claude', providerId: 'anthropic-oauth', enabled: true }] as unknown as ProviderConnection[])
    await writeConfig('instances', [{ id: 'claude', connectionId: 'c1', upstreamModelId: 'x', contextWindow: 1 }] as unknown as ModelInstance[])
    const base = { routerId: 'r', inputTokens: 1, outputTokens: 1, latencyMs: 1, outcome: 'success', timestamp: '2026-03-01T10:00:00.000Z' }
    await appendUsageRecords([
      { ...base, id: 'old', modelId: 'claude', cost: 0, priceInput: 0, priceOutput: 0 },
      { ...base, id: 'paid', modelId: 'claude', billing: 'subscription', cost: 0.4, priceInput: 3, priceOutput: 15 },
    ] as UsageRecord[])
  })

  it('marks and unmarks on read, the file is byte for byte the same, the mirror unchanged', async () => {
    const before = await sha()
    const mirror = (await readConfig('usage')) as UsageRecord[]
    const mirrorBefore = JSON.stringify(mirror)
    const out = withBilling(mirror, { instances: await readConfig('instances'), connections: await readConfig('connections') })
    expect(out.find(r => r.id === 'old')!.billing).toBe('subscription')
    expect(out.find(r => r.id === 'paid')!.billing).toBeUndefined()
    expect(JSON.stringify(mirror)).toBe(mirrorBefore)
    expect(await sha()).toBe(before)
  })

  it('the aggregates of ROUT-1338 count the old record as a subscription call and leave the file as it is', async () => {
    const before = await sha()
    const marked = withBilling((await readConfig('usage')) as UsageRecord[], { instances: await readConfig('instances'), connections: await readConfig('connections') })
    expect(figures(marked)).toMatchObject({ calls: 2, subscriptionCalls: 1, subscriptionOnly: false, cost: 0.4, unpricedCalls: 0 })
    expect(timelineTotals(groupTimeline(marked, []))).toMatchObject({ subscriptionCalls: 1, subscriptionOnly: false })
    expect(await sha()).toBe(before)
  })
})
