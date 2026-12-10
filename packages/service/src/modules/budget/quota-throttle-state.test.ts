import { describe, it, expect, beforeEach } from 'vitest'
import { allThrottle, clearThrottle, forgetThrottle, getThrottle, putThrottle } from './quota-throttle-state.js'

const DAY = 86_400_000
const state = (seenAt: number) => ({ grant: 0.5, changedAt: seenAt, resetsAt: seenAt + DAY, seenAt })

beforeEach(clearThrottle)

describe('quota-throttle state (ROUT-1373)', () => {
  it('keeps one entry per connection and key, and forgets a connection', () => {
    putThrottle('c1', 'w', state(1000))
    putThrottle('c2', 'w', state(1000))
    expect(getThrottle('c1', 'w')).toEqual(state(1000))
    forgetThrottle('c1')
    expect(getThrottle('c1', 'w')).toBeUndefined()
    expect([...allThrottle().keys()]).toEqual(['c2'])
  })

  it('drops the entries nobody used for two days', () => {
    putThrottle('c1', 'old', state(0))
    putThrottle('c1', 'recent', state(DAY))
    putThrottle('c1', 'new', state(2 * DAY + 1))
    expect([...allThrottle().get('c1')!.keys()]).toEqual(['recent', 'new'])
  })
})
