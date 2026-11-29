import { describe, it, expect, vi, beforeEach } from 'vitest'

const store: Record<string, any> = {}
vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(async (k: string) => structuredClone(store[k] ?? (k === 'settings' ? {} : []))),
  updateConfig: vi.fn(async (k: string, fn: (c: any) => any) => { const next = await fn(structuredClone(store[k] ?? (k === 'settings' ? {} : []))); store[k] = next; return next }),
}))
const backup = vi.fn(async () => 'bak')
vi.mock('../config/backup.js', () => ({ backupConfigFile: (...a: unknown[]) => backup(...(a as [])) }))
vi.mock('../../lib/crypto-cred.js', () => ({ encryptCredential: (v: string) => `enc:${v}`, decryptCredential: (v: string) => { if (!v.startsWith('enc:')) throw new Error('not encrypted'); return v.slice(4) } }))
import { migrateSso } from './migrate.js'

const legacy = { enabled: true, issuer: 'https://kc.corp.test/realms/a/', clientId: 'rtr', clientSecret: 'plain', groupsClaim: 'roles', mappings: [{ group: 'g', roleId: 'viewer', routerIds: ['r1'] }], defaultRoleId: 'viewer', sessionMaxHours: 6 }
const oidcUser = { id: 'u1', email: 'a@b.test', passwordHash: '', roleId: 'viewer', routerIds: ['r1'], source: 'oidc', externalId: 'sub-1', ssoLoginAt: '2026-11-24T10:00:00Z', refreshTokenHash: 'h', suspendedAt: '2026-11-20T00:00:00Z' }

beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k]
  backup.mockClear()
  store['settings'] = { publicUrl: 'http://x', sso: structuredClone(legacy) }
  store['users'] = [{ id: 'l', email: 'l@b.test', passwordHash: 'h', roleId: 'admin', routerIds: [] }, structuredClone(oidcUser)]
})

describe('migrateSso', () => {
  it('moves settings.sso to the system "oidc" (secret encrypted, enabled and session kept) and the accounts to it', async () => {
    expect(await migrateSso()).toEqual({ provider: true, users: 1, settings: true })
    expect(store['ssoProviders']).toEqual([{ id: 'oidc', label: 'kc.corp.test', type: 'oidc', enabled: true, params: { issuer: 'https://kc.corp.test/realms/a' }, clientId: 'rtr', clientSecret: 'enc:plain', mappings: legacy.mappings, defaultRoleId: 'viewer', groupsClaim: 'roles', sessionMaxHours: 6 }])
    expect(store['users'][1]).toMatchObject({ source: 'sso', ssoProviderId: 'oidc', externalId: 'sub-1', ssoLoginAt: oidcUser.ssoLoginAt, suspendedAt: oidcUser.suspendedAt, refreshTokenHash: 'h', roleId: 'viewer', routerIds: ['r1'] })
    expect(store['users'][0].source).toBeUndefined()
    expect(store['settings']).toEqual({ publicUrl: 'http://x' })
    expect(backup).toHaveBeenCalledWith('settings', 'sso-providers')
    expect(backup).toHaveBeenCalledWith('users', 'sso-providers')
  })
  it('a second run writes and backs up nothing', async () => {
    await migrateSso(); backup.mockClear()
    const before = JSON.stringify(store)
    expect(await migrateSso()).toEqual({ provider: false, users: 0, settings: false })
    expect(JSON.stringify(store)).toBe(before)
    expect(backup).not.toHaveBeenCalled()
  })
  it('a crash after step 1 (system written, settings.sso and accounts untouched) completes on the next run', async () => {
    await migrateSso()
    store['settings'].sso = structuredClone(legacy)
    store['users'][1] = structuredClone(oidcUser)
    expect(await migrateSso()).toEqual({ provider: false, users: 1, settings: true })
    expect(store['ssoProviders']).toHaveLength(1)
    expect(store['settings'].sso).toBeUndefined()
  })
  it('a crash after step 2 (accounts moved, settings.sso still there) completes too', async () => {
    await migrateSso()
    store['settings'].sso = structuredClone(legacy)
    expect(await migrateSso()).toEqual({ provider: false, users: 0, settings: true })
  })
  it('an already encrypted secret is copied as it is; no secret stays no secret', async () => {
    store['settings'].sso.clientSecret = 'enc:already'
    await migrateSso()
    expect(store['ssoProviders'][0].clientSecret).toBe('enc:already')
    store['ssoProviders'] = []; store['settings'].sso = { ...legacy }; delete store['settings'].sso.clientSecret
    await migrateSso()
    expect(store['ssoProviders'][0].clientSecret).toBeUndefined()
  })
  it('nothing to migrate: nothing written', async () => {
    store['settings'] = {}; store['users'] = [store['users'][0]]
    expect(await migrateSso()).toEqual({ provider: false, users: 0, settings: false })
    expect(backup).not.toHaveBeenCalled()
  })
})
