import { describe, it, expect, vi } from 'vitest'
import type { UsageRecord } from '@routerly/shared'

const fixture = [
  { routerId: 'p1', modelId: 'm1', outcome: 'success', timestamp: '2026-07-26T00:00:00.000Z' },
  { routerId: 'p1', modelId: 'm2', outcome: 'blocked', timestamp: '2026-07-26T01:00:00.000Z' },
] as unknown as UsageRecord[]

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(async () => fixture), appendUsageRecords: vi.fn(async () => {}) }))

describe('readUsageRecords', () => {
  it('returns exactly the records readConfig("usage") returns', async () => {
    const { readUsageRecords } = await import('./usageStore.js')
    const { readConfig } = await import('../config/loader.js')
    const direct = (await readConfig('usage')) as UsageRecord[]
    const viaHelper = await readUsageRecords()
    expect(viaHelper).toEqual(direct)
  })

  it('a policy still scores identically through the helper', async () => {
    const { readUsageRecords } = await import('./usageStore.js')
    const records = await readUsageRecords()
    const successForP1 = records.filter((r) => r.routerId === 'p1' && r.outcome === 'success')
    expect(successForP1).toHaveLength(1)
  })
})

describe('readUsageRecords with records not yet written', () => {
  it('keeps them oldest first while an earlier one is still being written (ROUT-1069)', async () => {
    const { readUsageRecords } = await import('./usageStore.js')
    const { appendUsageRecords } = await import('../config/loader.js')
    const { deferRecord, flushTrace, resetPendingUsage } = await import('./pending.js')
    const held = (id: string, second: number) =>
      ({ id, routerId: 'p2', timestamp: `2026-07-26T02:00:0${second}.000Z` }) as unknown as UsageRecord
    let written!: () => void
    vi.mocked(appendUsageRecords).mockReturnValueOnce(new Promise<void>((r) => (written = r)))
    deferRecord('older', held('r1', 1))
    const writing = flushTrace('older')
    deferRecord('newer', held('r2', 2))
    try {
      const own = (await readUsageRecords()).filter((r) => r.routerId === 'p2')
      expect(own.map((r) => r.id)).toEqual(['r1', 'r2'])
    } finally {
      written()
      await writing
      resetPendingUsage()
    }
  })
})
