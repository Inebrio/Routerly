import { describe, it, expect, vi, afterEach } from 'vitest'
import type { UsageRecord } from '@routerly/shared'

// Real tracker, pending buffer, trace store, budget and usage read; only the file
// and the notification sink are stubbed. Reproduces the ROUT-683 AC6 return: the
// call that exhausts a quota must raise the alert while its trace is still open.
const stored: UsageRecord[] = []
vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(async (name: string) => (name === 'usage' ? stored : [])),
  appendUsageRecord: vi.fn(async (r: UsageRecord) => { stored.push(r) }),
  appendUsageRecords: vi.fn(async (rs: UsageRecord[]) => { stored.push(...rs) }),
}))
vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }))

import { checkModelQuotaAlerts, resetQuotaAlertState } from './execute.js'
import { trackUsage } from '../usage/tracker.js'
import { flushTrace, resetPendingUsage } from '../usage/pending.js'
import { openTrace, closeTrace, resetTraceStore } from '../trace/store.js'
import { emitEvent } from '../notifications/emitter.js'

const withQuota = (value: number) => ({
  id: 'anthropic/claude-haiku-4-5', name: 'haiku', provider: 'anthropic', endpoint: 'https://api.anthropic.com',
  cost: { inputPerMillion: 1, outputPerMillion: 5 },
  limits: [{ metric: 'calls', windowType: 'session', sessionHours: 5, value, scope: 'global' }],
}) as never
const model = withQuota(2)

const events = () => vi.mocked(emitEvent).mock.calls.map(c => c[0])

async function call(traceId: string, m = model): Promise<void> {
  openTrace(traceId)
  await trackUsage({ token: undefined, routerId: 'r1', model: m, inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success', traceId })
  // Same order as llmChat/llmStream: the alert runs before the trace closes.
  await checkModelQuotaAlerts(m)
  closeTrace(traceId)
  await flushTrace(traceId)
}

afterEach(() => {
  stored.length = 0
  resetPendingUsage()
  resetTraceStore()
  resetQuotaAlertState()
  vi.mocked(emitEvent).mockClear()
  vi.useRealTimers()
})

describe('model quota alerts with an open trace (ROUT-683)', () => {
  it('the call reaching 80% warns at once, not one call later', async () => {
    const m = withQuota(5)
    for (const t of ['t1', 't2', 't3']) await call(t, m)
    expect(events()).toEqual([])
    await call('t4', m)
    expect(events()).toEqual(['budget.quota_threshold_reached'])
    await call('t5', m)
    expect(events()).toEqual(['budget.quota_threshold_reached', 'budget.quota_exhausted'])
  })

  it('the call exhausting the quota alerts at once', async () => {
    await call('t1')
    expect(events()).toEqual([])
    await call('t2')
    // 2/2: past the threshold and exhausted on the same call, the exhausted alert wins.
    expect(events()).toEqual(['budget.quota_exhausted'])
    expect(stored).toHaveLength(2)
  })

  it('reset is announced by the first call after the session ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-13T10:00:00Z'))
    await call('t1')
    await call('t2')
    vi.setSystemTime(new Date('2026-11-13T15:01:00Z'))
    await call('t3')
    expect(events()).toEqual(['budget.quota_exhausted', 'budget.quota_reset'])
  })

  it('counts a held record once, before and after the flush', async () => {
    const { readUsageRecords } = await import('../usage/usageStore.js')
    openTrace('t1')
    await trackUsage({ token: undefined, routerId: 'r1', model, inputTokens: 1, outputTokens: 1, latencyMs: 1, outcome: 'success', traceId: 't1' })
    expect(await readUsageRecords()).toHaveLength(1)
    expect(await readUsageRecords({ sinceMs: Date.now() - 60_000 })).toHaveLength(1)
    closeTrace('t1')
    await flushTrace('t1')
    expect(await readUsageRecords()).toHaveLength(1)
  })
})

describe('read concurrent with the trace flush (ROUT-683)', () => {
  it('counts the record while its write is still running', async () => {
    const { readUsageRecords } = await import('../usage/usageStore.js')
    const { appendUsageRecords } = await import('../config/loader.js')
    let release!: () => void
    vi.mocked(appendUsageRecords).mockImplementationOnce(async (rs: UsageRecord[]) => {
      await new Promise<void>(r => { release = r })
      stored.push(...rs)
    })
    openTrace('tc')
    await trackUsage({ token: undefined, routerId: 'r1', model, inputTokens: 1, outputTokens: 1, latencyMs: 10, outcome: 'success', traceId: 'tc' })
    closeTrace('tc')
    const flushing = flushTrace('tc')
    expect(await readUsageRecords()).toHaveLength(1)
    release()
    await flushing
    expect(await readUsageRecords()).toHaveLength(1)
  })
})
