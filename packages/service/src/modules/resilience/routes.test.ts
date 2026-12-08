import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify from 'fastify'

// Mirrors modules/api/connections.test.ts's mock set — apiRoutes (mounted below) imports all of
// these at module scope, and several run non-blocking IO at plugin-registration time.
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), getOrCreateSecret: vi.fn() }))
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'test-jwt'),
  verifyToken: vi.fn(),
  generateRawToken: vi.fn(() => 'raw-refresh-token-xxxx'),
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('uuid', () => ({ v4: vi.fn(() => 'test-uuid-1234') }))
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ unref: vi.fn() })),
}))
vi.mock('bcrypt', () => ({
  default: { hash: vi.fn(async (p: string) => `hashed:${p}`), compare: vi.fn() },
}))

import { apiRoutes } from '../api/api.js'
import { apiModule } from '../api/index.js'
import { resilienceModule } from './index.js'
import { RESILIENCE_STORE } from '../../core/tokens.js'
import { buildKernel } from '../../core/lifecycle/bootstrap.js'
import { readConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'
import { readFileSync } from 'node:fs'
import { CONFIG_PATHS } from '../../lib/paths.js'
import { saveProviderLimits, startLimitsFile, stopLimitsFile } from './limits-file.js'
import type { InMemoryResilienceStore } from './store.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockVerifyToken = vi.mocked(verifyToken)

afterEach(() => vi.clearAllMocks())

// Baseline so plugin registration (which reads 'settings' at boot) never sees an un-mocked
// readConfig — per-test auth() below replaces it before the actual request is dispatched.
beforeEach(() => {
  mockReadConfig.mockImplementation(async () => [])
})

const testUser = { id: 'test-user-id', email: 'test@example.com', roleId: 'test-role', routerIds: [] }

/** Parameterized auth header helper: grants exactly one permission via a custom role. */
function auth(perm: string) {
  mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
  mockReadConfig.mockImplementation(async (type: string) => {
    if (type === 'users') return [testUser]
    if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: [perm] }]
    return []
  })
  return { authorization: 'Bearer valid-jwt-token' }
}

/** ROUT-1200: auth for a BUILT-IN role — the user carries the built-in roleId and no custom roles exist. */
function builtInAuth(roleId: string) {
  mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
  mockReadConfig.mockImplementation(async (type: string) => {
    if (type === 'users') return [{ ...testUser, roleId }]
    return []
  })
  return { authorization: 'Bearer valid-jwt-token' }
}

/**
 * Builds the real kernel (apiModule + resilienceModule only — the rest of ALL_MODULES isn't
 * needed and would drag in unrelated config reads) and mounts apiRoutes exactly like server.ts's
 * buildServer() does, so GET /api/resilience and POST /api/resilience/reset are reached through
 * the real API_ROUTES contribution path (G3 module gating), not a hand-mounted mini app.
 */
async function buildApp() {
  const kernel = await buildKernel([apiModule, resilienceModule])
  const app = Fastify({ logger: false })
  app.decorate('kernel', kernel)
  await app.register(apiRoutes)
  await app.ready()
  return { app, kernel }
}

describe('GET /api/resilience', () => {
  it('allows with resilience:read and returns the store snapshot', async () => {
    const { app } = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/resilience', headers: auth('resilience:read') })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body).toHaveProperty('entries')
    expect(body).toHaveProperty('generatedAt')
    expect(Array.isArray(body.entries)).toBe(true)
  })

  it('forbids without resilience:read', async () => {
    const { app } = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/resilience', headers: auth('resilience:manage') })
    await app.close()
    expect(res.statusCode).toBe(403)
  })
})

// ROUT-1200 criterion B2: the admin endpoint answers with the pause fields, and only the admin
// built-in role has resilience:read (viewer and operator do not — auth/roles.ts is the source).
describe('GET /api/resilience with built-in roles (ROUT-1200)', () => {
  it('admin gets 200 and the snapshot carries reason, window and origin', async () => {
    const { app, kernel } = await buildApp()
    const store = kernel.container.resolve(RESILIENCE_STORE)
    store.record(
      { level: 'connection', id: 'anthropic' },
      { category: 'rate-limit', resetAt: Date.now() + 600_000, window: 'unified-5h', origin: 'provider' },
    )

    const res = await app.inject({ method: 'GET', url: '/api/resilience', headers: builtInAuth('admin') })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.entries.find((e: any) => e.key.id === 'anthropic')).toMatchObject({
      cooldownUntil: expect.any(Number),
      reason: 'provider-limit',
      window: 'unified-5h',
      origin: 'provider',
    })
  })

  it('viewer is forbidden (403)', async () => {
    const { app } = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/resilience', headers: builtInAuth('viewer') })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('operator is forbidden (403)', async () => {
    const { app } = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/resilience', headers: builtInAuth('operator') })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('a role holding only resilience:manage is forbidden (403)', async () => {
    const { app } = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/resilience', headers: auth('resilience:manage') })
    await app.close()
    expect(res.statusCode).toBe(403)
  })
})

describe('POST /api/resilience/reset', () => {
  it('allows with resilience:manage and actually clears the store', async () => {
    const { app, kernel } = await buildApp()
    const store = kernel.container.resolve(RESILIENCE_STORE)
    store.record({ level: 'connection', id: 'openai' }, { category: 'server' })
    expect(store.snapshot().entries).toHaveLength(1)

    const res = await app.inject({
      method: 'POST', url: '/api/resilience/reset', headers: auth('resilience:manage'), payload: {},
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ ok: true })
    expect(store.snapshot().entries).toHaveLength(0)
  })

  it('writes the reset to the limits file at once: a restart right after does not bring the pause back (ROUT-1092)', async () => {
    const { app, kernel } = await buildApp()
    const store = kernel.container.resolve(RESILIENCE_STORE) as InMemoryResilienceStore
    await stopLimitsFile() // the kernel start of an earlier buildApp holds the file
    startLimitsFile(store)
    store.record({ level: 'connection', id: 'acct-1' }, { category: 'rate-limit', resetAt: Date.now() + 3_600_000, window: 'unified-7d', origin: 'provider' })
    await saveProviderLimits()
    expect(readFileSync(CONFIG_PATHS.providerLimits, 'utf-8')).toContain('acct-1')

    const res = await app.inject({
      method: 'POST', url: '/api/resilience/reset', headers: auth('resilience:manage'), payload: { level: 'connection', id: 'acct-1' },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(readFileSync(CONFIG_PATHS.providerLimits, 'utf-8')).pauses).toEqual([])
    await stopLimitsFile()
  })

  it('resets a single key when level+id are both supplied', async () => {
    const { app, kernel } = await buildApp()
    const store = kernel.container.resolve(RESILIENCE_STORE)
    store.record({ level: 'connection', id: 'openai' }, { category: 'server' })
    store.record({ level: 'connection', id: 'anthropic' }, { category: 'server' })
    expect(store.snapshot().entries).toHaveLength(2)

    const res = await app.inject({
      method: 'POST', url: '/api/resilience/reset', headers: auth('resilience:manage'),
      payload: { level: 'connection', id: 'openai' },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    const remaining = store.snapshot().entries
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.key).toEqual({ level: 'connection', id: 'anthropic' })
  })

  it('forbids without resilience:manage', async () => {
    const { app } = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/resilience/reset', headers: auth('resilience:read'), payload: {},
    })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('rejects a malformed body (invalid level enum)', async () => {
    const { app } = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/resilience/reset', headers: auth('resilience:manage'),
      payload: { level: 'not-a-real-level' },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
  })

  it('rejects a partial body with only level (no id)', async () => {
    const { app } = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/resilience/reset', headers: auth('resilience:manage'),
      payload: { level: 'connection' },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
  })

  it('rejects a partial body with only id (no level)', async () => {
    const { app } = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/resilience/reset', headers: auth('resilience:manage'),
      payload: { id: 'openai' },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
  })

  it('rejects the removed provider level with 400 (ROUT-985)', async () => {
    const { app } = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/resilience/reset', headers: auth('resilience:manage'),
      payload: { level: 'provider', id: 'openai' },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
  })
})

describe('POST /api/resilience/reset with includeModels (ROUT-1277)', () => {
  const instances = [
    { id: 'opus', connectionId: 'c1', providerId: 'anthropic-oauth', name: 'opus' },
    { id: 'sonnet', connectionId: 'c1', providerId: 'anthropic-oauth', name: 'sonnet' },
    { id: 'gpt', connectionId: 'c2', providerId: 'openai', name: 'gpt' },
  ]
  const asAdmin = () => {
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [{ ...testUser, roleId: 'admin' }]
      if (type === 'instances') return instances
      return []
    })
    return { authorization: 'Bearer valid-jwt-token' }
  }
  const family = { category: 'quota', resetAt: Date.now() + 600_000, origin: 'provider', window: 'unified-7d_opus' } as const

  it('without includeModels the model pause stays and the answer is unchanged', async () => {
    const { app, kernel } = await buildApp()
    const store = kernel.container.resolve(RESILIENCE_STORE)
    store.record({ level: 'model', id: 'opus' }, { ...family, resetAt: Date.now() + 600_000 })
    const res = await app.inject({ method: 'POST', url: '/api/resilience/reset', headers: asAdmin(), payload: { level: 'connection', id: 'c1' } })
    await app.close()
    expect(res.json()).toEqual({ ok: true })
    expect(store.isAvailable({ level: 'model', id: 'opus' })).toBe(false)
  })

  it('with includeModels closes the pauses of the models of that connection only, keeps a lockout', async () => {
    const { app, kernel } = await buildApp()
    const store = kernel.container.resolve(RESILIENCE_STORE)
    store.record({ level: 'connection', id: 'c1' }, { category: 'rate-limit', retryAfterMs: 60_000 })
    store.record({ level: 'model', id: 'opus' }, { ...family, resetAt: Date.now() + 600_000 })
    store.record({ level: 'model', id: 'sonnet' }, { ...family, resetAt: Date.now() + 600_000 })
    store.record({ level: 'model', id: 'sonnet' }, { category: 'model-not-found' })
    store.record({ level: 'model', id: 'gpt' }, { ...family, resetAt: Date.now() + 600_000 })
    const res = await app.inject({ method: 'POST', url: '/api/resilience/reset', headers: asAdmin(), payload: { level: 'connection', id: 'c1', includeModels: true } })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, modelIds: ['opus', 'sonnet'] })
    expect(store.isAvailable({ level: 'connection', id: 'c1' })).toBe(true)
    expect(store.isAvailable({ level: 'model', id: 'opus' })).toBe(true)
    expect(store.isAvailable({ level: 'model', id: 'sonnet' })).toBe(false) // lockout of another cause kept
    expect(store.snapshot().entries.find(e => e.key.id === 'sonnet')?.cooldownUntil).toBeUndefined()
    expect(store.isAvailable({ level: 'model', id: 'gpt' })).toBe(false) // other connection untouched
  })

  it('with includeModels the ended model pauses leave the limits file at once (ROUT-1092)', async () => {
    const { app, kernel } = await buildApp()
    const store = kernel.container.resolve(RESILIENCE_STORE) as InMemoryResilienceStore
    await stopLimitsFile()
    startLimitsFile(store)
    store.record({ level: 'model', id: 'opus' }, { ...family, resetAt: Date.now() + 600_000 })
    store.record({ level: 'model', id: 'gpt' }, { ...family, resetAt: Date.now() + 600_000 })
    await saveProviderLimits()
    const res = await app.inject({ method: 'POST', url: '/api/resilience/reset', headers: asAdmin(), payload: { level: 'connection', id: 'c1', includeModels: true } })
    await app.close()
    expect(res.json()).toEqual({ ok: true, modelIds: ['opus'] })
    expect(JSON.parse(readFileSync(CONFIG_PATHS.providerLimits, 'utf-8')).pauses.map((p: { id: string }) => p.id)).toEqual(['gpt'])
    await stopLimitsFile()
  })

  it('includeModels with level model or without level is 400', async () => {
    const { app } = await buildApp()
    for (const payload of [{ level: 'model', id: 'opus', includeModels: true }, { includeModels: true }]) {
      const res = await app.inject({ method: 'POST', url: '/api/resilience/reset', headers: asAdmin(), payload })
      expect(res.statusCode).toBe(400)
      expect(res.json()).toEqual({
        error: 'validation_failed',
        message: 'Invalid resilience reset body',
        fields: [{ path: 'includeModels', message: 'includeModels is only valid with level connection' }],
      })
    }
    await app.close()
  })

  it.each(['viewer', 'operator'])('%s is forbidden (403) and nothing is reset', async (role) => {
    const { app, kernel } = await buildApp()
    const store = kernel.container.resolve(RESILIENCE_STORE)
    store.record({ level: 'model', id: 'opus' }, { ...family, resetAt: Date.now() + 600_000 })
    const res = await app.inject({ method: 'POST', url: '/api/resilience/reset', headers: builtInAuth(role), payload: { level: 'connection', id: 'c1', includeModels: true } })
    await app.close()
    expect(res.statusCode).toBe(403)
    expect(store.isAvailable({ level: 'model', id: 'opus' })).toBe(false)
  })
})
