import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import bcrypt from 'bcrypt'
import lockfile from 'proper-lockfile'

vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))

import { initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'
import { apiRoutes } from './api.js'
import { CONFIG_PATHS } from '../../lib/paths.js'

// Real-filesystem proof (RLY-629): every write of settings.json reads, checks and writes under the file lock.
const headers = { authorization: 'Bearer jwt' }

let app: FastifyInstance
beforeEach(async () => {
  await initConfigDirs()
  await writeConfig('users', [{ id: 'u', email: 'u@x', passwordHash: 'x', roleId: 'r', routerIds: [] }] as never)
  await writeConfig('roles', [{ id: 'r', name: 'R', permissions: ['settings:read', 'settings:write', 'notification:write', 'audit:read'] }] as never)
  await writeConfig('audit', [] as never)
  await writeConfig('settings', { port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info', usageRetention: { maxAgeDays: 90 } } as never)
  vi.mocked(verifyToken).mockReturnValue({ sub: 'u' } as never)
  app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
})
afterEach(() => app.close())

const send = (method: 'PUT' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers, ...(payload ? { payload } : {}) })
const channel = (name: string) => send('POST', '/api/notifications/channels', { provider: 'webhook', name, url: 'https://example.com/hook', secret: 's3cret' })
const webhook = () => send('POST', '/api/integrations', { type: 'webhook', url: 'https://example.com/i', secret: 'shh' })
const settings = () => readConfig('settings')

describe('settings.json - concurrent saves', () => {
  it('keeps all of 8 channels created at once', async () => {
    const res = await Promise.all(Array.from({ length: 8 }, (_, i) => channel(`c${i}`)))
    expect(res.map((r) => r.statusCode)).toEqual(Array(8).fill(201))
    expect((await settings()).notifications?.channels).toHaveLength(8)
  })

  it('keeps a language, a channel and an integration saved together', async () => {
    const res = await Promise.all([send('PUT', '/api/settings', { defaultLanguage: 'it' }), channel('c'), webhook()])
    expect(res.map((r) => r.statusCode)).toEqual([200, 201, 201])
    const s = await settings()
    expect([s.defaultLanguage, s.notifications?.channels?.length, s.integrations?.length]).toEqual(['it', 1, 1])
  })

  it('accepts only one of two Prometheus integrations and keeps metricsEnabled in step', async () => {
    const res = await Promise.all([true, false].map((enabled) => send('POST', '/api/integrations', { type: 'prometheus', enabled })))
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 409])
    expect(res.find((r) => r.statusCode === 409)!.json().error).toBe('integration_exists')
    const s = await settings()
    expect(s.integrations).toHaveLength(1)
    expect(s.metricsEnabled).toBe((s.integrations![0] as { enabled?: boolean }).enabled)
  })

  it('keeps a PATCH of one integration and the DELETE of another', async () => {
    const a = (await webhook()).json().id as string
    const b = (await webhook()).json().id as string
    const res = await Promise.all([send('PATCH', `/api/integrations/${a}`, { url: 'https://example.com/new' }), send('DELETE', `/api/integrations/${b}`)])
    expect(res.map((r) => r.statusCode)).toEqual([200, 204])
    const list = (await settings()).integrations as unknown as { id: string; url: string; secret: string }[]
    expect(list.map((i) => [i.id, i.url, i.secret])).toEqual([[a, 'https://example.com/new', 'shh']])
  })

  it('writes nothing of an unconfirmed retention cut and keeps the save next to it', async () => {
    const res = await Promise.all([send('PUT', '/api/settings', { usageRetention: { maxAgeDays: 1 }, defaultLanguage: 'fr' }), channel('c')])
    expect(res.map((r) => r.statusCode)).toEqual([422, 201])
    expect(res[0]!.json().error).toBe('data_loss_unconfirmed')
    const s = await settings()
    expect([s.usageRetention?.maxAgeDays, s.defaultLanguage, s.notifications?.channels?.length]).toEqual([90, undefined, 1])
  })

  it('keeps stored secrets when the GET answer is sent back', async () => {
    await channel('c')
    await webhook()
    const got = (await send('PUT', '/api/settings', {})).json()
    expect((await send('PUT', '/api/settings', { notifications: got.notifications })).statusCode).toBe(200)
    const id = (await settings()).integrations![0]!.id
    expect((await send('PATCH', `/api/integrations/${id}`, { secret: '********' })).statusCode).toBe(200)
    const s = await settings()
    expect((s.notifications!.channels![0] as unknown as { secret: string }).secret).toBe('s3cret')
    expect((s.integrations![0] as unknown as { secret: string }).secret).toBe('shh')
  })

  it('an undo racing a save of the same field answers 409 or follows it, never erasing it', async () => {
    const changeId = (await send('PUT', '/api/settings', { defaultLanguage: 'it' })).json().changeId as string
    const [undo, save] = await Promise.all([send('POST', `/api/audit/${changeId}/revert`, {}), send('PUT', '/api/settings', { defaultLanguage: 'fr' })])
    expect(save.statusCode).toBe(200)
    expect([200, 409]).toContain(undo.statusCode)
    expect((await settings()).defaultLanguage).toBe('fr')
  })

  it('audits a CLI password login recovery at startup, without anybody reading the state', async () => {
    await writeConfig('settings', { ...(await settings()), localLoginRecoveredAt: '2026-12-26T10:00:00.000Z' })
    const restarted = Fastify({ logger: false })
    await restarted.register(apiRoutes)
    await restarted.ready()
    await vi.waitFor(async () => expect((await readConfig('audit')).map((e) => e.action)).toContain('auth:local_login_enabled'))
    expect((await settings()).localLoginRecoveredAt).toBeUndefined()
    await restarted.close()
  })

  it('starts while another process holds settings.json, and audits the recovery once it is free', async () => {
    await writeConfig('settings', { ...(await settings()), localLoginRecoveredAt: '2026-12-26T10:00:00.000Z' })
    const release = await lockfile.lock(CONFIG_PATHS.settings)
    // A startup that waited for the lock would exceed this and fail.
    const restarted = Fastify({ logger: false, pluginTimeout: 500 })
    try {
      await restarted.register(apiRoutes)
      await restarted.ready()
      expect((await settings()).localLoginRecoveredAt).toBeDefined()
    } finally {
      await release()
    }
    await vi.waitFor(async () => expect((await readConfig('audit')).map((e) => e.action)).toContain('auth:local_login_enabled'), { timeout: 5000 })
    await restarted.close()
  })

  it('audits a CLI password login recovery at the next password login', async () => {
    await writeConfig('users', [{ id: 'u', email: 'u@x', passwordHash: await bcrypt.hash('a-password', 4), roleId: 'r', routerIds: [] }] as never)
    await writeConfig('settings', { ...(await settings()), localLoginRecoveredAt: '2026-12-26T10:00:00.000Z' })
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'u@x', password: 'a-password' } })
    expect(res.statusCode).toBe(200)
    await vi.waitFor(async () => expect((await readConfig('audit')).map((e) => e.action)).toContain('auth:local_login_enabled'))
    expect((await settings()).localLoginRecoveredAt).toBeUndefined()
  })

  it('audits a CLI password login recovery once when its state is read twice at once', async () => {
    await writeConfig('settings', { ...(await settings()), localLoginRecoveredAt: '2026-12-26T10:00:00.000Z' })
    const read = () => app.inject({ method: 'GET', url: '/api/auth/local-login', headers })
    expect((await Promise.all([read(), read()])).map((r) => r.statusCode)).toEqual([200, 200])
    const recoveries = async () => (await readConfig('audit')).filter((e) => e.action === 'auth:local_login_enabled')
    await vi.waitFor(async () => expect(await recoveries()).toHaveLength(1))
    // logAudit is not awaited by the route: a second entry would be queued behind the first.
    await new Promise((r) => setTimeout(r, 200))
    expect(await recoveries()).toHaveLength(1)
    expect((await settings()).localLoginRecoveredAt).toBeUndefined()
  })

  it('refuses a user without the permission and leaves the file as it is', async () => {
    await writeConfig('roles', [{ id: 'r', name: 'R', permissions: ['settings:read'] }] as never)
    const before = JSON.stringify(await settings())
    const res = await Promise.all([send('PUT', '/api/settings', { defaultLanguage: 'it' }), channel('c'), webhook()])
    expect(res.map((r) => r.statusCode)).toEqual([403, 403, 403])
    expect(JSON.stringify(await settings())).toBe(before)
  })
})
