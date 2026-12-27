import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'

const db: Record<string, any> = {}
vi.mock('../config/loader.js', async (importOriginal) => ({
  ConfigUpdateAbort: (await importOriginal<typeof import('../config/loader.js')>()).ConfigUpdateAbort,
  readConfig: vi.fn(async (k: string) => structuredClone(db[k] ?? [])),
  writeConfig: vi.fn(async (k: string, v: unknown) => { db[k] = structuredClone(v) }),
  updateConfig: vi.fn(async (k: string, fn: (c: any) => any) => { db[k] = structuredClone(await fn(structuredClone(db[k] ?? []))); return db[k] }),
  getOrCreateSecret: vi.fn(),
}))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../usage/activity.js', () => ({ appendActivity: vi.fn(), readActivity: vi.fn(async () => db['activity'] ?? []) }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../lib/crypto-cred.js', () => ({ encryptCredential: (s: string) => `enc:${s}`, decryptCredential: (s: string) => s }))

import { apiRoutes } from './api.js'
import { verifyToken } from '../auth/jwt.js'
import { logAudit } from '../audit/logger.js'

afterEach(() => vi.clearAllMocks())
beforeEach(() => {
  for (const k of Object.keys(db)) delete db[k]
  db['settings'] = { publicUrl: 'http://rt.local:3000' }
  db['mcpServers'] = [{ id: 'demo', label: 'Demo', url: 'http://127.0.0.1:9/mcp', enabled: true, tools: { echo: { enabled: true, scope: 'read' }, off: { enabled: false, scope: 'read' } }, timeoutMs: 1000, maxResponseBytes: 1000, createdAt: 'x' }]
})

async function app() { const a = Fastify({ logger: false }); await a.register(apiRoutes); await a.ready(); return a }
function as(...perms: string[]) {
  vi.mocked(verifyToken).mockReturnValue({ sub: 'u' } as any)
  db['users'] = [{ id: 'u', email: 'u@x', roleId: 'r', routerIds: [] }]
  db['roles'] = [{ id: 'r', name: 'R', permissions: perms }]
  return { authorization: 'Bearer t' }
}
const make = (a: any, h: any, over: object = {}) => a.inject({ method: 'POST', url: '/api/mcp-gateways', headers: h, payload: { id: 'main', label: 'Main', servers: ['demo'], exposes: { demo: ['echo'] }, ...over } })

describe('/api/mcp-gateways', () => {
  it('every management action needs mcpgw:manage; reading needs mcpgw:read', async () => {
    const a = await app()
    const r = as('mcpgw:read')
    for (const [method, url] of [['POST', '/api/mcp-gateways'], ['PUT', '/api/mcp-gateways/main'], ['DELETE', '/api/mcp-gateways/main'], ['POST', '/api/mcp-gateways/main/secrets'], ['DELETE', '/api/mcp-gateways/main/secrets/x'], ['PUT', '/api/mcp-gateways/main/servers/demo'], ['DELETE', '/api/mcp-gateways/main/servers/demo'], ['POST', '/api/mcp-catalog/verify'], ['POST', '/api/mcp-servers/demo/discover'], ['POST', '/api/mcp-servers/demo/test']] as const) {
      const res = await a.inject({ method, url, headers: r, payload: {} })
      expect([method, url, res.statusCode]).toEqual([method, url, 403])
    }
    expect((await a.inject({ method: 'GET', url: '/api/mcp-gateways', headers: r })).statusCode).toBe(200)
    expect((await a.inject({ method: 'GET', url: '/api/mcp-catalog', headers: r })).statusCode).toBe(200)
    const none = as('model:read')
    expect((await a.inject({ method: 'GET', url: '/api/mcp-gateways', headers: none })).statusCode).toBe(403)
    expect((await a.inject({ method: 'GET', url: '/api/mcp-catalog', headers: none })).statusCode).toBe(403)
    await a.close()
  })

  it('members: add (tools all off), remove, idempotent add, exposes to a non member is 422 (ROUT-1354)', async () => {
    db['mcpServers'].push({ ...db['mcpServers'][0], id: 'two' })
    const a = await app()
    const h = as('mcpgw:manage')
    await make(a, h, { servers: [], exposes: {} })
    const put = (url: string, payload: object = {}) => a.inject({ method: 'PUT', url, headers: h, payload })
    expect((await put('/api/mcp-gateways/main', { exposes: { demo: ['echo'] } })).json().error).toBe('mcp_gateway_server_not_member')
    expect(db['mcpGateways'][0].exposes).toEqual({})
    expect((await put('/api/mcp-gateways/main', { label: 'M2' })).statusCode).toBe(200)
    expect((await put('/api/mcp-gateways/main/servers/ghost')).statusCode).toBe(404)
    expect((await put('/api/mcp-gateways/nope/servers/demo')).statusCode).toBe(404)
    const added = await put('/api/mcp-gateways/main/servers/demo')
    expect(added.json()).toMatchObject({ servers: ['demo'], exposes: { demo: [] } })
    await put('/api/mcp-gateways/main', { exposes: { demo: ['echo'] } })
    await put('/api/mcp-gateways/main/servers/demo')
    expect(db['mcpGateways'][0]).toMatchObject({ servers: ['demo'], exposes: { demo: ['echo'] } })
    await put('/api/mcp-gateways/main/servers/two')
    const del = (u: string) => a.inject({ method: 'DELETE', url: u, headers: h })
    expect((await del('/api/mcp-gateways/main/servers/demo')).statusCode).toBe(204)
    expect(db['mcpGateways'][0]).toMatchObject({ servers: ['two'], exposes: { two: [] } })
    expect((await del('/api/mcp-gateways/main/servers/demo')).json().error).toBe('mcp_gateway_server_not_member')
    // removal re-add: tools all off
    expect((await put('/api/mcp-gateways/main/servers/demo')).json().exposes.demo).toEqual([])
    // create with a non registered member
    expect((await make(a, h, { id: 'x', servers: ['ghost'], exposes: {} })).json().error).toBe('mcp_server_not_found')
    await a.close()
  })

  it('without publicUrl the endpoint is absolute on the address of the request (ROUT-1282)', async () => {
    db['settings'] = {}
    const a = await app()
    await make(a, as('mcpgw:manage'))
    const res = await a.inject({ method: 'GET', url: '/api/mcp-gateways/main', headers: { ...as('mcpgw:read'), host: '192.168.1.37:3000' } })
    await a.close()
    expect(res.json().endpoint).toBe('http://192.168.1.37:3000/mcp/gateways/main')
  })

  it('creates a gateway in secrets mode by default, with its endpoint, and audits it', async () => {
    const a = await app()
    const res = await make(a, as('mcpgw:manage'))
    await a.close()
    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({ id: 'main', access: 'secrets', enabled: true, endpoint: 'http://rt.local:3000/mcp/gateways/main', secrets: [] })
    expect(vi.mocked(logAudit).mock.calls.map((c) => c[0].action)).toContain('mcp-gateway:create')
  })

  it('open access is never implicit: needs confirmOpen, then is audited with a warning', async () => {
    const a = await app()
    const h = as('mcpgw:manage')
    const no = await make(a, h, { access: 'open' })
    expect(no.statusCode).toBe(422)
    expect(no.json().error).toBe('mcp_gateway_open_unconfirmed')
    expect(db['mcpGateways'] ?? []).toEqual([])
    const ok = await make(a, h, { access: 'open', confirmOpen: true })
    expect(ok.statusCode).toBe(201)
    const calls = vi.mocked(logAudit).mock.calls.map((c) => c[0])
    expect(calls.find((c) => c.action === 'mcp-gateway:access')?.details).toMatchObject({ to: 'open', warning: 'anonymous access' })
    // switching an existing gateway to open also needs the confirmation
    await make(a, h, { id: 'two' })
    const sw = await a.inject({ method: 'PUT', url: '/api/mcp-gateways/two', headers: h, payload: { access: 'open' } })
    await a.close()
    expect(sw.statusCode).toBe(422)
  })

  it('exposure must refer to existing servers and tools switched on there; duplicate id is 409', async () => {
    const a = await app()
    const h = as('mcpgw:manage')
    expect((await make(a, h, { exposes: { ghost: ['x'] } })).json().error).toBe('mcp_server_not_found')
    expect((await make(a, h, { exposes: { demo: ['off'] } })).json().error).toBe('mcp_gateway_tool_not_on_server')
    expect((await make(a, h)).statusCode).toBe(201)
    expect((await make(a, h)).json().error).toBe('mcp_gateway_exists')
    await a.close()
  })

  it('a secret is returned once, stored only as a hash, listed without it, revocable', async () => {
    const a = await app()
    const h = as('mcpgw:manage')
    await make(a, h)
    const created = await a.inject({ method: 'POST', url: '/api/mcp-gateways/main/secrets', headers: h, payload: { name: 'Claude Desktop', scope: { demo: ['echo'] }, limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 5 }] } })
    expect(created.statusCode).toBe(201)
    const { value, secret } = created.json()
    expect(value).toMatch(/^sk-rt-mcpgw-[0-9a-f]{64}$/)
    expect(secret).not.toHaveProperty('secretHash')
    expect(db['mcpGateways'][0].secrets[0].secretHash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(db['mcpGateways'])).not.toContain(value)
    const list = await a.inject({ method: 'GET', url: '/api/mcp-gateways/main', headers: h })
    expect(list.body).not.toContain(value)
    expect(list.body).not.toContain('secretHash')
    // audit: name and id, never the value
    const audits = JSON.stringify(vi.mocked(logAudit).mock.calls)
    expect(audits).toContain('mcp-gateway:secret-create')
    expect(audits).not.toContain(value)
    const del = await a.inject({ method: 'DELETE', url: `/api/mcp-gateways/main/secrets/${secret.id}`, headers: h })
    expect(del.statusCode).toBe(204)
    expect(db['mcpGateways'][0].secrets).toEqual([])
    expect((await a.inject({ method: 'DELETE', url: `/api/mcp-gateways/main/secrets/${secret.id}`, headers: h })).json().error).toBe('mcp_gateway_secret_not_found')
    await a.close()
  })

  it('refuses an expiry in the past and a non-calls limit', async () => {
    const a = await app()
    const h = as('mcpgw:manage')
    await make(a, h)
    const past = await a.inject({ method: 'POST', url: '/api/mcp-gateways/main/secrets', headers: h, payload: { name: 'x', expiresAt: '2000-01-01T00:00:00.000Z' } })
    const cost = await a.inject({ method: 'POST', url: '/api/mcp-gateways/main/secrets', headers: h, payload: { name: 'x', limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 1 }] } })
    await a.close()
    expect(past.statusCode).toBe(400)
    expect(cost.statusCode).toBe(400)
  })

  it('catalog: every entry is verified, lists with mcpgw:read; unknown id on verify is 404', async () => {
    const a = await app()
    const list = await a.inject({ method: 'GET', url: '/api/mcp-catalog', headers: as('mcpgw:read') })
    expect(list.json().length).toBeGreaterThan(0)
    for (const e of list.json()) expect(e.verified.toolsSeen.length).toBeGreaterThan(0)
    const nf = await a.inject({ method: 'POST', url: '/api/mcp-catalog/verify', headers: as('mcpgw:manage'), payload: { id: 'nope' } })
    await a.close()
    expect(nf.json().error).toBe('mcp_catalog_entry_not_found')
  })

  it('secrets carry their consumption and never the hash; a metric other than calls is a 400 with fields (ROUT-828)', async () => {
    const a = await app()
    const h = as('mcpgw:manage', 'mcpgw:read')
    await make(a, h)
    const limits = [{ metric: 'calls', windowType: 'period', period: 'daily', value: 3 }]
    const created = await a.inject({ method: 'POST', url: '/api/mcp-gateways/main/secrets', headers: h, payload: { name: 'c', limits } })
    const { secret } = created.json()
    expect(secret.usage).toMatchObject([{ current: 0, remaining: 3 }])
    db['activity'] = [{ kind: 'mcp', outcome: 'error', secretId: secret.id, timestamp: new Date().toISOString() }]
    const got = await a.inject({ method: 'GET', url: '/api/mcp-gateways/main', headers: h })
    expect(got.json().secrets[0].usage).toMatchObject([{ metric: 'calls', window: 'daily', value: 3, current: 1, remaining: 2 }])
    expect(got.json().secrets[0].usage[0].resetsAt).toBeTruthy()
    expect(got.body).not.toContain('secretHash')
    for (const bad of [[{ ...limits[0], metric: 'cost' }], [{ ...limits[0], value: 0 }],
      [{ metric: 'calls', windowType: 'session', sessionHours: 5, value: 9 }],
      [{ metric: 'calls', windowType: 'days', periodDays: 7, anchorDate: '2026-01-01', value: 9 }],
      [{ metric: 'calls', windowType: 'rolling', rollingAmount: 0, rollingUnit: 'minute', value: 9 }]]) {
      const res = await a.inject({ method: 'PUT', url: `/api/mcp-gateways/main/secrets/${secret.id}`, headers: h, payload: { limits: bad } })
      expect([res.statusCode, res.json().fields?.length > 0]).toEqual([400, true])
    }
    await a.close()
  })
})
