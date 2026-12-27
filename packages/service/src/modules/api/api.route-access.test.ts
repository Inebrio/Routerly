import { describe, it, expect, vi, beforeEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import Fastify, { type FastifyRequest } from 'fastify'

vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn(),
  ConfigUpdateAbort: class extends Error { constructor(public status: number, public body: unknown) { super('abort') } },
}))
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }))
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'test-jwt'),
  verifyToken: vi.fn(),
  generateRawToken: vi.fn(() => 'raw'),
}))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))

import { apiRoutes } from './api.js'
import { PUBLIC_ROUTES } from './route-access.js'
import { readConfig, updateConfig, writeConfig } from '../config/loader.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { verifyToken } from '../auth/jwt.js'
import { hashToken } from '../tokens/tokens.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockUpdateConfig = vi.mocked(updateConfig as any)
const mockWriteConfig = vi.mocked(writeConfig as any)

/** Every letter of the path as %XX: the same route, written differently. */
const encoded = (path: string) => path.replace(/[a-z]/gi, (c) => `%${c.charCodeAt(0).toString(16)}`)
const twice = (path: string) => encoded(path).replaceAll('%', '%25')
const forms = (path: string) => [['plain', path], ['encoded', encoded(path)]] as const

const RAW = `sk-rt-api-${'a'.repeat(64)}`
const routers = [
  { id: 'support', name: 'support', tokens: [], models: [] },
  { id: 'research', name: 'research', tokens: [], models: [] },
]
const admin = {
  id: 'ann', email: 'a@x', roleId: 'admin', routerIds: [], passwordHash: 'h',
  accessTokens: [{ id: 't1', name: 'ci', audience: 'api', tokenHash: hashToken(RAW), tokenSnippet: 'sk', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString() }],
}
const operator = { id: 'carol', email: 'c@x', roleId: 'admin', routerIds: ['support'], passwordHash: 'h' }
const other = { id: 'bob', email: 'b@x', roleId: 'viewer', routerIds: [], passwordHash: 'h' }

beforeEach(() => {
  vi.clearAllMocks()
  mockReadConfig.mockImplementation(async (key: string) =>
    key === 'users' ? [admin, operator, other] : key === 'routers' ? routers : key === 'settings' ? {} : [])
  mockUpdateConfig.mockImplementation(updateConfigVia(mockReadConfig, mockWriteConfig))
  vi.mocked(verifyToken).mockImplementation((t: string) => ({ sub: t }) as any)
})

async function app(afterRoutes?: (req: FastifyRequest) => void) {
  const a = Fastify({ logger: false })
  const routes: { method: string; url: string }[] = []
  a.addHook('onRoute', (r) => {
    for (const method of [r.method].flat()) if (method !== 'HEAD' && method !== 'OPTIONS') routes.push({ method, url: r.url })
  })
  await a.register(apiRoutes)
  if (afterRoutes) a.addHook('preHandler', async (req) => afterRoutes(req))
  await a.ready()
  return { a, routes }
}

type App = Awaited<ReturnType<typeof app>>['a']
const call = (a: App, method: string, url: string, bearer?: string, payload?: object) =>
  a.inject({
    method: method as 'GET', url,
    ...(bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}),
    ...(payload ? { payload } : {}),
  })
const concrete = (url: string) => url.replace(/:\w+/g, 'research')

describe('access checks follow the matched route', () => {
  it('every public entry is a registered route, all under /api', async () => {
    const { routes } = await app()
    const urls = new Set(routes.map((r) => r.url))
    for (const url of PUBLIC_ROUTES) expect(urls).toContain(url)
    for (const url of urls) expect(url.startsWith('/api/')).toBe(true)
  })

  it('every other route asks for credentials, whatever the form of the path', async () => {
    const { a, routes } = await app()
    for (const { method, url } of routes) {
      if (PUBLIC_ROUTES.has(url) || url === '/api/system/info') continue
      for (const [form, path] of forms(concrete(url))) {
        expect((await call(a, method, path)).statusCode, `${method} ${url} ${form}`).toBe(401)
      }
    }
  })

  it('router routes respect the assigned routers', async () => {
    const { a, routes } = await app()
    const scoped = routes.filter((r) => r.url === '/api/routers/:id' || r.url.startsWith('/api/routers/:id/'))
    expect(scoped.map((r) => `${r.method} ${r.url}`)).toEqual(expect.arrayContaining([
      'PUT /api/routers/:id', 'DELETE /api/routers/:id', 'POST /api/routers/:id/tokens', 'GET /api/routers/:id/cache-settings',
    ]))
    for (const { method, url } of scoped) {
      const path = concrete(url)
      const idOnly = path.replace('/research', `/${encoded('research')}`)
      for (const [form, target] of [...forms(path), ['encoded id', idOnly] as const, ['query', `${path}?x=1`] as const]) {
        const res = await call(a, method, target, 'carol', method === 'GET' ? undefined : {})
        expect([res.statusCode, res.json().error], `${method} ${url} ${form}`).toEqual([403, 'router_not_assigned'])
      }
    }
    expect(mockUpdateConfig).not.toHaveBeenCalledWith('routers', expect.anything())
  })

  // Over a real socket: inject() does not send the address as written.
  it('the router checked is the one in the route parameters', async () => {
    const { a } = await app()
    await a.listen({ port: 0, host: '127.0.0.1' })
    const { port } = a.server.address() as AddressInfo
    const status = await new Promise<number>((resolve, reject) => {
      http.request({ host: '127.0.0.1', port, method: 'DELETE', path: '/api/routers/research#', headers: { authorization: 'Bearer carol' } },
        (res) => { res.resume(); resolve(res.statusCode!) }).on('error', reject).end()
    })
    await a.close()
    expect(status).toBe(403)
  })

  it('the assigned router stays reachable, an unknown one stays unknown', async () => {
    const { a } = await app()
    for (const [form, path] of forms('/api/routers/support/tokens')) {
      expect((await call(a, 'POST', path, 'carol', {})).statusCode, form).toBe(200)
    }
    expect((await call(a, 'DELETE', '/api/routers/nope', 'carol')).statusCode).toBe(404)
  })

  it('/api/auth and /api/me are closed to API tokens, except reading /api/me', async () => {
    const { a, routes } = await app()
    const closed = routes.filter((r) => !PUBLIC_ROUTES.has(r.url) && (r.url.startsWith('/api/auth/') || r.url === '/api/me' || r.url.startsWith('/api/me/')) && !(r.method === 'GET' && r.url === '/api/me'))
    expect(closed.length).toBeGreaterThan(8)
    for (const { method, url } of closed) {
      for (const [form, path] of forms(concrete(url))) {
        const res = await call(a, method, path, RAW, method === 'GET' ? undefined : {})
        expect([res.statusCode, res.json().error], `${method} ${url} ${form}`).toEqual([403, 'token_forbidden_for_api_token'])
      }
    }
    for (const [form, path] of forms('/api/me')) expect((await call(a, 'GET', path, RAW)).statusCode, form).toBe(200)
  })

  it('a doubly encoded path reaches no route', async () => {
    const { a } = await app()
    for (const path of ['/api/me/access-tokens', '/api/auth/2fa/setup', '/api/routers/research']) {
      for (const bearer of [RAW, 'carol', undefined]) {
        expect((await call(a, 'POST', twice(path), bearer, {})).statusCode).toBe(404)
      }
    }
  })

  it('MFA enrolment routes stay reachable without 2FA, the others do not', async () => {
    mockReadConfig.mockImplementation(async (key: string) =>
      key === 'users' ? [operator] : key === 'routers' ? routers : key === 'settings' ? { requireMfa: true } : [])
    const { a } = await app()
    for (const [form, path] of forms('/api/me')) expect((await call(a, 'GET', `${path}?x=1`, 'carol')).statusCode, form).toBe(200)
    for (const [form, path] of forms('/api/routers')) expect((await call(a, 'GET', path, 'carol')).json().error, form).toBe('mfa_required')
  })
})

describe('credential handlers refuse token callers on their own', () => {
  const asToken = (req: FastifyRequest) => { req.authVia = { via: 'api_token', tokenId: 't1' } }
  const writes: [string, string, object?][] = [
    ['GET', '/api/me/access-tokens'],
    ['POST', '/api/me/access-tokens', { name: 'x', audience: 'mcp' }],
    ['DELETE', '/api/me/access-tokens/t1'],
    ['GET', '/api/me/mcp-tokens'],
    ['POST', '/api/me/mcp-tokens', { name: 'x' }],
    ['DELETE', '/api/me/mcp-tokens/t1'],
    ['POST', '/api/auth/2fa/setup', {}],
    ['POST', '/api/auth/2fa/confirm', { token: '000000' }],
    ['POST', '/api/auth/2fa/disable', { token: '000000' }],
    ['POST', '/api/auth/2fa/backup-codes', { token: '000000' }],
    ['PUT', '/api/me', { currentPassword: 'p', newPassword: 'longenough' }],
    ['POST', '/api/users', { email: 'n@x', password: 'longenough', roleId: 'admin' }],
    ['POST', '/api/users/bob/2fa/reset', {}],
    ['PUT', '/api/users/bob', { newPassword: 'longenough' }],
    ['PUT', '/api/users/ann', { email: 'z@x' }],
  ]

  it.each(writes)('%s %s is 403 and writes nothing', async (method, url, payload) => {
    const { a } = await app(asToken)
    const res = await call(a, method, url, 'ann', payload)
    expect([res.statusCode, res.json().error]).toEqual([403, 'token_forbidden_for_api_token'])
    expect(mockUpdateConfig).not.toHaveBeenCalledWith('users', expect.anything())
  })

  it('role changes and the email of another account stay allowed', async () => {
    const { a } = await app(asToken)
    expect((await call(a, 'PUT', '/api/users/bob', 'ann', { roleId: 'operator' })).statusCode).toBe(200)
    expect((await call(a, 'PUT', '/api/users/bob', 'ann', { email: 'bb@x' })).statusCode).toBe(200)
  })

  it('a dashboard session is not affected', async () => {
    const { a } = await app()
    expect((await call(a, 'PUT', '/api/users/bob', 'ann', { newPassword: 'longenough' })).statusCode).toBe(200)
  })
})
