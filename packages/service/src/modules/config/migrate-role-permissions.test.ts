import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockRead, mockWrite, mockBackup } = vi.hoisted(() => ({ mockRead: vi.fn(), mockWrite: vi.fn(), mockBackup: vi.fn() }))
vi.mock('./loader.js', () => ({ readConfig: mockRead, writeConfig: mockWrite }))
vi.mock('./backup.js', () => ({ backupConfigFile: mockBackup }))

import { migrateRolePermissions } from './migrate-role-permissions.js'

const setup = (roles: unknown, settings: unknown) =>
  mockRead.mockImplementation(async (t: string) => (t === 'roles' ? roles : settings))

describe('migrateRolePermissions', () => {
  beforeEach(() => { mockRead.mockReset(); mockWrite.mockReset(); mockBackup.mockReset() })

  it('strips modules:manage from roles and channel targets, with backups', async () => {
    const settings = { notifications: { channels: [{ id: 'c', targets: { permissions: ['modules:manage', 'token:read'] } }] } }
    setup([{ id: 'r', name: 'R', permissions: ['modules:read', 'modules:manage'] }, { id: 'k', name: 'K', permissions: ['model:read'] }], settings)
    expect(await migrateRolePermissions()).toBe(2)
    expect(mockWrite).toHaveBeenCalledWith('roles', [
      { id: 'r', name: 'R', permissions: ['modules:read'] },
      { id: 'k', name: 'K', permissions: ['model:read'] },
    ])
    expect(settings.notifications.channels[0]!.targets.permissions).toEqual(['token:read'])
    expect(mockWrite).toHaveBeenCalledWith('settings', settings)
    expect(mockBackup).toHaveBeenCalledWith('roles', 'dead-permissions')
    expect(mockBackup).toHaveBeenCalledWith('settings', 'dead-permissions')
  })

  it('is a no-op when nothing is dead', async () => {
    setup([{ id: 'r', name: 'R', permissions: ['modules:read'] }], { notifications: { channels: [{ id: 'c' }] } })
    expect(await migrateRolePermissions()).toBe(0)
    expect(mockWrite).not.toHaveBeenCalled()
    expect(mockBackup).not.toHaveBeenCalled()
  })

  it('handles settings without notifications', async () => {
    setup([], {})
    expect(await migrateRolePermissions()).toBe(0)
  })
})
