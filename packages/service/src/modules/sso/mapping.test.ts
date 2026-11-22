import { describe, it, expect } from 'vitest'
import { groupsOf, resolveAccess } from './mapping.js'

const cfg = {
  mappings: [
    { group: 'admins', roleId: 'admin', routerIds: [] },
    { group: 'ops-a', roleId: 'operator', routerIds: ['a'] },
    { group: 'ops-b', roleId: 'viewer', routerIds: ['b'] },
  ],
}
describe('resolveAccess', () => {
  it('first matching rule (in rule order) gives the role, routers are the union', () => {
    expect(resolveAccess(['ops-b', 'ops-a'], cfg)).toEqual({ roleId: 'operator', routerIds: ['a', 'b'] })
  })
  it('a rule with no router means every router', () => {
    expect(resolveAccess(['ops-a', 'admins'], cfg)).toEqual({ roleId: 'admin', routerIds: [] })
  })
  it('no match: refused, or default role', () => {
    expect(resolveAccess(['x'], cfg)).toBeNull()
    expect(resolveAccess([], { ...cfg, defaultRoleId: 'viewer' })).toEqual({ roleId: 'viewer', routerIds: [] })
  })
})
describe('groupsOf', () => {
  it('accepts array, string, nothing', () => {
    expect(groupsOf({ groups: ['a', 1, 'b'] })).toEqual(['a', 'b'])
    expect(groupsOf({ roles: 'a' }, 'roles')).toEqual(['a'])
    expect(groupsOf({})).toEqual([])
  })
})
