import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Limit, ModelInstance, ProviderConnection, UsageRecord } from '@routerly/shared'

vi.mock('../catalog/fetcher.js', () => ({ catalogFetcher: { peek: vi.fn() } }))

import { catalogFetcher } from '../catalog/fetcher.js'
import { snapshotLimits } from '../budget/budget.js'
import { resolveQuotaPrice } from '../routing/quota-price.js'
import { withBilling } from './billing.js'

/** ROUT-1338, criterion 5: marking calls as subscription calls changes what the reads say, never a limit or a price order. */
const connections = [
  { id: 'c-cp', providerId: 'github-copilot', label: 'cp', credentials: {}, enabled: true },
  { id: 'c-oauth', providerId: 'anthropic-oauth', label: 'oauth', credentials: {}, enabled: true },
] as unknown as ProviderConnection[]
const instances = [{ id: 'copilot', connectionId: 'c-cp' }, { id: 'claude-sub', connectionId: 'c-oauth' }, { id: 'claude-paid', connectionId: 'c-oauth' }] as ModelInstance[]
const now = new Date('2026-12-09T12:00:00.000Z')
const rec = (over: Partial<UsageRecord>): UsageRecord => ({
  id: 'r', timestamp: '2026-12-09T10:00:00.000Z', routerId: 'p', modelId: 'copilot', inputTokens: 10, outputTokens: 5, latencyMs: 1, outcome: 'success', callType: 'completion', ...over,
}) as UsageRecord
const records = [
  rec({ id: '1', modelId: 'copilot', modelResolved: true }),
  rec({ id: '2', modelId: 'claude-sub', cost: 0, priceInput: 0, priceOutput: 0 }),
  rec({ id: '3', modelId: 'claude-paid', cost: 0.7, priceInput: 3, priceOutput: 15, billing: 'subscription' }),
  rec({ id: '4', modelId: 'copilot', modelResolved: true, outcome: 'error' }),
]

describe('subscription billing leaves limits and price order alone (ROUT-1338)', () => {
  beforeEach(() => vi.mocked(catalogFetcher.peek).mockReset().mockReturnValue(null))

  it('a cost limit and a calls limit read the same records the same way, marked or not', () => {
    const marked = withBilling(records, { instances, connections })
    // The reads do see the difference: the call of the priced model loses `billing`, the other two gain it.
    expect(marked.map(r => r.billing)).toEqual(['subscription', 'subscription', undefined, 'subscription'])
    const limits: Limit[] = [
      { metric: 'cost', windowType: 'period', period: 'daily', value: 1 },
      { metric: 'calls', windowType: 'period', period: 'daily', value: 10 },
    ] as Limit[]
    const raw = snapshotLimits(limits, records, now)
    expect(snapshotLimits(limits, marked, now)).toEqual(raw)
    // The 0.7 of the priced call is the whole cost: the subscription calls add nothing and the limit still allows.
    expect(raw[0]).toMatchObject({ metric: 'cost', current: 0.7 })
    expect(raw.every(s => s.remaining > 0)).toBe(true)
  })

  it('the quota price a cheapest policy ranks by does not read usage: a subscription model keeps its price or unknown price', () => {
    const copilot = { id: 'copilot', cost: { inputPerMillion: 0, outputPerMillion: 0 } }
    expect(resolveQuotaPrice(copilot, connections[0])).toEqual({ reason: 'subscription', priceUnknown: true })
    const configured = { ...connections[1]!, quotaCost: { inputPerMillion: 2, outputPerMillion: 6 } } as ProviderConnection
    expect(resolveQuotaPrice({ id: 'claude-sub', cost: { inputPerMillion: 0, outputPerMillion: 0 } }, configured))
      .toEqual({ reason: 'subscription', pricePerMillion: 4, costFrom: 'quotaCost' })
  })
})
