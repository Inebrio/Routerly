import { describe, it, expect, vi } from 'vitest'

// ROUT-1088 AC5: a 5h reading from the Anthropic headers (what the OAuth lane records) reaches
// quota-reserve through the real getConnectionQuotaWindows: no mock between the store and the policy.
vi.mock('../../config/loader.js', () => ({
  readConfig: async (k: string) => k === 'connections' ? [{ id: 'cq', provider: 'anthropic-oauth' }]
    : k === 'instances' ? [{ id: 'q', connectionId: 'cq' }]
    : k === 'routers' ? [{ id: 'r' }] : [],
}))
vi.mock('../../usage/usageStore.js', () => ({ readUsageRecords: async () => [] }))

import { quotaReservePolicy } from './quota-reserve.js'
import { recordQuotaFromHeaders, clearProviderQuota } from '../../budget/provider-quota.js'
import type { PolicyInput } from './types.js'

const model = (id: string, connectionId: string, price: [number, number]) =>
  ({ id, name: id, provider: 'anthropic-oauth', endpoint: 'x', connectionId, cost: { inputPerMillion: price[0], outputPerMillion: price[1] } }) as never
const run = () => quotaReservePolicy({
  request: {} as never, routerId: 'r', config: undefined,
  candidates: [{ model: model('q', 'cq', [0, 0]) }, { model: model('p', 'cp', [10, 30]) }],
} as PolicyInput)
const reading = (utilization: string) => new Headers({
  'anthropic-ratelimit-unified-5h-utilization': utilization,
  'anthropic-ratelimit-unified-5h-reset': String(Math.floor(Date.now() / 1000) + 3600),
})

describe('quota-reserve with a header reading (ROUT-1088 AC5)', () => {
  it('5h used above the reserve: the quota model is demoted, source header', async () => {
    clearProviderQuota()
    recordQuotaFromHeaders('cq', reading('0.9'), 'q')
    const r = await run()
    expect(r.demotes).toEqual(['q'])
    expect(r.routing[0]).toMatchObject({ model: 'q', demoted: true, quota_source: 'header', remainingPercent: 10 })
  })

  it('5h used below the reserve: nothing demoted', async () => {
    clearProviderQuota()
    recordQuotaFromHeaders('cq', reading('0.5'), 'q')
    expect((await run()).demotes).toBeUndefined()
  })
})
