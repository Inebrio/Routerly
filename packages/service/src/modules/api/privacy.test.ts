import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => {
  class ConfigUpdateAbort extends Error {
    constructor(public readonly status: number, public readonly body: unknown) { super(`config update aborted (status ${status})`) }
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
vi.mock('uuid', () => ({ v4: vi.fn(() => 'test-uuid-1234') }))
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }))

import { apiRoutes } from './api.js'
import { readConfig, writeConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockWriteConfig = vi.mocked(writeConfig as (key: string, value: any) => Promise<void>)
const mockVerifyToken = vi.mocked(verifyToken)

afterEach(() => vi.clearAllMocks())
beforeEach(() => { mockReadConfig.mockImplementation(async () => []); mockWriteConfig.mockResolvedValue(undefined) })

async function buildApp() {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  return app
}

const testUser = { id: 'test-user-id', email: 't@example.com', roleId: 'test-role', routerIds: [] }
/** Grants exactly one permission via a custom role; `data` seeds the remaining config reads. */
function authWith(perm: string, data: Record<string, any[]> = {}) {
  mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
  mockReadConfig.mockImplementation(async (type: string) => {
    if (type === 'users') return [testUser]
    if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: [perm] }]
    return data[type] ?? []
  })
  return { authorization: 'Bearer valid-jwt-token' }
}
const written = (key: string) => mockWriteConfig.mock.calls.filter((c) => c[0] === key).at(-1)?.[1]

const decl = { retention: { value: 'zero', source: 'verified', verifiedAt: '2026-05-01', reference: 'DPA 2026' } }
const req = { zeroRetention: true, regions: ['eu-west-1'] }

const connection = { id: 'c1', providerId: 'openai', label: 'Main', credentials: {}, enabled: true }
const instance = { id: 'i1', connectionId: 'c1', upstreamModelId: 'gpt-4o', cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 128000 }

// ─── connections ─────────────────────────────────────────────────────────────

describe('privacy on /api/connections', () => {
  const create = { providerId: 'openai', label: 'Main', credentials: { apiKey: 'sk' }, enabled: true }

  it('POST stores the declaration and returns it (connections:manage -> 201)', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/connections', headers: authWith('connections:manage'), payload: { ...create, privacy: decl } })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect(res.json().privacy).toEqual(decl)
    expect(written('connections')[0].privacy).toEqual(decl)
  })

  it('POST without privacy stores none (backward compatible)', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/connections', headers: authWith('connections:manage'), payload: create })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect(res.json()).not.toHaveProperty('privacy')
  })

  it('POST forbidden without connections:manage -> 403', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/connections', headers: authWith('connections:read'), payload: { ...create, privacy: decl } })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it.each([
    ['bad enum value', { retention: { ...decl.retention, value: 'maybe' } }],
    ['missing verifiedAt', { retention: { value: 'zero', source: 'verified' } }],
    ['unknown key', { bogus: true }],
  ])('POST rejects invalid privacy (%s) -> 400, nothing written', async (_n, privacy) => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/connections', headers: authWith('connections:manage'), payload: { ...create, privacy } })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('PATCH replaces the declaration; null clears it; omitted keeps it', async () => {
    const app = await buildApp()
    const headers = authWith('connections:manage', { connections: [{ ...connection, privacy: decl }] })
    const keep = await app.inject({ method: 'PATCH', url: '/api/connections/c1', headers, payload: { label: 'Renamed' } })
    expect(keep.statusCode).toBe(200)
    expect(written('connections')[0].privacy).toEqual(decl)

    const clear = await app.inject({ method: 'PATCH', url: '/api/connections/c1', headers, payload: { privacy: null } })
    expect(clear.statusCode).toBe(200)
    expect(written('connections')[0]).not.toHaveProperty('privacy')
    await app.close()
  })

  it('PATCH forbidden -> 403 and invalid -> 400', async () => {
    const app = await buildApp()
    const forbidden = await app.inject({ method: 'PATCH', url: '/api/connections/c1', headers: authWith('connections:read', { connections: [connection] }), payload: { privacy: decl } })
    const invalid = await app.inject({ method: 'PATCH', url: '/api/connections/c1', headers: authWith('connections:manage', { connections: [connection] }), payload: { privacy: { retention: 'zero' } } })
    await app.close()
    expect(forbidden.statusCode).toBe(403)
    expect(invalid.statusCode).toBe(400)
  })

  it('GET /api/connections lists the declaration', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/connections', headers: authWith('connections:read', { connections: [{ ...connection, privacy: decl }] }) })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(res.json()[0].privacy).toEqual(decl)
  })
})

// ─── instances ───────────────────────────────────────────────────────────────

describe('privacy on /api/instances', () => {
  const create = { connectionId: 'c1', upstreamModelId: 'gpt-4o', cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 128000 }

  it('POST stores the override -> 200; forbidden -> 403; invalid -> 400', async () => {
    const app = await buildApp()
    const ok = await app.inject({ method: 'POST', url: '/api/instances', headers: authWith('connections:manage'), payload: { ...create, privacy: decl } })
    const forbidden = await app.inject({ method: 'POST', url: '/api/instances', headers: authWith('connections:read'), payload: { ...create, privacy: decl } })
    const invalid = await app.inject({ method: 'POST', url: '/api/instances', headers: authWith('connections:manage'), payload: { ...create, privacy: { region: { value: 'EU West', source: 'verified', verifiedAt: '2026-05-01' } } } })
    await app.close()
    expect(ok.statusCode).toBe(200)
    expect(ok.json().privacy).toEqual(decl)
    expect(forbidden.statusCode).toBe(403)
    expect(invalid.statusCode).toBe(400)
  })

  it('PATCH sets then clears the override (null)', async () => {
    const app = await buildApp()
    const set = await app.inject({ method: 'PATCH', url: '/api/instances/i1', headers: authWith('connections:manage', { instances: [instance] }), payload: { privacy: decl } })
    expect(set.json().privacy).toEqual(decl)
    const clear = await app.inject({ method: 'PATCH', url: '/api/instances/i1', headers: authWith('connections:manage', { instances: [{ ...instance, privacy: decl }] }), payload: { privacy: null } })
    await app.close()
    expect(clear.statusCode).toBe(200)
    expect(clear.json()).not.toHaveProperty('privacy')
    expect(written('instances')[0]).not.toHaveProperty('privacy')
  })

  it('PATCH forbidden -> 403, invalid -> 400', async () => {
    const app = await buildApp()
    const forbidden = await app.inject({ method: 'PATCH', url: '/api/instances/i1', headers: authWith('connections:read', { instances: [instance] }), payload: { privacy: decl } })
    const invalid = await app.inject({ method: 'PATCH', url: '/api/instances/i1', headers: authWith('connections:manage', { instances: [instance] }), payload: { privacy: 'x' } })
    await app.close()
    expect(forbidden.statusCode).toBe(403)
    expect(invalid.statusCode).toBe(400)
  })
})

// ─── models ──────────────────────────────────────────────────────────────────

describe('privacy on /api/models', () => {
  const create = { id: 'new-model', provider: 'openai', endpoint: 'https://api.openai.com/v1', inputPerMillion: 5, outputPerMillion: 15 }
  const seeded = { instances: [instance], connections: [{ ...connection, endpoint: 'https://api.openai.com/v1' }] }

  it('POST stores the own override on the instance -> 201', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/models', headers: authWith('model:write'), payload: { ...create, privacy: decl } })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect(written('instances')[0].privacy).toEqual(decl)
  })

  it('POST forbidden -> 403, invalid -> 400', async () => {
    const app = await buildApp()
    const forbidden = await app.inject({ method: 'POST', url: '/api/models', headers: authWith('model:read'), payload: { ...create, privacy: decl } })
    const invalid = await app.inject({ method: 'POST', url: '/api/models', headers: authWith('model:write'), payload: { ...create, privacy: { training: { value: 'no', source: 'verified', verifiedAt: '2026-05-01' } } } })
    await app.close()
    expect(forbidden.statusCode).toBe(403)
    expect(invalid.statusCode).toBe(400)
  })

  it('PUT replaces, keeps (omitted) and clears (null) the override', async () => {
    const app = await buildApp()
    await app.inject({ method: 'PUT', url: '/api/models/i1', headers: authWith('model:write', seeded), payload: { privacy: decl } })
    expect(written('instances')[0].privacy).toEqual(decl)

    const withOwn = { instances: [{ ...instance, privacy: decl }], connections: seeded.connections }
    await app.inject({ method: 'PUT', url: '/api/models/i1', headers: authWith('model:write', withOwn), payload: { inputPerMillion: 9 } })
    expect(written('instances')[0].privacy).toEqual(decl)

    const cleared = await app.inject({ method: 'PUT', url: '/api/models/i1', headers: authWith('model:write', withOwn), payload: { privacy: null } })
    await app.close()
    expect(cleared.statusCode).toBe(200)
    expect(written('instances')[0]).not.toHaveProperty('privacy')
  })

  it('PUT forbidden -> 403, invalid -> 400', async () => {
    const app = await buildApp()
    const forbidden = await app.inject({ method: 'PUT', url: '/api/models/i1', headers: authWith('model:read', seeded), payload: { privacy: decl } })
    const invalid = await app.inject({ method: 'PUT', url: '/api/models/i1', headers: authWith('model:write', seeded), payload: { privacy: { retention: {} } } })
    await app.close()
    expect(forbidden.statusCode).toBe(403)
    expect(invalid.statusCode).toBe(400)
  })

  it('GET returns the own override and the per-property effective privacy (instance beats connection)', async () => {
    const connDecl = { retention: { value: 'retained', source: 'operator', verifiedAt: '2026-01-01' }, training: { value: 'excluded', source: 'verified', verifiedAt: '2026-01-01' } }
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET', url: '/api/models',
      headers: authWith('model:read', { instances: [{ ...instance, privacy: decl }], connections: [{ ...connection, endpoint: 'https://api.openai.com/v1', privacy: connDecl }] }),
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    const m = res.json()[0]
    expect(m.privacy).toEqual(decl)
    expect(m.effectivePrivacy.retention).toEqual(decl.retention)
    expect(m.effectivePrivacy.training).toEqual(connDecl.training)
  })
})

// ─── routers ─────────────────────────────────────────────────────────────────

describe('privacyRequirements on /api/routers', () => {
  const stored = { id: 'r1', name: 'R', slug: 'r', tokens: [], members: [], models: [], privacyRequirements: req }

  it('POST stores the requirements -> 201; forbidden -> 403; invalid -> 400', async () => {
    const app = await buildApp()
    const ok = await app.inject({ method: 'POST', url: '/api/routers', headers: authWith('router:write'), payload: { name: 'R', privacyRequirements: req } })
    const forbidden = await app.inject({ method: 'POST', url: '/api/routers', headers: authWith('router:read'), payload: { name: 'R', privacyRequirements: req } })
    const empty = await app.inject({ method: 'POST', url: '/api/routers', headers: authWith('router:write'), payload: { name: 'R', privacyRequirements: { regions: [] } } })
    const unknown = await app.inject({ method: 'POST', url: '/api/routers', headers: authWith('router:write'), payload: { name: 'R', privacyRequirements: { nope: true } } })
    await app.close()
    expect(ok.statusCode).toBe(201)
    expect(ok.json().privacyRequirements).toEqual(req)
    expect(forbidden.statusCode).toBe(403)
    expect(empty.statusCode).toBe(400)
    expect(unknown.statusCode).toBe(400)
  })

  it('POST without privacyRequirements stores none (backward compatible)', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/routers', headers: authWith('router:write'), payload: { name: 'R' } })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect(res.json()).not.toHaveProperty('privacyRequirements')
  })

  it('PUT replaces, keeps (omitted) and clears (null)', async () => {
    const app = await buildApp()
    const replaced = await app.inject({ method: 'PUT', url: '/api/routers/r1', headers: authWith('router:write', { routers: [{ ...stored, privacyRequirements: undefined }] }), payload: { privacyRequirements: { noTraining: true } } })
    expect(replaced.json().privacyRequirements).toEqual({ noTraining: true })

    const kept = await app.inject({ method: 'PUT', url: '/api/routers/r1', headers: authWith('router:write', { routers: [stored] }), payload: { name: 'Renamed' } })
    expect(kept.json().privacyRequirements).toEqual(req)

    const cleared = await app.inject({ method: 'PUT', url: '/api/routers/r1', headers: authWith('router:write', { routers: [stored] }), payload: { privacyRequirements: null } })
    await app.close()
    expect(cleared.statusCode).toBe(200)
    expect(cleared.json()).not.toHaveProperty('privacyRequirements')
  })

  it('PUT forbidden -> 403, invalid -> 400', async () => {
    const app = await buildApp()
    const forbidden = await app.inject({ method: 'PUT', url: '/api/routers/r1', headers: authWith('router:read', { routers: [stored] }), payload: { privacyRequirements: req } })
    const invalid = await app.inject({ method: 'PUT', url: '/api/routers/r1', headers: authWith('router:write', { routers: [stored] }), payload: { privacyRequirements: { regions: ['EU'] } } })
    await app.close()
    expect(forbidden.statusCode).toBe(403)
    expect(invalid.statusCode).toBe(400)
  })

  it('PUT works on an orchestrator and a passthrough router too (every kind)', async () => {
    const app = await buildApp()
    const orch = { id: 'o1', name: 'O', slug: 'o', kind: 'orchestrator', tokens: [], members: [], models: [], candidates: [] }
    const res = await app.inject({ method: 'PUT', url: '/api/routers/o1', headers: authWith('router:write', { routers: [orch] }), payload: { privacyRequirements: req } })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(res.json().privacyRequirements).toEqual(req)
  })
})

describe('GET /api/routers/:id/privacy', () => {
  const router = { id: 'r1', name: 'R', slug: 'r', tokens: [], members: [], models: [{ modelId: 'i1' }], privacyRequirements: { zeroRetention: true } }
  const world = { routers: [router], instances: [instance], connections: [{ ...connection, privacy: decl }] }

  it('allowed with router:read -> 200 with requirements and per-destination eligibility', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/routers/r1/privacy', headers: authWith('router:read', world) })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.requirements).toMatchObject({ active: true, effective: { zeroRetention: true }, router: { zeroRetention: true } })
    expect(body.destinations).toEqual([expect.objectContaining({ modelId: 'i1', role: 'candidate', eligible: true, reasons: [] })])
  })

  it('reports an undeclared destination as ineligible', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/routers/r1/privacy', headers: authWith('router:read', { ...world, connections: [connection] }) })
    await app.close()
    expect(res.json().destinations[0]).toMatchObject({ eligible: false, reasons: ['retention_unknown'] })
  })

  it('forbidden without router:read -> 403', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/routers/r1/privacy', headers: authWith('model:read', world) })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('unknown router -> 404', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/routers/nope/privacy', headers: authWith('router:read', world) })
    await app.close()
    expect(res.statusCode).toBe(404)
  })
})

describe('POST /api/routers/:id/privacy/preview', () => {
  const router = { id: 'r1', name: 'R', slug: 'r', tokens: [], members: [], models: [{ modelId: 'i1' }] }
  const world = { routers: [router], instances: [instance], connections: [connection] }
  const post = async (perm: string, url: string, payload: unknown) => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url, headers: authWith(perm, world), payload: payload as any })
    await app.close()
    return res
  }

  it('evaluates the draft, not the stored router: blocking when no candidate is eligible', async () => {
    const res = await post('router:read', '/api/routers/r1/privacy/preview', { privacyRequirements: { zeroRetention: true } })
    expect(res.statusCode).toBe(200)
    expect(res.json().summary).toEqual({ candidates: 1, eligibleCandidates: 0, otherExcluded: 0, blocking: true })
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })
  it('null draft = no requirements = not blocking', async () => {
    const res = await post('router:read', '/api/routers/r1/privacy/preview', { privacyRequirements: null })
    expect(res.json().summary).toMatchObject({ eligibleCandidates: 1, blocking: false })
  })
  it('rejects an invalid draft, 403 without router:read, 404 unknown router', async () => {
    expect((await post('router:read', '/api/routers/r1/privacy/preview', { privacyRequirements: { regions: ['BAD REGION'] } })).statusCode).toBe(400)
    expect((await post('model:read', '/api/routers/r1/privacy/preview', {})).statusCode).toBe(403)
    expect((await post('router:read', '/api/routers/nope/privacy/preview', {})).statusCode).toBe(404)
  })
})

// ─── profiles ────────────────────────────────────────────────────────────────

describe('privacyRequirements on /api/profiles', () => {
  const routing = { id: 'u1', kind: 'routing', version: 1, label: 'Mine', policies: [{ type: 'health', enabled: true }], selector: 'argmax', fallbackStrategy: 'next-best', builtin: false, baseId: 'auto' }
  const security = { id: 's1', kind: 'security', version: 1, label: 'Sec', guardrails: { rules: [] }, pii: { policies: [] }, builtin: false, baseId: 'security-standard' }
  const createRouting = { kind: 'routing', label: 'New', baseId: 'auto' }

  it('POST stores requirements on a routing profile -> 201; forbidden -> 403; invalid -> 400', async () => {
    const app = await buildApp()
    const ok = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { ...createRouting, privacyRequirements: req } })
    const forbidden = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:read'), payload: { ...createRouting, privacyRequirements: req } })
    const invalid = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { ...createRouting, privacyRequirements: { regions: [] } } })
    await app.close()
    expect(ok.statusCode).toBe(201)
    expect(ok.json().privacyRequirements).toEqual(req)
    expect(forbidden.statusCode).toBe(403)
    expect(invalid.statusCode).toBe(400)
  })

  it('POST rejects privacyRequirements on a non-routing kind instead of dropping it silently', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'security', label: 'S', baseId: 'security-standard', privacyRequirements: req } })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('privacy_requirements_routing_only')
    expect(res.json().message).toBe('Privacy requirements apply to routing profiles only.')
  })

  it('PATCH sets, keeps and clears on a routing profile', async () => {
    const app = await buildApp()
    const set = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [routing] }), payload: { privacyRequirements: req } })
    expect(set.statusCode).toBe(200)
    expect(set.json().privacyRequirements).toEqual(req)

    const withReq = { ...routing, privacyRequirements: req }
    const kept = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [withReq] }), payload: { label: 'Renamed' } })
    expect(kept.json().privacyRequirements).toEqual(req)

    const cleared = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [withReq] }), payload: { privacyRequirements: null } })
    await app.close()
    expect(cleared.statusCode).toBe(200)
    expect(cleared.json()).not.toHaveProperty('privacyRequirements')
  })

  it('PATCH forbidden -> 403; invalid -> 400; non-routing kind -> 400', async () => {
    const app = await buildApp()
    const forbidden = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:read', { profiles: [routing] }), payload: { privacyRequirements: req } })
    const invalid = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [routing] }), payload: { privacyRequirements: { zeroRetention: 'yes' } } })
    const wrongKind = await app.inject({ method: 'PATCH', url: '/api/profiles/s1', headers: authWith('profiles:manage', { profiles: [security] }), payload: { privacyRequirements: req } })
    await app.close()
    expect(forbidden.statusCode).toBe(403)
    expect(invalid.statusCode).toBe(400)
    expect(wrongKind.statusCode).toBe(400)
  })

  it('GET lists the stored requirements', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/profiles', headers: authWith('profiles:read', { profiles: [{ ...routing, privacyRequirements: req }] }) })
    await app.close()
    expect(res.json().find((p: any) => p.id === 'u1').privacyRequirements).toEqual(req)
  })
})

// ─── end to end: claim saved on a model is what the router table reads (ROUT-837) ────

describe('model claim -> router eligibility (same store, no reseeding)', () => {
  it('a training claim saved with PUT /api/models is read by GET /api/routers/:id/privacy', async () => {
    const store: Record<string, any[]> = {
      users: [testUser],
      roles: [{ id: 'test-role', name: 'Test', permissions: ['model:write', 'router:read'] }],
      connections: [connection],
      instances: [instance],
      routers: [{ id: 'r1', name: 'R', slug: 'r', tokens: [], members: [], models: [{ modelId: 'i1' }], privacyRequirements: { noTraining: true } }],
    }
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    mockReadConfig.mockImplementation(async (k: string) => store[k] ?? [])
    mockWriteConfig.mockImplementation(async (k: string, v: any) => { store[k] = v })
    const headers = { authorization: 'Bearer valid-jwt-token' }
    const app = await buildApp()

    const before = await app.inject({ method: 'GET', url: '/api/routers/r1/privacy', headers })
    expect(before.json().destinations[0]).toMatchObject({ eligible: false, reasons: ['training_unknown'] })

    const claim = { training: { value: 'excluded', source: 'verified', verifiedAt: new Date().toISOString().slice(0, 10) } }
    const put = await app.inject({ method: 'PUT', url: '/api/models/i1', headers, payload: { privacy: claim } })
    expect(put.statusCode).toBe(200)

    const after = await app.inject({ method: 'GET', url: '/api/routers/r1/privacy', headers })
    await app.close()
    expect(after.json().destinations[0]).toMatchObject({ eligible: true, reasons: [], claims: { training: { value: 'excluded', origin: 'model' } } })
  })
})
