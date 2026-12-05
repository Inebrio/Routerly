import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => {
  class ConfigUpdateAbort extends Error {
    constructor(public readonly status: number, public readonly body: unknown) {
      super(`config update aborted (status ${status})`)
    }
  }
  const readConfig = vi.fn()
  const writeConfig = vi.fn()
  const updateConfig = vi.fn(async (key: string, mutate: (current: unknown) => unknown | Promise<unknown>) => {
    const current = await readConfig(key)
    const next = await mutate(current)
    if (next !== current) await writeConfig(key, next)
    return next
  })
  return { readConfig, writeConfig, updateConfig, ConfigUpdateAbort, getOrCreateSecret: vi.fn(), effectivePort: (s: { port: number }) => s.port }
})
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'test-jwt'),
  verifyToken: vi.fn(),
  generateRawToken: vi.fn(() => 'raw-refresh-token-xxxx'),
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../config/permission-guard.js', () => ({
  checkPermissions: vi.fn().mockResolvedValue({ blocked: false, bypassActive: false, unsafe: [] }),
  fixPermissions: vi.fn().mockResolvedValue([]),
  isBypassActive: vi.fn().mockReturnValue(false),
}))

import { apiRoutes } from './api.js'
import { readConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockVerifyToken = vi.mocked(verifyToken)

afterEach(() => vi.clearAllMocks())
beforeEach(() => { mockReadConfig.mockImplementation(async () => []) })

const storedRouter = (extra: Record<string, unknown> = {}) => ({
  id: 'r1', name: 'R', tokens: [], members: [], models: [], policies: [], ...extra,
})

/** A user holding only router:read; `profiles` has no permission, only the stored overlays are seeded. */
function readerWith(routers: unknown[], profiles: unknown[] = []) {
  mockVerifyToken.mockReturnValue({ sub: 'u1' } as any)
  mockReadConfig.mockImplementation(async (type: string) => {
    if (type === 'users') return [{ id: 'u1', email: 'u@x.io', roleId: 'role1', routerIds: [] }]
    if (type === 'roles') return [{ id: 'role1', name: 'T', permissions: ['router:read'] }]
    if (type === 'routers') return routers
    if (type === 'profiles') return profiles
    return []
  })
  return { authorization: 'Bearer jwt' }
}

async function list(headers: Record<string, string>) {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  const res = await app.inject({ method: 'GET', url: '/api/routers', headers })
  await app.close()
  return res
}

describe('GET /api/routers - effectiveRouting (ROUT-685)', () => {
  const overlay = { id: 'coding', kind: 'routing', version: 4, label: 'Coding personal', builtin: false, selector: 'argmax', fallbackStrategy: 'next-best', policies: [{ type: 'health', enabled: true }, { type: 'cheapest', enabled: false }] }

  it('a reader without profiles:read still gets the bound profile name and policies', async () => {
    const res = await list(readerWith([storedRouter({ routingProfileId: 'coding' })], [overlay]))
    expect(res.statusCode).toBe(200)
    const eff = res.json()[0].effectiveRouting
    expect(eff.routingProfile).toEqual({ id: 'coding', label: 'Coding personal', version: 4, builtin: false })
    expect(eff.policies).toEqual(overlay.policies)
    expect(eff.policiesSource).toBe('profile')
  })

  it('a router with its own policies reports them with source router', async () => {
    const res = await list(readerWith([storedRouter({ policies: [{ type: 'llm', enabled: true }] })]))
    const eff = res.json()[0].effectiveRouting
    expect(eff.routingProfile).toBeNull()
    expect(eff.policies).toEqual([{ type: 'llm', enabled: true }])
    expect(eff.policiesSource).toBe('router')
  })

  it('an orphan profile id is reported as unresolved', async () => {
    const res = await list(readerWith([storedRouter({ routingProfileId: 'gone' })]))
    expect(res.json()[0].effectiveRouting.unresolvedProfileId).toBe('gone')
  })

  it('reports the llm models, reserves and time budget really used (ROUT-1118)', async () => {
    const res = await list(readerWith([storedRouter({ routingModelId: 'router-m', fallbackRoutingModelIds: ['router-f'], policies: [{ type: 'llm', enabled: true, config: { timeoutMs: 2000 } }] })]))
    expect(res.json()[0].effectiveRouting.llmRouting).toEqual({ model: 'router-m', fallbackModelIds: ['router-f'], timeoutMs: 2000, source: 'router' })
  })

  it('the policy model and reserves win over the router fields (ROUT-1118)', async () => {
    const res = await list(readerWith([storedRouter({ routingModelId: 'router-m', fallbackRoutingModelIds: ['router-f'], policies: [{ type: 'llm', enabled: true, config: { routingModelId: 'policy-m', fallbackModelIds: [] } }] })]))
    expect(res.json()[0].effectiveRouting.llmRouting).toEqual({ model: 'policy-m', fallbackModelIds: [], source: 'policy' })
  })

  it('has no llmRouting without an enabled llm policy', async () => {
    const res = await list(readerWith([storedRouter({ routingModelId: 'router-m', policies: [{ type: 'llm', enabled: false }] })]))
    expect(res.json()[0].effectiveRouting).not.toHaveProperty('llmRouting')
  })

  it('orchestrators carry no effectiveRouting', async () => {
    const res = await list(readerWith([storedRouter({ kind: 'orchestrator', candidates: [] })]))
    expect(res.json()[0]).not.toHaveProperty('effectiveRouting')
  })
})
