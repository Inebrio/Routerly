import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import bcrypt from 'bcrypt'
import { createHash, createHmac } from 'node:crypto'

vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))

import { initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { createSessionToken, loadSecret } from '../auth/jwt.js'
import { ALL_PERMISSIONS } from '../auth/roles.js'
import { logAudit } from '../audit/logger.js'
import { apiRoutes } from './api.js'

// Real-filesystem proof (ROUT-607): user and role writes are read, checked and written under the file lock, so none is lost.
const PASSWORD = 'password-1234'
let passwordHash = ''
let app: FastifyInstance

const account = (id: string, roleId: string, extra: object = {}) =>
  ({ id, email: `${id}@x.test`, passwordHash, roleId, routerIds: [], ...extra })

beforeAll(async () => {
  await initConfigDirs()
  await loadSecret()
  passwordHash = await bcrypt.hash(PASSWORD, 4)
})
beforeEach(async () => {
  await writeConfig('settings', { port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info' } as never)
  // `boss` covers every permission without being an admin, so deleting admins never deletes the caller.
  await writeConfig('roles', [
    { id: 'boss', name: 'Boss', permissions: ALL_PERMISSIONS },
    { id: 'manager', name: 'Manager', permissions: ['user:read', 'user:write'] },
  ] as never)
  await writeConfig('users', [account('boss', 'boss'), account('a1', 'admin'), account('a2', 'admin'), account('mgr', 'manager'), account('view', 'viewer')] as never)
  vi.mocked(logAudit).mockClear()
  app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
})
afterEach(() => app.close())

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
const call = (as: string | null, method: Method, url: string, payload?: object) =>
  app.inject({ method, url, ...(as ? { headers: { authorization: `Bearer ${createSessionToken(as, 'x')}` } } : {}), ...(payload ? { payload } : {}) })
const codes = (rs: { statusCode: number }[]) => rs.map((r) => r.statusCode).sort()
const users = () => readConfig('users')
const userById = async (id: string) => (await users()).find((u) => u.id === id)!

/** RFC 6238 code for the current step, as an authenticator app computes it. */
function totp(secret: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const bits = [...secret].map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const mac = createHmac('sha1', key).update(counter).digest()
  const offset = mac[mac.length - 1]! & 0x0f
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

describe('user writes - concurrent requests', () => {
  it('16 concurrent creates with different emails are all saved', async () => {
    const emails = Array.from({ length: 16 }, (_, i) => `n${i}@x.test`)
    const rs = await Promise.all(emails.map((email) => call('boss', 'POST', '/api/users', { email, password: PASSWORD })))
    expect(rs.map((r) => r.statusCode)).toEqual(Array(16).fill(201))
    const listed = (await call('boss', 'GET', '/api/users')).json().map((u: { email: string }) => u.email)
    expect(listed).toEqual(expect.arrayContaining(emails))
  })

  it('8 concurrent creates with one email save one user', async () => {
    const rs = await Promise.all(Array.from({ length: 8 }, () => call('boss', 'POST', '/api/users', { email: 'same@x.test', password: PASSWORD })))
    expect(codes(rs)).toEqual([201, ...Array(7).fill(409)])
    expect((await users()).filter((u) => u.email === 'same@x.test')).toHaveLength(1)
  })

  it('two concurrent deletes of the two admins leave one', async () => {
    const rs = await Promise.all(['a1', 'a2'].map((id) => call('boss', 'DELETE', `/api/users/${id}`)))
    expect(codes(rs)).toEqual([204, 409])
    expect((await users()).filter((u) => u.roleId === 'admin')).toHaveLength(1)
  })

  it('two concurrent demotions of the two admins leave one', async () => {
    const rs = await Promise.all(['a1', 'a2'].map((id) => call('boss', 'PUT', `/api/users/${id}`, { roleId: 'viewer' })))
    expect(codes(rs)).toEqual([200, 409])
    expect((await users()).filter((u) => u.roleId === 'admin')).toHaveLength(1)
  })

  it('two concurrent email changes to one address save one', async () => {
    const rs = await Promise.all(['a1', 'view'].map((id) => call('boss', 'PUT', `/api/users/${id}`, { email: 'taken@x.test' })))
    expect(codes(rs)).toEqual([200, 409])
    expect((await users()).filter((u) => u.email === 'taken@x.test')).toHaveLength(1)
  })

  it('two concurrent first-admin setups on a new home create one admin', async () => {
    await writeConfig('users', [] as never)
    const rs = await Promise.all(['one', 'two'].map((n) => call(null, 'POST', '/api/setup/first-admin', { email: `${n}@x.test`, password: PASSWORD })))
    expect(codes(rs)).toEqual([201, 403])
    expect(await users()).toHaveLength(1)
  })

  it('a login concurrent with a language change keeps the session and the language', async () => {
    const [login, ...saves] = await Promise.all([
      call(null, 'POST', '/api/auth/login', { email: 'view@x.test', password: PASSWORD }),
      ...Array.from({ length: 4 }, () => call('view', 'PATCH', '/api/me/language', { language: 'it' })),
    ])
    expect(codes([login!, ...saves])).toEqual(Array(5).fill(200))
    const refreshed = await call(null, 'POST', '/api/auth/refresh', { refreshToken: login!.json().refreshToken })
    expect(refreshed.statusCode).toBe(200)
    expect((await userById('view')).language).toBe('it')
  })

  it('the legacy hash upgrade of a login does not undo a concurrent save', async () => {
    await writeConfig('users', [account('boss', 'boss'), account('old', 'viewer', { passwordHash: createHash('sha256').update(PASSWORD).digest('hex') })] as never)
    const [login, save] = await Promise.all([
      call(null, 'POST', '/api/auth/login', { email: 'old@x.test', password: PASSWORD }),
      call('boss', 'PUT', '/api/users/old', { newPassword: 'another-password' }),
    ])
    expect(save!.statusCode).toBe(200)
    expect([200, 401]).toContain(login!.statusCode)
    expect(await bcrypt.compare('another-password', (await userById('old')).passwordHash)).toBe(true)
  })

  it('two concurrent password changes from the same current password: one is refused as a wrong password', async () => {
    const rs = await Promise.all(['first-password', 'second-password'].map((newPassword) => call('view', 'PUT', '/api/me', { currentPassword: PASSWORD, newPassword })))
    expect(codes(rs)).toEqual([200, 401])
    expect(rs.find((r) => r.statusCode === 401)!.json()).toEqual({ error: 'current_password_invalid', message: 'Current password is incorrect', params: {} })
  })

  it('2FA setup, confirm, backup codes and disable keep the changes made at the same time', async () => {
    const [setup, lang] = await Promise.all([
      call('view', 'POST', '/api/auth/2fa/setup'),
      call('view', 'PATCH', '/api/me/language', { language: 'it' }),
    ])
    expect(codes([setup!, lang!])).toEqual([200, 200])
    const secret = setup!.json().secret as string
    expect(await userById('view')).toMatchObject({ totpSecret: secret, language: 'it', totpEnabled: false })

    const [confirm, mail] = await Promise.all([
      call('view', 'POST', '/api/auth/2fa/confirm', { token: totp(secret) }),
      call('boss', 'PUT', '/api/users/view', { email: 'moved@x.test' }),
    ])
    expect(codes([confirm!, mail!])).toEqual([200, 200])
    expect(await userById('view')).toMatchObject({ totpEnabled: true, email: 'moved@x.test' })

    const [fresh, lang2] = await Promise.all([
      call('view', 'POST', '/api/auth/2fa/backup-codes', { token: totp(secret) }),
      call('view', 'PATCH', '/api/me/language', { language: 'de' }),
    ])
    expect(codes([fresh!, lang2!])).toEqual([200, 200])
    expect(await userById('view')).toMatchObject({ language: 'de' })

    // Disable with a TOTP code: a backup code would be voided if the new set is saved first.
    const [disable, codesAfter] = await Promise.all([
      call('view', 'POST', '/api/auth/2fa/disable', { token: totp(secret) }),
      call('view', 'POST', '/api/auth/2fa/backup-codes', { token: totp(secret) }),
    ])
    expect(disable!.statusCode).toBe(200)
    expect([200, 400]).toContain(codesAfter!.statusCode)
    const after = await userById('view')
    expect(after.totpSecret).toBeUndefined()
    expect(after.backupCodes).toBeUndefined()
  })

  it('a 2FA reset keeps a concurrent create', async () => {
    await writeConfig('users', [account('boss', 'boss'), account('view', 'viewer', { totpSecret: 'S', totpEnabled: true, backupCodes: [] })] as never)
    const rs = await Promise.all([
      call('boss', 'POST', '/api/users/view/2fa/reset'),
      call('boss', 'POST', '/api/users', { email: 'new@x.test', password: PASSWORD }),
    ])
    expect(codes(rs)).toEqual([200, 201])
    expect((await userById('view')).totpSecret).toBeUndefined()
    expect(await users()).toHaveLength(3)
  })

  it('without user:write every user route still answers 403 and writes nothing', async () => {
    const before = await users()
    const rs = await Promise.all([
      call('view', 'POST', '/api/users', { email: 'no@x.test', password: PASSWORD }),
      call('view', 'PUT', '/api/users/a1', { email: 'no@x.test' }),
      call('view', 'DELETE', '/api/users/a1'),
      call('view', 'POST', '/api/users/a1/2fa/reset'),
      call('view', 'POST', '/api/roles', { id: 'no', name: 'No', permissions: [] }),
    ])
    expect(codes(rs)).toEqual(Array(5).fill(403))
    expect(await users()).toEqual(before)
  })

  it('a caller who does not cover the target gets 403 once, audited once, and writes nothing', async () => {
    const before = await users()
    const routes: [Method, string, object?][] = [
      ['PUT', '/api/users/a1', { email: 'no@x.test' }],
      ['PUT', '/api/users/view', { roleId: 'admin' }],
      ['DELETE', '/api/users/a1'],
      ['POST', '/api/users/a1/2fa/reset'],
    ]
    for (const [method, url, payload] of routes) {
      vi.mocked(logAudit).mockClear()
      const r = await call('mgr', method, url, payload)
      expect(r.statusCode, `${method} ${url}`).toBe(403)
      expect(vi.mocked(logAudit).mock.calls.map(([e]) => e.action)).toEqual(['privilege-escalation'])
    }
    expect(await users()).toEqual(before)
  })
})

describe('role writes - concurrent requests', () => {
  const create = (id: string) => call('boss', 'POST', '/api/roles', { id, name: id, permissions: [] })
  const roleIds = async () => (await readConfig('roles')).map((r) => r.id)

  it('8 concurrent creates are all listed', async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `r${i}`)
    const rs = await Promise.all(ids.map(create))
    expect(rs.map((r) => r.statusCode)).toEqual(Array(8).fill(201))
    const listed = (await call('boss', 'GET', '/api/roles')).json().map((r: { id: string }) => r.id)
    expect(listed).toEqual(expect.arrayContaining(ids))
  })

  it('concurrent creates of one id save one role', async () => {
    const rs = await Promise.all([create('dup'), create('dup'), create('dup')])
    expect(codes(rs)).toEqual([201, 409, 409])
    expect((await roleIds()).filter((id) => id === 'dup')).toHaveLength(1)
  })

  it('an update and a delete concurrent with a create keep each other', async () => {
    await create('gone')
    const rs = await Promise.all([
      call('boss', 'PUT', '/api/roles/manager', { name: 'Renamed' }),
      call('boss', 'DELETE', '/api/roles/gone'),
      create('added'),
    ])
    expect(codes(rs)).toEqual([200, 201, 204])
    expect((await roleIds()).sort()).toEqual(['added', 'boss', 'manager'])
    expect((await readConfig('roles')).find((r) => r.id === 'manager')!.name).toBe('Renamed')
  })

  it('an assigned role is not deleted', async () => {
    const r = await call('boss', 'DELETE', '/api/roles/manager')
    expect(r.statusCode).toBe(409)
    expect(await roleIds()).toContain('manager')
  })
})

describe('two-factor setup', () => {
  it('answers 409 and writes nothing when two-factor is already on', async () => {
    await writeConfig('users', [account('boss', 'boss'), account('view', 'viewer', { totpSecret: 'S', totpEnabled: true, backupCodes: ['h'] })] as never)
    const before = await users()
    const r = await call('view', 'POST', '/api/auth/2fa/setup')
    expect(r.statusCode).toBe(409)
    expect(r.json()).toEqual({ error: 'two_factor_already_enabled', message: '2FA is already enabled. Disable it before setting it up again.', params: {} })
    expect(await users()).toEqual(before)
  })

  it('starts again over an unconfirmed setup, also when two-factor is required', async () => {
    await writeConfig('settings', { port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info', requireMfa: true } as never)
    await writeConfig('users', [account('boss', 'boss'), account('view', 'viewer', { totpSecret: 'OLD', totpEnabled: false })] as never)
    const setup = await call('view', 'POST', '/api/auth/2fa/setup')
    expect(setup.statusCode).toBe(200)
    const secret = setup.json().secret as string
    expect(secret).not.toBe('OLD')
    const confirm = await call('view', 'POST', '/api/auth/2fa/confirm', { token: totp(secret) })
    expect(confirm.statusCode).toBe(200)
    expect(await userById('view')).toMatchObject({ totpSecret: secret, totpEnabled: true })
  })

  it('starts a new setup after disable', async () => {
    const setup = await call('view', 'POST', '/api/auth/2fa/setup')
    const secret = setup.json().secret as string
    expect((await call('view', 'POST', '/api/auth/2fa/confirm', { token: totp(secret) })).statusCode).toBe(200)
    expect((await call('view', 'POST', '/api/auth/2fa/disable', { token: totp(secret) })).statusCode).toBe(200)
    expect((await call('view', 'POST', '/api/auth/2fa/setup')).statusCode).toBe(200)
  })
})
