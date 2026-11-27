import { describe, it, expect, afterEach } from 'vitest'
import { startOfPeriod } from './budget.js'

// Calendar windows are UTC arithmetic: the same start on every host, whatever its time zone.
// Node re-reads process.env.TZ at runtime, so each zone is set for its own case.
const originalTz = process.env.TZ
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ
  else process.env.TZ = originalTz
})

const inZone = (tz: string) => { process.env.TZ = tz }

describe('startOfPeriod is UTC (ROUT-853)', () => {
  // 2026-11-27 05:00Z: Los Angeles is still 26 Nov (PST, -8), Auckland is already 27 Nov (+13).
  const now = new Date('2026-11-27T05:00:00.000Z')

  it.each(['UTC', 'America/Los_Angeles', 'Pacific/Auckland', 'Europe/Rome'])('daily starts at 00:00 UTC in %s', tz => {
    inZone(tz)
    expect(startOfPeriod('daily', now).toISOString()).toBe('2026-11-27T00:00:00.000Z')
  })

  it.each(['UTC', 'America/Los_Angeles', 'Pacific/Auckland'])('weekly starts on the Monday 00:00 UTC in %s', tz => {
    inZone(tz)
    // Friday 27 Nov 2026 → Monday 23 Nov 2026
    expect(startOfPeriod('weekly', now).toISOString()).toBe('2026-11-23T00:00:00.000Z')
  })

  it('weekly: a Sunday rolls back to the previous Monday (UTC)', () => {
    inZone('Europe/Rome')
    // Sunday 29 Nov 2026 23:30Z is already Monday 30 Nov in Rome; the UTC week is still the one begun Monday 23 Nov
    expect(startOfPeriod('weekly', new Date('2026-11-29T23:30:00.000Z')).toISOString()).toBe('2026-11-23T00:00:00.000Z')
  })

  it.each(['UTC', 'America/Los_Angeles', 'Pacific/Auckland'])('monthly and yearly start at 00:00 UTC of the 1st in %s', tz => {
    inZone(tz)
    expect(startOfPeriod('monthly', now).toISOString()).toBe('2026-11-01T00:00:00.000Z')
    expect(startOfPeriod('yearly', now).toISOString()).toBe('2026-01-01T00:00:00.000Z')
  })

  it('hourly starts at the top of the UTC hour', () => {
    inZone('Asia/Kolkata') // +05:30: a local hour boundary is not a UTC one
    expect(startOfPeriod('hourly', new Date('2026-11-27T05:42:10.000Z')).toISOString()).toBe('2026-11-27T05:00:00.000Z')
  })

  it('daily window does not move across the DST change (Europe/Rome, 29 Mar 2026)', () => {
    inZone('Europe/Rome')
    // The local day is 23 h long here; the UTC day is 24 h and starts at 00:00Z.
    expect(startOfPeriod('daily', new Date('2026-03-29T12:00:00.000Z')).toISOString()).toBe('2026-03-29T00:00:00.000Z')
  })
})
