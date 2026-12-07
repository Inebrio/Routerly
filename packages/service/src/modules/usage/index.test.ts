import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../core/index.js'
import { USAGE_TRACKER, CONFIG_STORE, PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'

const { mockReadConfig, mockApplyRetention, mockApplyActivityRetention, mockStrip } = vi.hoisted(() => ({
  mockStrip: vi.fn(async () => 0),
  mockReadConfig: vi.fn(),
  mockApplyRetention: vi.fn(),
  mockApplyActivityRetention: vi.fn(),
}))
vi.mock('../config/loader.js', () => ({
  readConfig: mockReadConfig,
  writeConfig: vi.fn(),
  appendUsageRecord: vi.fn(),
}))
vi.mock('../config/usageNdjson.js', () => ({
  applyUsageRetention: mockApplyRetention,
  stripStoredTraceContent: mockStrip,
}))

vi.mock('./activity.js', () => ({ applyActivityRetention: mockApplyActivityRetention }))

import { trackUsage } from './tracker.js'
import { usageModule } from './index.js'
import { getSweepStatus, resetSweepStatusForTests } from './sweep-status.js'

function harness() {
  const container = new ServiceContainer()
  const events = new EventBus()
  container.register(PROXY_PIPELINE, new ProcessorRegistry<ProxyContext>())
  container.register(CONFIG_STORE, { readConfig: mockReadConfig, writeConfig: vi.fn(), appendUsageRecord: vi.fn() })
  return { container, events }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetSweepStatusForTests()
  mockReadConfig.mockResolvedValue({})
})

describe('usage module', () => {
  it('registers USAGE_TRACKER with the real trackUsage', async () => {
    const { container, events } = harness()
    await usageModule.register({ container, events })
    expect(container.resolve(USAGE_TRACKER).trackUsage).toBe(trackUsage)
  })

  it('contributes usage.finalize to the finalize phase', async () => {
    const { container, events } = harness()
    await usageModule.register({ container, events })
    const pipeline = container.resolve(PROXY_PIPELINE)
    expect(pipeline.orderedFor('finalize').map((p) => p.id)).toEqual(['usage.finalize'])
  })

  it('sweep strips captured text older than the configured hours (default 24h) (ROUT-439)', async () => {
    vi.useFakeTimers()
    try {
      mockReadConfig.mockResolvedValue({ traceContentRetentionHours: 2 })
      await usageModule.start!({} as never)
      const select = (mockStrip.mock.calls[0] as unknown as [(r: { timestamp: string }) => boolean])[0]
      const ago = (h: number) => ({ timestamp: new Date(Date.now() - h * 3_600_000).toISOString() })
      expect(select(ago(3))).toBe(true)
      expect(select(ago(1))).toBe(false)
      // A round does not start while the previous one runs (ROUT-1243): wait for it to end.
      await vi.waitFor(() => expect(getSweepStatus()!.running).toBe(false))
      mockStrip.mockClear()
      mockReadConfig.mockResolvedValue({})
      await usageModule.start!({} as never)
      const dflt = (mockStrip.mock.calls[0] as unknown as [(r: { timestamp: string }) => boolean])[0]
      expect(dflt(ago(23))).toBe(false)
      expect(dflt(ago(25))).toBe(true)
      await usageModule.stop!()
    } finally {
      vi.useRealTimers()
    }
  })

  // RTR-06: retention sweep lifecycle — mirrors observability/index.test.ts's
  // "runs the metric push for as long as the module does" pattern.
  describe('retention sweep lifecycle', () => {
    it('start() runs one immediate sweep using the configured policy, then schedules the interval', async () => {
      vi.useFakeTimers()
      mockReadConfig.mockResolvedValue({ usageRetention: { maxAgeDays: 30 } })
      try {
        await usageModule.start!({} as never)
        await vi.waitFor(() => expect(mockApplyRetention).toHaveBeenCalledTimes(1))
        expect(mockApplyRetention).toHaveBeenCalledWith({ maxAgeDays: 30 })

        await vi.advanceTimersByTimeAsync(60_000)
        expect(mockApplyRetention).toHaveBeenCalledTimes(2)
      } finally {
        await usageModule.stop!()
        vi.useRealTimers()
      }
    })

    it('stop() clears the interval — no further sweeps run', async () => {
      vi.useFakeTimers()
      mockReadConfig.mockResolvedValue({ usageRetention: { maxAgeDays: 30 } })
      try {
        await usageModule.start!({} as never)
        await vi.waitFor(() => expect(mockApplyRetention).toHaveBeenCalledTimes(1))

        await usageModule.stop!()
        await vi.advanceTimersByTimeAsync(180_000)
        expect(mockApplyRetention).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('also sweeps the activity log with the same policy, even when the usage sweep fails (ROUT-563 AC9)', async () => {
      const policy = { maxAgeDays: 30 }
      mockReadConfig.mockResolvedValue({ usageRetention: policy })
      mockApplyRetention.mockRejectedValueOnce(new Error('usage sweep failed'))
      try {
        await usageModule.start!({} as never)
        await vi.waitFor(() => expect(mockApplyActivityRetention).toHaveBeenCalledWith(policy))
      } finally {
        await usageModule.stop!()
      }
    })

    it('logs a failing sweep instead of swallowing it, and start() does not wait for the sweep (ROUT-1005)', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      mockReadConfig.mockResolvedValue({ usageRetention: { maxAgeDays: 30 } })
      mockApplyRetention.mockRejectedValueOnce(new Error('usage boom'))
      mockApplyActivityRetention.mockRejectedValueOnce(new Error('activity boom'))
      let release!: () => void
      mockApplyRetention.mockReturnValueOnce(new Promise<number>((r) => { release = () => r(0) }))
      try {
        await usageModule.start!({} as never) // resolves while the sweep is still pending
        release()
        await vi.waitFor(() => expect(err).toHaveBeenCalled())
      } finally {
        err.mockRestore()
        await usageModule.stop!()
      }
    })

    it('does not call applyUsageRetention when no retention policy is configured', async () => {
      mockReadConfig.mockResolvedValue({})
      try {
        await usageModule.start!({} as never)
        await new Promise((r) => setTimeout(r, 10))
        expect(mockApplyRetention).not.toHaveBeenCalled()
      } finally {
        await usageModule.stop!()
      }
    })

    it('a sweep failure is swallowed — does not throw out of start()', async () => {
      mockReadConfig.mockRejectedValue(new Error('config read failed'))
      try {
        await expect(usageModule.start!({} as never)).resolves.toBeUndefined()
      } finally {
        await usageModule.stop!()
      }
    })
  })
})
