import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))

import { initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'
import { apiRoutes } from './api.js'

// Real-filesystem proof (ROUT-1236): profile writes are read, checked and written under the file lock, so none is lost.
const headers = { authorization: 'Bearer jwt' }
const profile = { id: 'p1', kind: 'routing', version: 1, label: 'Mine', policies: [{ type: 'health', enabled: true }], selector: 'argmax', fallbackStrategy: 'next-best', builtin: false }

let app: FastifyInstance
beforeEach(async () => {
  await initConfigDirs()
  await writeConfig('users', [{ id: 'u', email: 'u@x', passwordHash: 'x', roleId: 'r', routerIds: [] }] as never)
  await writeConfig('roles', [{ id: 'r', name: 'R', permissions: ['profiles:manage', 'profiles:read'] }] as never)
  await writeConfig('profiles', [profile] as never)
  vi.mocked(verifyToken).mockReturnValue({ sub: 'u' } as never)
  app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
})
afterEach(() => app.close())

const patch = (payload: object) => app.inject({ method: 'PATCH', url: '/api/profiles/p1', headers, payload })

describe('profile writes - concurrent requests', () => {
  it('two concurrent PATCH on different fields of one profile are both saved', async () => {
    const [a, b] = await Promise.all([patch({ label: 'Renamed' }), patch({ fallbackStrategy: 'abort' })])
    expect([a.statusCode, b.statusCode]).toEqual([200, 200])
    const saved = (await readConfig('profiles')).find((p) => p.id === 'p1')!
    expect(saved).toMatchObject({ label: 'Renamed', fallbackStrategy: 'abort', version: 3 })
  })

  it('a PATCH concurrent with a create keeps both', async () => {
    const [a, b] = await Promise.all([
      patch({ label: 'Renamed' }),
      app.inject({ method: 'POST', url: '/api/profiles', headers, payload: { kind: 'routing', label: 'New' } }),
    ])
    expect([a.statusCode, b.statusCode]).toEqual([200, 201])
    const saved = await readConfig('profiles')
    expect(saved.map((p) => p.label).sort()).toEqual(['New', 'Renamed'])
  })
})
