import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))

import { initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'
import { apiRoutes } from '../api/api.js'
import { appendToInbox } from './emitter.js'

// Real-filesystem proof (RLY-632): the inbox routes and the appends change notifications.json under one file lock.
let app: FastifyInstance
beforeEach(async () => {
  await initConfigDirs()
  await writeConfig('users', [
    { id: 'a', email: 'a@x', passwordHash: 'x', roleId: 'r', routerIds: [] },
    { id: 'b', email: 'b@x', passwordHash: 'x', roleId: 'r', routerIds: [] },
  ] as never)
  await writeConfig('roles', [{ id: 'r', name: 'R', permissions: [] }] as never)
  await writeConfig('audit', [] as never)
  await writeConfig('notifications', [item('old-1'), item('old-2')] as never)
  vi.mocked(verifyToken).mockImplementation((token: string) => ({ sub: token }) as never)
  app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
})
afterEach(() => app.close())

const item = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, event: 'provider.degraded', severity: 'warning' as const, timestamp: new Date().toISOString(), details: {}, readBy: [] as string[], ...over })
const send = (user: string, op: 'read' | 'unread' | 'delete', payload: object) =>
  app.inject({ method: 'POST', url: `/api/notifications/inbox/${op}`, headers: { authorization: `Bearer ${user}` }, payload })
const inbox = () => readConfig('notifications')

describe('notifications.json - concurrent writes', () => {
  it('keeps the 20 notifications that arrive while everything is marked as read', async () => {
    const appends = Array.from({ length: 20 }, (_, i) => appendToInbox(item(`new-${i}`)))
    const [res] = await Promise.all([send('a', 'read', { all: true }), ...appends])
    expect(res.statusCode).toBe(200)
    const list = await inbox()
    expect(list).toHaveLength(22)
    for (const id of ['old-1', 'old-2']) expect(list.find((n) => n.id === id)!.readBy).toEqual(['a'])
    expect(res.json().updated).toBe(list.filter((n) => n.readBy.includes('a')).length)
  })

  it('keeps the read mark of one user and the dismissal of another', async () => {
    const res = await Promise.all([send('a', 'read', { all: true }), send('b', 'delete', { ids: ['old-1'] })])
    expect(res.map((r) => r.json())).toEqual([{ updated: 2 }, { deleted: 1 }])
    const first = (await inbox()).find((n) => n.id === 'old-1')!
    expect([first.readBy, first.deletedBy]).toEqual([['a'], ['b']])
  })

  it('keeps an unread and a read of two users saved together', async () => {
    await send('a', 'read', { all: true })
    await Promise.all([send('a', 'unread', { ids: ['old-1'] }), send('b', 'read', { ids: ['old-1'] })])
    expect((await inbox()).find((n) => n.id === 'old-1')!.readBy).toEqual(['b'])
  })

  it('folds two events of one incident raised together into one item', async () => {
    await Promise.all([appendToInbox(item('t1', { traceId: 'trace' })), appendToInbox(item('t2', { traceId: 'trace', severity: 'critical' }))])
    const incidents = (await inbox()).filter((n) => n.traceId === 'trace')
    expect(incidents).toHaveLength(1)
    expect(incidents[0]!.events).toHaveLength(2)
  })

  it('does not mark what the user cannot see, and writes nothing', async () => {
    await writeConfig('notifications', [item('hidden', { recipients: ['b'] }), item('audit-only', { event: 'auth.login_failed' })] as never)
    const before = await inbox()
    for (const [op, key] of [['read', 'updated'], ['unread', 'updated'], ['delete', 'deleted']] as const) {
      expect((await send('a', op, { ids: ['hidden', 'audit-only'] })).json()).toEqual({ [key]: 0 })
      expect((await send('a', op, { all: true })).json()).toEqual({ [key]: 0 })
    }
    expect(await inbox()).toEqual(before)
  })
})
