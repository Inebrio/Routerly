import { describe, it, expect } from 'vitest'
import { targetGone } from './revert.js'

describe('targetGone: the undo of a change whose object was removed (RLY-801)', () => {
  it.each([
    ['router', 404, 'Not found'],
    ['router', 404, 'router_not_found'],
    ['profile', 404, 'profile_not_found'],
  ])('is a conflict for %s answering %i %s', (kind, status, error) => {
    expect(targetGone(kind, status, error)).toBe(true)
  })

  it.each([
    ['router', 404, 'profile_not_found'],
    ['profile', 409, 'profile_not_found'],
    ['settings', 404, undefined],
  ])('is not a conflict for %s answering %i %s', (kind, status, error) => {
    expect(targetGone(kind, status, error)).toBe(false)
  })
})
