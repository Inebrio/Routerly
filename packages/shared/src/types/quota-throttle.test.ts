import { describe, it, expect } from 'vitest'
import { QUOTA_THROTTLE_DEFAULTS, QUOTA_THROTTLE_RANGES, quotaThrottleConfigIssues } from './quota-throttle.js'
import { ROUTING_POLICY_TYPES } from './config.js'

const paths = (config: unknown) => quotaThrottleConfigIssues(config).map(i => `${i.path}:${i.code}`)

describe('quota-throttle config contract (ROUT-1373)', () => {
  it('is a routing policy type', () => {
    expect(ROUTING_POLICY_TYPES).toContain('quota-throttle')
  })

  it('accepts an absent, empty or complete config', () => {
    expect(paths(undefined)).toEqual([])
    expect(paths({})).toEqual([])
    expect(paths({ ...QUOTA_THROTTLE_DEFAULTS, kinds: [...QUOTA_THROTTLE_DEFAULTS.kinds] })).toEqual([])
    for (const [key, { min, max }] of Object.entries(QUOTA_THROTTLE_RANGES)) {
      // soft and hard are also bound to each other: checked below
      if (key === 'soft' || key === 'hard') continue
      expect(paths({ [key]: min })).toEqual([])
      expect(paths({ [key]: max })).toEqual([])
    }
  })

  it('refuses what is not an object, unknown keys and values out of range', () => {
    expect(paths([])).toEqual([':not_an_object'])
    expect(paths({ cap: 50 })).toEqual(['cap:unknown_key'])
    expect(paths({ dayCap: 101, nightCap: -1, holdUp: 7201, rmax: 1 })).toEqual(['dayCap:out_of_range', 'nightCap:out_of_range', 'rmax:out_of_range', 'holdUp:out_of_range'])
    expect(paths({ weeklyCap: '50', floorMargin: Number.NaN })).toEqual(['weeklyCap:not_a_number', 'floorMargin:not_a_number'])
    expect(paths({ nightStart: 22.5, nightEnd: 24 })).toEqual(['nightStart:not_an_integer', 'nightEnd:out_of_range'])
    expect(paths({ rateFloor: 'yes', rateControl: 1 })).toEqual(['rateControl:not_a_boolean', 'rateFloor:not_a_boolean'])
  })

  it('soft must stay below hard, also against the default of the one that is absent', () => {
    expect(paths({ soft: 0.9, hard: 0.9 })).toEqual(['soft:soft_not_below_hard'])
    expect(paths({ soft: 0.97 })).toEqual(['soft:soft_not_below_hard'])
    expect(paths({ hard: 0.5 })).toEqual(['hard:soft_not_below_hard'])
    expect(paths({ soft: 0.5, hard: 0.6 })).toEqual([])
  })

  it('checks the timezone and the window kinds', () => {
    expect(paths({ timezone: 'Europe/Rome' })).toEqual([])
    expect(paths({ timezone: 'Mars/Olympus' })).toEqual(['timezone:invalid_timezone'])
    expect(paths({ timezone: 3 })).toEqual(['timezone:invalid_timezone'])
    expect(paths({ kinds: [] })).toEqual(['kinds:empty_kinds'])
    expect(paths({ kinds: ['weekly', 'yearly', 'weekly'] })).toEqual(['kinds[1]:invalid_kind', 'kinds[2]:duplicate_kind'])
  })
})
