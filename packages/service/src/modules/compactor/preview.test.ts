import { describe, it, expect } from 'vitest'
import type { CompactorConfig } from '@routerly/shared'
import { previewCompactorDecision as preview } from './preview.js'

const cfg = (over: Partial<CompactorConfig> = {}): CompactorConfig => ({
  mode: 'if-needed',
  policies: [{ id: 'clear-tool-results', enabled: true }],
  ...over,
})

describe('previewCompactorDecision', () => {
  it('has no window -> unchecked, fits', () => {
    expect(preview(cfg(), 5000, undefined, false)).toEqual({ decision: 'unchecked', fits: true, wouldCompact: false, estimatedTokens: 5000 })
  })

  it('fits and no trigger -> fits, with window and default target 80%', () => {
    expect(preview(cfg(), 1000, 10_000, false)).toEqual({
      decision: 'fits', fits: true, wouldCompact: false, estimatedTokens: 1000, window: 10_000, target: 8000,
    })
  })

  it('no compactor at all behaves as never', () => {
    expect(preview(undefined, 1000, 10_000, false).decision).toBe('fits')
    expect(preview(undefined, 20_000, 10_000, false).decision).toBe('would-skip')
  })

  it('over-threshold: compacts between target and window, not below target', () => {
    expect(preview(cfg({ mode: 'over-threshold' }), 9000, 10_000, false)).toMatchObject({ decision: 'would-compact', fits: true, wouldCompact: true })
    expect(preview(cfg({ mode: 'over-threshold' }), 7000, 10_000, false).decision).toBe('fits')
    expect(preview(cfg({ mode: 'over-threshold', targetPercent: 50 }), 7000, 10_000, false).decision).toBe('would-compact')
  })

  it('always compacts even a small request; if-needed does not', () => {
    expect(preview(cfg({ mode: 'always' }), 100, 10_000, false).decision).toBe('would-compact')
    expect(preview(cfg({ mode: 'if-needed' }), 100, 10_000, false).decision).toBe('fits')
  })

  it('over the window with compaction possible -> would-compact, fits false', () => {
    expect(preview(cfg(), 20_000, 10_000, false)).toMatchObject({ decision: 'would-compact', fits: false, wouldCompact: true })
  })

  it('a lossy-only policy list is not possible under the default classes', () => {
    const lossy = cfg({ policies: [{ id: 'truncate-oldest', enabled: true }] })
    expect(preview(lossy, 20_000, 10_000, false).decision).toBe('would-skip')
    expect(preview({ ...lossy, allowedClasses: ['lossless', 'recoverable', 'lossy'] }, 20_000, 10_000, false).decision).toBe('would-compact')
  })

  it('no enabled policy, or mode never -> not possible', () => {
    expect(preview(cfg({ policies: [{ id: 'condense', enabled: false }] }), 20_000, 10_000, false).decision).toBe('would-skip')
    expect(preview(cfg({ mode: 'never' }), 20_000, 10_000, false).decision).toBe('would-skip')
  })

  it('over the window, nothing to compact: would-skip, last candidate unchecked, check off disabled', () => {
    const never = cfg({ mode: 'never' })
    expect(preview(never, 20_000, 10_000, false).decision).toBe('would-skip')
    expect(preview(never, 20_000, 10_000, true)).toMatchObject({ decision: 'unchecked', fits: false, wouldCompact: false })
    expect(preview({ ...never, contextCheck: false }, 20_000, 10_000, false).decision).toBe('disabled')
  })
})
