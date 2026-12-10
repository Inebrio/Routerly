import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { mockReadConfig, mockApplyUsage, mockApplyActivity, mockStrip } = vi.hoisted(() => ({
  mockReadConfig: vi.fn(),
  mockApplyUsage: vi.fn(),
  mockApplyActivity: vi.fn(),
  mockStrip: vi.fn(),
}))
vi.mock('../config/loader.js', () => ({ readConfig: mockReadConfig }))
vi.mock('../config/usageNdjson.js', () => ({ applyUsageRetention: mockApplyUsage, stripStoredTraceContent: mockStrip }))
vi.mock('./activity.js', () => ({ applyActivityRetention: mockApplyActivity }))

import { getSweepStatus, resetSweepStatusForTests, runRetentionSweep, sanitizeSweepError } from './sweep-status.js'

function fsError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  resetSweepStatusForTests()
  mockReadConfig.mockResolvedValue({ usageRetention: { maxAgeDays: 30 } })
  mockStrip.mockResolvedValue(0)
  mockApplyUsage.mockResolvedValue(0)
  mockApplyActivity.mockResolvedValue(0)
})
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('sweep status (ROUT-1243)', () => {
  it('is null before the first round', () => {
    expect(getSweepStatus()).toBeNull()
  })

  it('a clean round records the finish as the last success and what it removed', async () => {
    mockApplyUsage.mockResolvedValue(3)
    mockApplyActivity.mockResolvedValue(2)
    mockStrip.mockResolvedValue(5)
    await runRetentionSweep()
    const s = getSweepStatus()!
    expect(s.running).toBe(false)
    expect(s.lastSuccessAt).toBe(s.lastFinishedAt)
    expect(s.lastSuccessAt).not.toBeNull()
    expect(s.lastError).toBeNull()
    expect(s.removed).toEqual({ usage: 3, activity: 2, traceContent: 5 })
  })

  it('without usageRetention only the captured text is cleaned and the round still counts as a success', async () => {
    mockReadConfig.mockResolvedValue({})
    mockStrip.mockResolvedValue(7)
    await runRetentionSweep()
    expect(mockApplyUsage).not.toHaveBeenCalled()
    expect(mockApplyActivity).not.toHaveBeenCalled()
    const s = getSweepStatus()!
    expect(s.removed).toEqual({ usage: 0, activity: 0, traceContent: 7 })
    expect(s.lastSuccessAt).not.toBeNull()
    expect(s.lastError).toBeNull()
  })

  it('a failing file names itself without a path, keeps what the other file removed and leaves the last success alone', async () => {
    await runRetentionSweep()
    const firstSuccess = getSweepStatus()!.lastSuccessAt
    await new Promise((r) => setTimeout(r, 5))
    mockApplyUsage.mockResolvedValue(4)
    mockApplyActivity.mockRejectedValue(fsError('EACCES', "EACCES: permission denied, open '/data/routerly/activity.ndjson.tmp-1-2'"))
    await runRetentionSweep()
    const s = getSweepStatus()!
    expect(s.lastError!.message).toContain('activity.ndjson')
    expect(s.lastError!.message).toContain('EACCES')
    expect(s.lastError!.message).not.toContain('/data')
    expect(s.lastError!.message).not.toMatch(/\//)
    expect(s.lastError!.at).toBe(s.lastFinishedAt)
    expect(s.removed.usage).toBe(4)
    expect(s.removed.activity).toBe(0)
    expect(s.lastSuccessAt).toBe(firstSuccess)
  })

  it('a later clean round clears the error', async () => {
    mockApplyUsage.mockRejectedValueOnce(fsError('EACCES', 'EACCES: permission denied'))
    await runRetentionSweep()
    expect(getSweepStatus()!.lastError).not.toBeNull()
    await runRetentionSweep()
    const s = getSweepStatus()!
    expect(s.lastError).toBeNull()
    expect(s.lastSuccessAt).toBe(s.lastFinishedAt)
  })

  it('a failed text removal is an error of usage.ndjson and does not stop the retention of the files', async () => {
    mockStrip.mockRejectedValue(fsError('EIO', 'EIO: i/o error, write'))
    mockApplyUsage.mockResolvedValue(2)
    await runRetentionSweep()
    const s = getSweepStatus()!
    expect(s.lastError!.message).toContain('usage.ndjson')
    expect(s.lastError!.message).toContain('EIO')
    expect(s.removed.usage).toBe(2)
    expect(s.lastSuccessAt).toBeNull()
  })

  it('the same failure of one file (text removal and retention) is reported once', async () => {
    const e = fsError('EACCES', "EACCES: permission denied, mkdir '/data/usage.ndjson.lock'")
    mockStrip.mockRejectedValue(e)
    mockApplyUsage.mockRejectedValue(e)
    await runRetentionSweep()
    expect(getSweepStatus()!.lastError!.message).toBe("usage.ndjson: EACCES: permission denied, mkdir 'usage.ndjson.lock'")
  })

  it('reading the settings failing is an error of settings.json, without a path', async () => {
    mockReadConfig.mockRejectedValue(new Error("ENOENT: no such file or directory, open '/home/u/.routerly/config/settings.json'"))
    await runRetentionSweep()
    const s = getSweepStatus()!
    expect(s.lastError!.message).toContain('settings.json')
    expect(s.lastError!.message).not.toContain('/home')
    expect(s.removed).toEqual({ usage: 0, activity: 0, traceContent: 0 })
  })

  it('a round that starts while the previous one runs is skipped and the state is not touched', async () => {
    let release!: () => void
    mockReadConfig.mockImplementationOnce(() => new Promise((res) => { release = () => res({ usageRetention: { maxAgeDays: 1 } }) }))
    const first = runRetentionSweep()
    expect(getSweepStatus()!.running).toBe(true)
    const startedAt = getSweepStatus()!.lastStartedAt
    await runRetentionSweep()
    expect(mockReadConfig).toHaveBeenCalledTimes(1)
    expect(getSweepStatus()!.lastStartedAt).toBe(startedAt)
    release()
    await first
    expect(mockApplyUsage).toHaveBeenCalledTimes(1)
    expect(getSweepStatus()!.running).toBe(false)
  })

  it('keeps the previous result visible while the next round runs', async () => {
    mockApplyUsage.mockResolvedValue(9)
    await runRetentionSweep()
    let release!: () => void
    mockReadConfig.mockImplementationOnce(() => new Promise((res) => { release = () => res({}) }))
    const next = runRetentionSweep()
    const s = getSweepStatus()!
    expect(s.running).toBe(true)
    expect(s.removed.usage).toBe(9)
    expect(s.lastSuccessAt).not.toBeNull()
    release()
    await next
  })

  it('the first round shows running with no finish yet', async () => {
    let release!: () => void
    mockReadConfig.mockImplementationOnce(() => new Promise((res) => { release = () => res({}) }))
    const p = runRetentionSweep()
    const s = getSweepStatus()!
    expect(s).toMatchObject({ running: true, lastFinishedAt: null, lastSuccessAt: null, lastError: null })
    release()
    await p
  })
})

describe('sanitizeSweepError', () => {
  it('replaces an absolute path by the file name and keeps the code', () => {
    expect(sanitizeSweepError(fsError('EACCES', "EACCES: permission denied, open '/data/x/usage.ndjson.tmp-1-2'"), 'usage.ndjson'))
      .toBe("usage.ndjson: EACCES: permission denied, open 'usage.ndjson.tmp-1-2'")
  })
  it('handles a Windows path', () => {
    expect(sanitizeSweepError(new Error("EPERM: operation not permitted, rename 'C:\\data\\activity.ndjson.tmp-1-0' -> 'C:\\data\\activity.ndjson'"), 'activity.ndjson'))
      .toBe("activity.ndjson: EPERM: operation not permitted, rename 'activity.ndjson.tmp-1-0' -> 'activity.ndjson'")
  })
  it('leaves words with a slash alone and adds the code when the message lacks it', () => {
    expect(sanitizeSweepError(fsError('ENOSPC', 'no space left, retry and/or free disk'), 'usage.ndjson'))
      .toBe('usage.ndjson: ENOSPC: no space left, retry and/or free disk')
  })
  it('accepts a thrown value that is not an Error', () => {
    expect(sanitizeSweepError('boom at /a/b/c.txt', 'usage.ndjson')).toBe('usage.ndjson: boom at c.txt')
  })
})
