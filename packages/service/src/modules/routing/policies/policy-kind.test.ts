import { describe, it, expect } from 'vitest'
import { ROUTING_POLICY_TYPES } from '@routerly/shared'
import { POLICY_KIND, REMOTE_POLICY_TYPES } from './types.js'

describe('policy kind (ROUT-1214)', () => {
  it('classifies every routing policy type as local or remote', () => {
    expect(Object.keys(POLICY_KIND).sort()).toEqual([...ROUTING_POLICY_TYPES].sort())
  })

  it('the remote ones are exactly the policies that ask a model or an embedding', () => {
    expect([...REMOTE_POLICY_TYPES].sort()).toEqual(['decision', 'llm', 'semantic-intent'])
    expect(ROUTING_POLICY_TYPES.filter(t => POLICY_KIND[t] === 'local')).toHaveLength(ROUTING_POLICY_TYPES.length - 3)
  })
})
