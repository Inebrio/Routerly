import { describe, it, expect } from 'vitest'
import { narrowedRetentionFields } from './retention-narrowing.js'

type R = Parameters<typeof narrowedRetentionFields>[0]
const r = (usageRetention?: R['usageRetention'], traceContentRetentionHours?: number): R => ({
  ...(usageRetention ? { usageRetention } : {}),
  ...(traceContentRetentionHours !== undefined ? { traceContentRetentionHours } : {}),
})

describe('narrowedRetentionFields (ROUT-1243)', () => {
  const AGE = 'usageRetention.maxAgeDays'
  const SIZE = 'usageRetention.maxSizeMb'
  const TRACE = 'traceContentRetentionHours'

  it.each([
    ['no limit -> 30 days', r(), r({ maxAgeDays: 30 }), [AGE]],
    ['30 -> 10 days', r({ maxAgeDays: 30 }), r({ maxAgeDays: 10 }), [AGE]],
    ['30 -> 60 days', r({ maxAgeDays: 30 }), r({ maxAgeDays: 60 }), []],
    ['30 days -> limit removed', r({ maxAgeDays: 30 }), r(), []],
    ['30 days -> empty object', r({ maxAgeDays: 30 }), r({}), []],
    ['same value', r({ maxAgeDays: 30, maxSizeMb: 500 }), r({ maxAgeDays: 30, maxSizeMb: 500 }), []],
    ['size 500 -> 100', r({ maxSizeMb: 500 }), r({ maxSizeMb: 100 }), [SIZE]],
    ['size added where absent', r({ maxAgeDays: 30 }), r({ maxAgeDays: 30, maxSizeMb: 500 }), [SIZE]],
    ['size removed, age kept', r({ maxAgeDays: 30, maxSizeMb: 500 }), r({ maxAgeDays: 30 }), []],
    ['one axis narrower, the other wider', r({ maxAgeDays: 30, maxSizeMb: 100 }), r({ maxAgeDays: 10, maxSizeMb: 500 }), [AGE]],
    ['48 h -> absent (reads as 24)', r(undefined, 48), r(), [TRACE]],
    ['absent (24) -> 12', r(), r(undefined, 12), [TRACE]],
    ['absent (24) -> 48', r(), r(undefined, 48), []],
    ['absent (24) -> 24', r(), r(undefined, 24), []],
    ['0 -> 24', r(undefined, 0), r(undefined, 24), []],
    ['24 -> 0', r(undefined, 24), r(undefined, 0), [TRACE]],
    ['absent -> 0', r(), r(undefined, 0), [TRACE]],
    ['same hours', r(undefined, 48), r(undefined, 48), []],
    ['both narrower', r({ maxAgeDays: 30 }, 48), r({ maxAgeDays: 7 }, 12), [AGE, TRACE]],
  ] as [string, R, R, string[]][])('%s', (_name, before, after, expected) => {
    expect(narrowedRetentionFields(before, after)).toEqual(expected)
  })
})
