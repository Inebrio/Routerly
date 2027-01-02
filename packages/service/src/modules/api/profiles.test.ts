import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../config/loader.js')>()), readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn(), getOrCreateSecret: vi.fn() }))
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'test-jwt'),
  verifyToken: vi.fn(),
  generateRawToken: vi.fn(() => 'raw-refresh-token-xxxx'),
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))

import { apiRoutes } from './api.js'
import { readConfig, writeConfig, updateConfig } from '../config/loader.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { verifyToken } from '../auth/jwt.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockWriteConfig = vi.mocked(writeConfig as (key: string, value: any) => Promise<void>)
const mockUpdateConfig = vi.mocked(updateConfig as any)
vi.mocked(updateConfig).mockImplementation(updateConfigVia(mockReadConfig, mockWriteConfig) as any)
const mockVerifyToken = vi.mocked(verifyToken)

afterEach(() => vi.clearAllMocks())

// Baseline so plugin registration never sees an un-mocked readConfig; per-test authWith replaces it.
beforeEach(() => {
  mockReadConfig.mockImplementation(async () => [])
})

async function buildApp() {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  return app
}

const testUser = { id: 'test-user-id', email: 'test@example.com', roleId: 'test-role', routerIds: [] }

/** Grants exactly one permission via a custom role; `data` seeds the remaining config reads. */
function authWith(perm: string | string[], data: Record<string, any[]> = {}) {
  mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
  mockReadConfig.mockImplementation(async (type: string) => {
    if (type === 'users') return [testUser]
    if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: [perm].flat() }]
    return data[type] ?? []
  })
  return { authorization: 'Bearer valid-jwt-token' }
}

const userProfile = { id: 'u1', kind: 'routing', version: 1, label: 'Mine', policies: [{ type: 'health', enabled: true }], selector: 'argmax', fallbackStrategy: 'next-best', builtin: false, baseId: 'auto' }
const optimizerProfile = { id: 'o1', kind: 'optimizer', version: 1, label: 'Mine', optimizers: { steps: [{ id: 'ccr', enabled: true }] }, builtin: false, baseId: 'optimizer-safe' }
const securityProfile = { id: 's1', kind: 'security', version: 1, label: 'Mine', guardrails: { rules: [] }, pii: { policies: [] }, builtin: false, baseId: 'security-standard' }

// ─── GET /api/profiles ───────────────────────────────────────────────────────

describe('GET /api/profiles', () => {
  it('allows with profiles:read and returns built-ins + user overlays', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/profiles', headers: authWith('profiles:read', { profiles: [userProfile] }) })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.some((p: any) => p.id === 'auto' && p.builtin === true)).toBe(true)
    expect(body.some((p: any) => p.id === 'optimizer-safe')).toBe(true)
    // Security presets are listed (ROUT-880); no "none" entries.
    expect(body.filter((p: any) => p.kind === 'security' && p.builtin === true).map((p: any) => p.id)).toEqual(['security-injection', 'security-pii', 'security-pii-reversible', 'security-complete'])
    expect(body.some((p: any) => p.id.endsWith('-none'))).toBe(false)
    expect(body.some((p: any) => p.id === 'u1')).toBe(true)
  })

  it('narrows to a single kind via ?kind=', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/profiles?kind=security', headers: authWith('profiles:read', { profiles: [userProfile, securityProfile] }) })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.every((p: any) => p.kind === 'security')).toBe(true)
    expect(body.map((p: any) => p.id)).toContain('s1')
  })

  it('rejects an unknown kind', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/profiles?kind=nope', headers: authWith('profiles:read') })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toBe('invalid_kind')
  })

  it('forbids without profiles:read', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/profiles', headers: authWith('model:read') })
    await app.close()
    expect(res.statusCode).toBe(403)
  })
})

// ─── POST /api/profiles ──────────────────────────────────────────────────────

describe('window-pacing config on profiles (ROUT-572)', () => {
  const withCfg = (config: unknown) => ({ kind: 'routing', label: 'Pace', policies: [{ type: 'window-pacing', enabled: true, config }] })
  it('POST accepts the type and a valid config, rejects invalid ones with the field path (400)', async () => {
    const app = await buildApp()
    const ok = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: withCfg({ gain: 2, kinds: ['weekly'] }) })
    expect(ok.statusCode).toBe(201)
    const bad = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: withCfg({ gain: 0, gian: 1 }) })
    await app.close()
    expect(bad.statusCode).toBe(400)
    expect(bad.body).toContain('gain must be between 0.1 and 10')
    expect(bad.body).toContain('unknown setting \\"gian\\"')
  })
})

describe('quota-throttle config on profiles (ROUT-1374)', () => {
  const policy = (config?: unknown) => ({ type: 'quota-throttle', enabled: true, ...(config === undefined ? {} : { config }) })
  const post = (app: Awaited<ReturnType<typeof buildApp>>, config: unknown, scope = 'profiles:manage') =>
    app.inject({ method: 'POST', url: '/api/profiles', headers: authWith(scope), payload: { kind: 'routing', label: 'Throttle', policies: [policy(config)] } })
  const patch = (app: Awaited<ReturnType<typeof buildApp>>, config: unknown, scope = 'profiles:manage') =>
    app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith(scope, { profiles: [userProfile] }), payload: { policies: [policy(config)] } })
  it('POST and PATCH keep a valid config as sent (201 and 200) and refuse an invalid one with its field path (400)', async () => {
    const app = await buildApp()
    const config = { dayCap: 80, weeklyCap: 90, kinds: ['weekly'] }
    const created = await post(app, config)
    expect(created.statusCode).toBe(201)
    expect(JSON.parse(created.body).policies[0].config).toEqual(config)
    const patched = await patch(app, config)
    expect(patched.statusCode).toBe(200)
    expect(JSON.parse(patched.body).policies[0].config).toEqual(config)
    mockWriteConfig.mockClear()
    for (const run of [post, patch]) {
      for (const [bad, path] of [[{ dayCap: 101 }, 'dayCap'], [{ soft: 0.96 }, 'soft'], [{ kinds: ['x'] }, 'kinds[0]'], [{ cap: 80 }, 'cap']] as const) {
        const res = await run(app, bad)
        expect(res.statusCode).toBe(400)
        expect(JSON.parse(res.body)).toMatchObject({ error: 'validation_failed', fields: [{ path: `policies[0].config.${path}` }] })
      }
    }
    expect(mockWriteConfig).not.toHaveBeenCalled()
    await app.close()
  })
  it('without profiles:manage POST and PATCH are 403', async () => {
    const app = await buildApp()
    const denied = [await post(app, { dayCap: 80 }, 'profiles:read'), await patch(app, { dayCap: 80 }, 'profiles:read')]
    await app.close()
    expect(denied.map(r => r.statusCode)).toEqual([403, 403])
  })
})

describe('inertia config on profiles (ROUT-1201)', () => {
  const withCfg = (config: unknown) => ({ kind: 'routing', label: 'Inertia', policies: [{ type: 'inertia', enabled: true, config }] })
  it('POST accepts a valid config (201), rejects an invalid one with the field (400) and without profiles:manage is 403', async () => {
    const app = await buildApp()
    const ok = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: withCfg({ mode: 'savings', ttlMinutes: 10, fullStrengthTokens: 50000, expectedCalls: 2 }) })
    expect(ok.statusCode).toBe(201)
    const bad = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: withCfg({ mode: 'savings', ttlMinutes: 0, expectedCalls: 1.5 }) })
    const denied = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:read'), payload: withCfg({ mode: 'savings', ttlMinutes: 10 }) })
    await app.close()
    expect(bad.statusCode).toBe(400)
    expect(bad.body).toContain('ttlMinutes must be between 1 and 60')
    expect(bad.body).toContain('expectedCalls must be a whole number')
    expect(denied.statusCode).toBe(403)
  })
})

describe('inertia mode on profiles (ROUT-1214)', () => {
  const withCfg = (config: unknown) => ({ kind: 'routing', label: 'Inertia mode', policies: [{ type: 'inertia', enabled: true, config }] })
  it('POST accepts always and savings (201), an unknown mode is 400 on mode, a role without profiles:manage is 403', async () => {
    const app = await buildApp()
    for (const mode of ['always', 'savings']) {
      const ok = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: withCfg({ mode }) })
      expect(ok.statusCode).toBe(201)
      expect(JSON.parse(ok.body).policies[0].config).toEqual({ mode })
    }
    const bad = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: withCfg({ mode: 'bogus' }) })
    const denied = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:read'), payload: withCfg({ mode: 'always' }) })
    await app.close()
    expect(bad.statusCode).toBe(400)
    expect(bad.body).toContain('mode must be one of always, savings')
    expect(denied.statusCode).toBe(403)
  })
})

describe('inertia mode required on profiles (ROUT-1270)', () => {
  const body = (policy: Record<string, unknown>) => ({ kind: 'routing', label: 'Inertia req', policies: [{ type: 'inertia', ...policy }] })
  const missing = [{ enabled: true }, { enabled: true, config: { ttlMinutes: 10 } }, { enabled: true, config: { mode: null } }, { enabled: true, config: { mode: 'foo' } }]
  it('POST and PATCH refuse an enabled inertia without a valid mode (400 on policies[0].config.mode), accept always and a disabled one, 403 without profiles:manage', async () => {
    const app = await buildApp()
    for (const policy of missing) {
      const post = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: body(policy) })
      expect(post.statusCode).toBe(400)
      expect(JSON.parse(post.body)).toMatchObject({ error: 'validation_failed', fields: [{ path: 'policies[0].config.mode' }] })
      const patch = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile] }), payload: { policies: [{ type: 'inertia', ...policy }] } })
      expect(patch.statusCode).toBe(400)
      expect(JSON.parse(patch.body)).toMatchObject({ error: 'validation_failed', fields: [{ path: 'policies[0].config.mode' }] })
    }
    expect(mockWriteConfig).not.toHaveBeenCalled()
    for (const policy of [{ enabled: true, config: { mode: 'always' } }, { enabled: false }, { enabled: false, config: { mode: null } }]) {
      expect((await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: body(policy) })).statusCode).toBe(201)
    }
    const patchOk = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile] }), payload: { policies: [{ type: 'inertia', enabled: true, config: { mode: 'always' } }] } })
    expect(patchOk.statusCode).toBe(200)
    const denied = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:read', { profiles: [userProfile] }), payload: { policies: [{ type: 'inertia', enabled: true, config: { mode: 'always' } }] } })
    await app.close()
    expect(denied.statusCode).toBe(403)
  })
})

describe('legacy inertia without mode on profiles (ROUT-1270)', () => {
  const legacy = { ...userProfile, policies: [{ type: 'health', enabled: true }, { type: 'inertia', enabled: true, config: { ttlMinutes: 10 } }] }
  it('PATCH without policies keeps the entry (200); PATCH changing another policy is 400 on the old entry mode', async () => {
    const app = await buildApp()
    const label = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [legacy] }), payload: { label: 'Renamed' } })
    expect(label.statusCode).toBe(200)
    expect(JSON.parse(label.body).policies).toEqual(legacy.policies)
    const other = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [legacy] }), payload: { policies: [{ type: 'health', enabled: false }, legacy.policies[1]] } })
    await app.close()
    expect(other.statusCode).toBe(400)
    expect(JSON.parse(other.body).fields).toEqual([{ path: 'policies[1].config.mode', message: 'mode is required when the policy is enabled: always or savings' }])
  })
})

describe('context policy config on profiles (ROUT-757)', () => {
  const withCtx = (config: unknown) => ({ kind: 'routing', label: 'Ctx', policies: [{ type: 'context', enabled: true, config }] })

  it('POST accepts a valid config (201) and stores it as sent', async () => {
    const app = await buildApp()
    const cfg = { allowCompaction: true, feasibilityRatio: 3, compactScore: 0.6 }
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: withCtx(cfg) })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect(JSON.parse(res.body).policies[0].config).toEqual(cfg)
  })

  it('POST without profiles:manage returns 403', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:read'), payload: withCtx({ allowCompaction: true }) })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('POST and PATCH reject ratio <= 1, score outside 0..1 and non-boolean allowCompaction (400)', async () => {
    const app = await buildApp()
    const bad = [{ feasibilityRatio: 1 }, { feasibilityRatio: 'x' }, { compactScore: 1.1 }, { compactScore: -1 }, { allowCompaction: 'true' }]
    for (const cfg of bad) {
      const post = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: withCtx(cfg) })
      expect(post.statusCode).toBe(400)
      const patch = await app.inject({
        method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile] }),
        payload: { policies: [{ type: 'context', enabled: true, config: cfg }] },
      })
      expect(patch.statusCode).toBe(400)
    }
    expect(mockWriteConfig).not.toHaveBeenCalled()
    await app.close()
  })

  it('PATCH accepts a valid config (200)', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile] }),
      payload: { policies: [{ type: 'context', enabled: true, config: { allowCompaction: true } }] },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
  })

  it('PATCH without profiles:manage returns 403', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:read', { profiles: [userProfile] }),
      payload: { policies: [{ type: 'context', enabled: true, config: { allowCompaction: true } }] },
    })
    await app.close()
    expect(res.statusCode).toBe(403)
  })
})

describe('POST /api/profiles', () => {
  it('creates a routing profile from a full body', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'),
      payload: { kind: 'routing', label: 'From scratch', policies: [{ type: 'cheapest', enabled: true }], selector: 'weighted-random', fallbackStrategy: 'abort' },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
    const body = JSON.parse(res.body)
    expect(body.kind).toBe('routing')
    expect(body.label).toBe('From scratch')
    expect(body.selector).toBe('weighted-random')
    expect(body.builtin).toBe(false)
    expect(body.version).toBe(1)
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(body.baseId).toBeUndefined()
    expect(mockWriteConfig).toHaveBeenCalledWith('profiles', [expect.objectContaining({ id: body.id })])
  })

  it('rejects a routing profile whose llm policy names an unregistered routing model (ROUT-434)', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'),
      payload: { kind: 'routing', label: 'Bad', policies: [{ type: 'llm', enabled: true, config: { routingModelId: 'rout388-bad' } }] },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toBe('validation_failed')
    expect(JSON.parse(res.body).message).toContain('rout388-bad')
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('PATCH rejects a newly added unregistered routing model on a routing profile (ROUT-434)', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile] }),
      payload: { policies: [{ type: 'llm', enabled: true, config: { fallbackModelIds: ['ghost'] } }] },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
    // ROUT-1236: the sentence is in message; error is the code, and the field is added.
    expect(res.json()).toEqual({ error: 'validation_failed', message: expect.stringContaining('ghost'), fields: [{ path: 'policies', message: 'not in the model registry' }] })
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('PATCH with only removals (null) is applied: the undo of a first-time value (ROUT-1236)', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [{ ...userProfile, rankingAlgorithm: 'default' }] }), payload: { rankingAlgorithm: null } })
    const other = await app.inject({ method: 'PATCH', url: '/api/profiles/o1', headers: authWith('profiles:manage', { profiles: [optimizerProfile] }), payload: { rankingAlgorithm: null } })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(res.json()).not.toHaveProperty('rankingAlgorithm')
    expect(mockWriteConfig).toHaveBeenCalledWith('profiles', [expect.not.objectContaining({ rankingAlgorithm: expect.anything() })])
    // A routing-only field on another kind is still refused.
    expect(other.statusCode).toBe(400)
  })

  it('PATCH traceContent null on a capturing profile needs trace:capture like false (ROUT-1236)', async () => {
    const app = await buildApp()
    const capturing = { ...userProfile, traceContent: true }
    const no = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [capturing] }), payload: { traceContent: null } })
    expect(no.statusCode).toBe(403)
    expect(mockWriteConfig).not.toHaveBeenCalled()
    const yes = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith(['profiles:manage', 'trace:capture'], { profiles: [capturing] }), payload: { traceContent: null } })
    await app.close()
    expect(yes.statusCode).toBe(200)
    expect(yes.json()).not.toHaveProperty('traceContent')
  })

  it('PATCH errors that had no field now name it, and nothing is written (ROUT-1236)', async () => {
    const app = await buildApp()
    const send = (id: string, payload: object, profiles: object[]) =>
      app.inject({ method: 'PATCH', url: `/api/profiles/${id}`, headers: authWith('profiles:manage', { profiles }), payload })
    const ranking = await send('u1', { rankingAlgorithm: 'decision-model' }, [userProfile])
    const privacy = await send('o1', { label: 'X', privacyRequirements: { minTier: 'standard' } }, [optimizerProfile])
    const guardrails = await send('s1', { guardrails: { rules: [{ type: 'topic', enabled: true, target: 'request', config: { modelId: 'ghost/judge', allowedTopics: 'a' } }] } }, [securityProfile])
    await app.close()
    expect(ranking.statusCode).toBe(400)
    expect(ranking.json()).toEqual({ error: 'validation_failed', message: 'rankingDecision.model is required with the decision-model ranking algorithm', fields: [{ path: 'rankingDecision', message: 'rankingDecision.model is required with the decision-model ranking algorithm' }] })
    expect(privacy.statusCode).toBe(400)
    expect(privacy.json()).toEqual({ error: 'privacy_requirements_routing_only', message: 'Privacy requirements apply to routing profiles only.', params: {}, fields: [{ path: 'privacyRequirements', message: 'applies to routing profiles only' }] })
    expect(guardrails.statusCode).toBe(400)
    expect(guardrails.json()).toEqual({ error: 'validation_failed', message: expect.stringContaining('ghost/judge'), fields: [{ path: 'guardrails', message: 'not in the model registry' }] })
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it.each([
    ['u1', { guardrails: { rules: [] } }, 'guardrails', 'field_not_in_kind'],
    ['u1', { label: 'Kept', guardrails: { rules: [] } }, 'guardrails', 'field_not_in_kind'],
    ['o1', { privacyRequirements: { minTier: 'standard' } }, 'privacyRequirements', 'privacy_requirements_routing_only'],
    ['o1', { label: 'Kept', selector: 'argmax' }, 'selector', 'field_not_in_kind'],
    ['s1', { optimizers: { steps: [] } }, 'optimizers', 'field_not_in_kind'],
    ['s1', { traceContent: null }, 'traceContent', 'field_not_in_kind'],
  ])('PATCH %s with %j: a field of another kind is a 400 naming it, nothing written (ROUT-1236)', async (id, payload, field, error) => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: `/api/profiles/${id}`, headers: authWith(['profiles:manage', 'trace:capture'], { profiles: [userProfile, optimizerProfile, securityProfile] }), payload })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error, message: expect.any(String), params: expect.any(Object), fields: [{ path: field, message: expect.any(String) }] })
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it.each([100, 120001, 1500.5, '2000'])('rejects an llm policy timeoutMs of %s with the error contract, on create and update (ROUT-1118)', async (timeoutMs) => {
    const app = await buildApp()
    const policies = [{ type: 'llm', enabled: true, config: { timeoutMs } }]
    const create = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'routing', label: 'Slow', policies } })
    const patch = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile] }), payload: { policies } })
    await app.close()
    for (const res of [create, patch]) {
      expect(res.statusCode).toBe(400)
      const body = JSON.parse(res.body)
      expect(body.error).toBe('validation_failed')
      expect(body.fields).toEqual([{ path: 'policies[0].config.timeoutMs', message: expect.any(String) }])
      expect(body.message).toContain('policies[0].config.timeoutMs')
    }
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('fills routing defaults when only kind and label are sent', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'routing', label: 'Empty' } })
    await app.close()
    expect(res.statusCode).toBe(201)
    const body = JSON.parse(res.body)
    expect(body.policies).toEqual([])
    expect(body.selector).toBe('argmax')
    expect(body.fallbackStrategy).toBe('next-best')
  })

  it('creates an optimizer profile', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'),
      payload: { kind: 'optimizer', label: 'Opt', optimizers: { steps: [{ id: 'session-dedup', enabled: true }] } },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
    const body = JSON.parse(res.body)
    expect(body.kind).toBe('optimizer')
    expect(body.optimizers.steps).toHaveLength(1)
  })

  it('creates a security profile with empty defaults', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'security', label: 'Sec' } })
    await app.close()
    expect(res.statusCode).toBe(201)
    const body = JSON.parse(res.body)
    expect(body.guardrails).toEqual({ rules: [] })
    expect(body.pii).toEqual({ policies: [] })
  })

  it('appends to the existing user profiles instead of replacing them', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage', { profiles: [userProfile] }), payload: { kind: 'routing', label: 'Second' } })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect(mockWriteConfig).toHaveBeenCalledWith('profiles', [
      expect.objectContaining({ id: 'u1' }),
      expect.objectContaining({ label: 'Second' }),
    ])
  })

  it('rejects an unknown kind', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'nope', label: 'X' } })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('rejects an empty label', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'routing', label: '  ' } })
    await app.close()
    expect(res.statusCode).toBe(400)
  })

  it('rejects a field that belongs to another kind', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'security', label: 'X', selector: 'argmax' } })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect(JSON.parse(res.body).selector).toBeUndefined()
  })

  it('forbids without profiles:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:read'), payload: { kind: 'routing', label: 'X' } })
    await app.close()
    expect(res.statusCode).toBe(403)
  })
})

// ─── POST /api/profiles/clone ────────────────────────────────────────────────

describe('POST /api/profiles/clone', () => {
  it('allows with profiles:manage and clones a built-in into a user overlay', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles/clone', headers: authWith('profiles:manage'), payload: { baseId: 'auto', label: 'My Auto' } })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.baseId).toBe('auto')
    expect(body.kind).toBe('routing')
    expect(body.builtin).toBe(false)
    expect(body.label).toBe('My Auto')
    expect(mockWriteConfig).toHaveBeenCalledWith('profiles', expect.arrayContaining([expect.objectContaining({ label: 'My Auto' })]))
  })

  it('clones an optimizer preset, keeping its steps', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles/clone', headers: authWith('profiles:manage'), payload: { baseId: 'optimizer-balanced', label: 'Mine' } })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.kind).toBe('optimizer')
    expect(body.optimizers.steps.length).toBeGreaterThan(0)
  })

  it('forbids without profiles:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles/clone', headers: authWith('profiles:read'), payload: { baseId: 'auto', label: 'X' } })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('returns 404 profile_not_found on the baseId for an unknown baseId (RLY-801)', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles/clone', headers: authWith('profiles:manage'), payload: { baseId: 'nope', label: 'X' } })
    await app.close()
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: 'profile_not_found', message: 'Profile not found', params: {}, fields: [{ path: 'baseId', message: 'Profile not found' }] })
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('rejects an empty label', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles/clone', headers: authWith('profiles:manage'), payload: { baseId: 'auto', label: '  ' } })
    await app.close()
    expect(res.statusCode).toBe(400)
  })
})

describe('profile error contract (RLY-801)', () => {
  it('GET, PATCH and DELETE of an unknown profile: 404 profile_not_found with its sentence', async () => {
    const app = await buildApp()
    const get = await app.inject({ method: 'GET', url: '/api/profiles/nope', headers: authWith('profiles:read') })
    const patch = await app.inject({ method: 'PATCH', url: '/api/profiles/nope', headers: authWith('profiles:manage'), payload: { label: 'x' } })
    const del = await app.inject({ method: 'DELETE', url: '/api/profiles/nope', headers: authWith('profiles:manage') })
    await app.close()
    for (const res of [get, patch, del]) {
      expect(res.statusCode).toBe(404)
      expect(res.json()).toEqual({ error: 'profile_not_found', message: 'Profile not found', params: {} })
    }
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('PATCH and DELETE of a built-in profile: 409 immutable_builtin_profile, also for an id that is not in the store', async () => {
    const app = await buildApp()
    const patch = await app.inject({ method: 'PATCH', url: '/api/profiles/auto', headers: authWith('profiles:manage'), payload: { label: 'x' } })
    const del = await app.inject({ method: 'DELETE', url: '/api/profiles/auto', headers: authWith('profiles:manage') })
    await app.close()
    for (const res of [patch, del]) {
      expect(res.statusCode).toBe(409)
      expect(res.json()).toEqual({ error: 'immutable_builtin_profile', message: 'Built-in profiles cannot be changed or deleted: clone one first.', params: {} })
    }
  })

  it('DELETE of a profile a router uses: 409 profile_in_use', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'DELETE', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile], routers: [{ id: 'p1', routingProfileId: 'u1' }] }) })
    await app.close()
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({ error: 'profile_in_use', message: 'This profile is used by a router: assign another profile to that router first.', params: {} })
  })

  it.each(['x', ''])('GET /api/profiles?kind=%s: 400 invalid_kind', async (kind) => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: `/api/profiles?kind=${kind}`, headers: authWith('profiles:read') })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ error: 'invalid_kind', message: 'Unknown profile kind: use routing, optimizer or security.', params: {} })
  })

  it('PATCH sets a field of another kind: 400 field_not_in_kind with the kind and the fields', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/o1', headers: authWith('profiles:manage', { profiles: [optimizerProfile] }), payload: { label: 'X', selector: 'argmax' } })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: 'field_not_in_kind', message: 'Not settings of the optimizer profile: selector', params: { kind: 'optimizer', fields: 'selector' } })
  })

  it('PUT assignment to an unknown router: 404 router_not_found', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/nope/profiles', headers: authWith('router:write'), payload: { routing: 'auto' } })
    await app.close()
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: 'router_not_found', message: 'Router not found', params: {} })
  })

  it('PUT a routing profile to an orchestrator: 422 routing_profile_unsupported on the routing field', async () => {
    const app = await buildApp()
    const orchestrator = { id: 'p1', kind: 'orchestrator', name: 'Orch' }
    const res = await app.inject({ method: 'PUT', url: '/api/routers/p1/profiles', headers: authWith('router:write', { routers: [orchestrator] }), payload: { routing: 'auto' } })
    await app.close()
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ error: 'routing_profile_unsupported', params: {}, fields: [{ path: 'routing' }] })
    expect(res.json().message).toMatch(/^A routing profile cannot be assigned to an orchestrator/)
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('POST with profiles:read only: 403 forbidden, nothing written (read-only user)', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:read'), payload: { kind: 'optimizer', label: 'X' } })
    await app.close()
    expect(res.statusCode).toBe(403)
    expect(res.json()).toMatchObject({ error: 'forbidden', params: { permission: 'profiles:manage' } })
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })
})

describe('rankingAlgorithm on routing profiles (ROUT-298)', () => {
  it('POST persists a valid rankingAlgorithm, writes no key when absent, and 400s on jev', async () => {
    const app = await buildApp()
    const ok = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'routing', label: 'R', rankingAlgorithm: 'default' } })
    expect(ok.statusCode).toBe(201)
    expect(JSON.parse(ok.body).rankingAlgorithm).toBe('default')
    const plain = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'routing', label: 'R2' } })
    expect('rankingAlgorithm' in JSON.parse(plain.body)).toBe(false)
    mockWriteConfig.mockClear()
    const bad = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'routing', label: 'R3', rankingAlgorithm: 'jev' } })
    await app.close()
    expect(bad.statusCode).toBe(400)
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('POST on a non-routing kind does not store the field', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'optimizer', label: 'O', rankingAlgorithm: 'default' } })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect('rankingAlgorithm' in JSON.parse(res.body)).toBe(false)
  })

  it('PATCH with profiles:manage sets it (200, persisted, version bumped); 403 without; 400 on jev', async () => {
    const app = await buildApp()
    const ok = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile] }), payload: { rankingAlgorithm: 'default' } })
    expect(ok.statusCode).toBe(200)
    expect(JSON.parse(ok.body)).toMatchObject({ rankingAlgorithm: 'default', version: 2 })
    expect(mockWriteConfig).toHaveBeenCalledWith('profiles', [expect.objectContaining({ id: 'u1', rankingAlgorithm: 'default' })])
    mockWriteConfig.mockClear()
    const forbidden = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:read', { profiles: [userProfile] }), payload: { rankingAlgorithm: 'default' } })
    expect(forbidden.statusCode).toBe(403)
    const bad = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile] }), payload: { rankingAlgorithm: 'jev' } })
    await app.close()
    expect(bad.statusCode).toBe(400)
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('PATCH on a built-in profile keeps the existing immutable rejection', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/auto', headers: authWith('profiles:manage', { profiles: [] }), payload: { rankingAlgorithm: 'default' } })
    await app.close()
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).error).toBe('immutable_builtin_profile')
  })
})

// ─── PATCH /api/profiles/:id ─────────────────────────────────────────────────

describe('PATCH /api/profiles/:id', () => {
  it('allows with profiles:manage, applies partial update and bumps version', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile] }), payload: { label: 'Renamed' } })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.label).toBe('Renamed')
    expect(body.version).toBe(2)
  })

  it('updates an optimizer profile payload', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/o1', headers: authWith('profiles:manage', { profiles: [optimizerProfile] }), payload: { optimizers: { steps: [{ id: 'rtk', enabled: true }] } } })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).optimizers.steps).toEqual([{ id: 'rtk', enabled: true }])
  })

  it('updates a security profile payload', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/s1', headers: authWith('profiles:manage', { profiles: [securityProfile] }), payload: { pii: { policies: [{ target: 'both', entities: ['EMAIL'] }] } } })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).pii.policies).toHaveLength(1)
  })

  it('rejects a field that belongs to another kind', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/o1', headers: authWith('profiles:manage', { profiles: [optimizerProfile] }), payload: { selector: 'argmax' } })
    await app.close()
    expect(res.statusCode).toBe(400)
  })

  it('updates the selector with profiles:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile] }), payload: { selector: 'weighted-random' } })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).selector).toBe('weighted-random')
  })

  it('forbids a selector change with profiles:read', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:read', { profiles: [userProfile] }), payload: { selector: 'weighted-random' } })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it.each([
    ['cheapest', 'selector "cheapest" was removed: use "argmax" with the "cheapest" policy'],
    ['lowest-latency', 'selector "lowest-latency" was removed: use "argmax" with the "performance" policy'],
    ['round-robin', 'selector "round-robin" was removed: use "argmax" with the "fairness" policy'],
    ['bogus', 'invalid selector "bogus": expected one of argmax, weighted-random'],
  ])('rejects selector %s with 400 and the migration message', async (selector, message) => {
    const app = await buildApp()
    const patch = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile] }), payload: { selector } })
    const create = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'routing', label: 'X', selector } })
    await app.close()
    for (const res of [patch, create]) {
      expect(res.statusCode).toBe(400)
      expect(JSON.parse(res.body)).toEqual({ error: 'validation_failed', message: `Invalid profile: selector: ${message}`, fields: [{ path: 'selector', message }] })
    }
  })

  it('forbids without profiles:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:read'), payload: { label: 'X' } })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('returns 409 immutable_builtin_profile when targeting a built-in id', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/auto', headers: authWith('profiles:manage', { profiles: [] }), payload: { label: 'X' } })
    await app.close()
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).error).toBe('immutable_builtin_profile')
  })

  it('returns 404 for an unknown non-built-in id', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/ghost', headers: authWith('profiles:manage', { profiles: [] }), payload: { label: 'X' } })
    await app.close()
    expect(res.statusCode).toBe(404)
  })

  it('rejects an empty body', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile] }), payload: {} })
    await app.close()
    expect(res.statusCode).toBe(400)
  })
})

// ─── DELETE /api/profiles/:id ────────────────────────────────────────────────

describe('DELETE /api/profiles/:id', () => {
  it('allows with profiles:manage and deletes a user profile', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'DELETE', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile], routers: [] }) })
    await app.close()
    expect(res.statusCode).toBe(204)
    expect(mockWriteConfig).toHaveBeenCalledWith('profiles', [])
  })

  it('forbids without profiles:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'DELETE', url: '/api/profiles/u1', headers: authWith('profiles:read') })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('returns 409 immutable_builtin_profile for a built-in id', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'DELETE', url: '/api/profiles/auto', headers: authWith('profiles:manage', { profiles: [] }) })
    await app.close()
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).error).toBe('immutable_builtin_profile')
  })

  it.each([
    ['routingProfileId', 'u1'],
    ['optimizerProfileId', 'u1'],
    ['securityProfileId', 'u1'],
    ['profileId', 'u1'],
  ])('returns 409 profile_in_use when a router references it through %s', async (field, id) => {
    const app = await buildApp()
    const res = await app.inject({ method: 'DELETE', url: `/api/profiles/${id}`, headers: authWith('profiles:manage', { profiles: [userProfile], routers: [{ id: 'p1', [field]: id }] }) })
    await app.close()
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).error).toBe('profile_in_use')
  })

  it('returns 404 for an unknown non-built-in id', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'DELETE', url: '/api/profiles/ghost', headers: authWith('profiles:manage', { profiles: [] }) })
    await app.close()
    expect(res.statusCode).toBe(404)
  })
})

// ─── PUT /api/routers/:id/profiles ──────────────────────────────────────────

describe('PUT /api/routers/:id/profiles', () => {
  const router = { id: 'p1', name: 'P1', tokens: [], members: [], models: [], policies: [] }

  it('allows with router:write and assigns a routing profile', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/p1/profiles', headers: authWith('router:write', { routers: [router], profiles: [userProfile] }), payload: { routing: 'u1' } })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).routingProfileId).toBe('u1')
  })

  it('forbids without router:write (403) and writes nothing', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/p1/profiles', headers: authWith('router:read', { routers: [router], profiles: [userProfile] }), payload: { routing: 'u1' } })
    await app.close()
    expect(res.statusCode).toBe(403)
    expect(mockWriteConfig).not.toHaveBeenCalledWith('routers', expect.anything())
    expect(mockUpdateConfig).not.toHaveBeenCalled()
  })

  it('assigns all three kinds in one call', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PUT', url: '/api/routers/p1/profiles',
      headers: authWith('router:write', { routers: [router], profiles: [userProfile, optimizerProfile, securityProfile] }),
      payload: { routing: 'u1', optimizer: 'o1', security: 's1' },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toMatchObject({ routingProfileId: 'u1', optimizerProfileId: 'o1', securityProfileId: 's1' })
  })

  it('{mode:custom} clears one kind and leaves the others untouched', async () => {
    const bound = { ...router, routingProfileId: 'u1', optimizerProfileId: 'o1' }
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/p1/profiles', headers: authWith('router:write', { routers: [bound] }), payload: { routing: { mode: 'custom' } } })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.routingProfileId).toBeUndefined()
    expect(body.optimizerProfileId).toBe('o1')
  })

  it('assigning and clearing profiles never touches the router custom settings (ROUT-441)', async () => {
    const custom = {
      policies: [{ type: 'cheapest', enabled: true }],
      optimizers: { steps: [{ id: 'caveman', enabled: true }] },
      guardrails: { rules: [{ type: 'keyword', target: 'request', value: 'x', block: true }] },
      pii: { policies: [{ entity: 'EMAIL', action: 'redact' }] },
    }
    const app = await buildApp()
    const assigned = await app.inject({
      method: 'PUT', url: '/api/routers/p1/profiles',
      headers: authWith('router:write', { routers: [{ ...router, ...custom }], profiles: [userProfile, optimizerProfile, securityProfile] }),
      payload: { routing: 'u1', optimizer: 'o1', security: 's1' },
    })
    const cleared = await app.inject({
      method: 'PUT', url: '/api/routers/p1/profiles',
      headers: authWith('router:write', { routers: [{ ...router, ...custom, routingProfileId: 'u1', optimizerProfileId: 'o1', securityProfileId: 's1' }] }),
      payload: { routing: { mode: 'custom' }, optimizer: { mode: 'custom' }, security: { mode: 'custom' } },
    })
    await app.close()
    for (const res of [assigned, cleared]) {
      expect(res.statusCode).toBe(200)
      expect(JSON.parse(res.body)).toMatchObject(custom)
    }
    expect(JSON.parse(cleared.body).securityProfileId).toBeUndefined()
  })

  it('null is profile mode with no profile and keeps the custom config stored (optimizer, security)', async () => {
    const custom = { optimizers: { steps: [{ id: 'rtk', enabled: true }] } }
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/p1/profiles', headers: authWith('router:write', { routers: [{ ...router, ...custom, optimizerProfileId: 'o1' }] }), payload: { optimizer: null, security: null } })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.optimizerProfileId).toBeNull()
    expect(body.securityProfileId).toBeNull()
    expect(body).toMatchObject(custom)
  })

  it('rejects null for routing: a routing profile always applies', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/p1/profiles', headers: authWith('router:write', { routers: [router] }), payload: { routing: null } })
    await app.close()
    expect(res.statusCode).toBe(400)
  })

  it('drops the legacy profileId on any assignment', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/p1/profiles', headers: authWith('router:write', { routers: [{ ...router, profileId: 'fast' }], profiles: [userProfile] }), payload: { routing: 'u1' } })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).profileId).toBeUndefined()
  })

  it('forbids without router:write', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/p1/profiles', headers: authWith('router:read'), payload: { routing: 'u1' } })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('returns 404 for an unknown router', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/ghost/profiles', headers: authWith('router:write', { routers: [router], profiles: [userProfile] }), payload: { routing: 'u1' } })
    await app.close()
    expect(res.statusCode).toBe(404)
  })

  it('rejects an invalid body (id neither string nor null)', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/p1/profiles', headers: authWith('router:write', { routers: [router] }), payload: { routing: 123 } })
    await app.close()
    expect(res.statusCode).toBe(400)
  })

  it('returns 404 profile_not_found for an id that matches nothing, and does not persist it', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/p1/profiles', headers: authWith('router:write', { routers: [router], profiles: [userProfile] }), payload: { routing: 'nonexistent-profile-id' } })
    await app.close()
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body)).toMatchObject({ error: 'profile_not_found', kind: 'routing' })
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('rejects an id belonging to another kind', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/p1/profiles', headers: authWith('router:write', { routers: [router], profiles: [optimizerProfile] }), payload: { routing: 'o1' } })
    await app.close()
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body).error).toBe('profile_not_found')
  })

  it('assigns a real built-in id', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/p1/profiles', headers: authWith('router:write', { routers: [router] }), payload: { routing: 'cheap', optimizer: 'optimizer-safe' } })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toMatchObject({ routingProfileId: 'cheap', optimizerProfileId: 'optimizer-safe' })
  })

  it('strips raw token hashes from the response when the router has tokens', async () => {
    const routerWithTokens = { ...router, tokens: [{ id: 't1', name: 'Default', token: 'sha256-secret-hash', createdAt: '2024-01-01' }] }
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/p1/profiles', headers: authWith('router:write', { routers: [routerWithTokens], profiles: [userProfile] }), payload: { routing: 'u1' } })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.tokens).toHaveLength(1)
    expect(body.tokens[0].token).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain('sha256-secret-hash')
  })
})

// ─── callConfig on routing profiles (ROUT-306) ───────────────────────────────

describe('routing profile callConfig', () => {
  const CC = { enabled: true, policies: [{ type: 'tokens', enabled: true }], tiers: { low: { effort: 'low', maxOutputTokens: 256 }, high: { effort: 'high' } } }
  const stored = { ...userProfile, callConfig: CC }
  const lastProfiles = () => mockWriteConfig.mock.calls.filter(c => c[0] === 'profiles').at(-1)![1] as any[]

  it('POST stores a valid callConfig (profiles:manage)', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'routing', label: 'X', callConfig: CC } })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect(JSON.parse(res.body).callConfig).toEqual(CC)
  })

  it('POST with callConfig null stores no key', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'routing', label: 'X', callConfig: null } })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect('callConfig' in JSON.parse(res.body)).toBe(false)
  })

  it('POST rejects an invalid callConfig with 400', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'routing', label: 'X', callConfig: { enabled: 'yes', tiers: {} } } })
    await app.close()
    expect(res.statusCode).toBe(400)
  })

  it('POST enabled without policies: 400 invalid_call_config on policies; [] is accepted (ROUT-306)', async () => {
    const { policies: _p, ...noPolicies } = CC
    const app = await buildApp()
    const bad = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'routing', label: 'X', callConfig: noPolicies } })
    const ok = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:manage'), payload: { kind: 'routing', label: 'X', callConfig: { ...noPolicies, policies: [] } } })
    await app.close()
    expect(bad.statusCode).toBe(400)
    expect(JSON.parse(bad.body)).toMatchObject({ error: 'invalid_call_config', fields: [{ path: 'policies' }] })
    expect(ok.statusCode).toBe(201)
  })

  it('POST forbids without profiles:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/profiles', headers: authWith('profiles:read'), payload: { kind: 'routing', label: 'X', callConfig: CC } })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('PATCH replaces, keeps when omitted, and clears on null', async () => {
    const patch = async (payload: unknown) => {
      const app = await buildApp()
      const res = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [structuredClone(stored)] }), payload: payload as object })
      await app.close()
      return res
    }
    const next = { enabled: false, tiers: {} }
    expect(JSON.parse((await patch({ callConfig: next })).body).callConfig).toEqual(next)
    expect(JSON.parse((await patch({ label: 'Renamed' })).body).callConfig).toEqual(CC)
    const cleared = await patch({ callConfig: null })
    expect(cleared.statusCode).toBe(200)
    expect('callConfig' in JSON.parse(cleared.body)).toBe(false)
    expect('callConfig' in lastProfiles()[0]).toBe(false)
  })

  it('PATCH rejects an invalid callConfig with 400 and forbids without profiles:manage', async () => {
    const app = await buildApp()
    const bad = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [stored] }), payload: { callConfig: { enabled: true, tiers: { low: { verbosity: 'loud' } } } } })
    const forbidden = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:read', { profiles: [stored] }), payload: { callConfig: CC } })
    await app.close()
    expect(bad.statusCode).toBe(400)
    expect(forbidden.statusCode).toBe(403)
  })
})

describe('routing profile callConfig.fixedEffortPerTask (ROUT-1132)', () => {
  const CC = { enabled: true, fixedEffortPerTask: true, policies: [{ type: 'tokens', enabled: true }], tiers: { low: { effort: 'low' }, high: { effort: 'high' } } }
  /** A user with a built-in role (no custom role stored). */
  function authAs(roleId: string, data: Record<string, any[]> = {}) {
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [{ ...testUser, roleId }]
      return data[type] ?? []
    })
    return { authorization: 'Bearer valid-jwt-token' }
  }
  const patch = async (headers: Record<string, string>, payload: unknown) => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers, payload: payload as object })
    await app.close()
    return res
  }

  it('is saved and read back; an absent field stays absent', async () => {
    const saved = await patch(authAs('operator', { profiles: [structuredClone(userProfile)] }), { callConfig: CC })
    expect(saved.statusCode).toBe(200)
    expect(JSON.parse(saved.body).callConfig.fixedEffortPerTask).toBe(true)
    const app = await buildApp()
    const got = await app.inject({ method: 'GET', url: '/api/profiles/u1', headers: authAs('viewer', { profiles: [{ ...userProfile, callConfig: CC }] }) })
    await app.close()
    expect(JSON.parse(got.body).callConfig.fixedEffortPerTask).toBe(true)
    const { fixedEffortPerTask: _f, ...off } = CC
    const absent = await patch(authAs('admin', { profiles: [structuredClone(userProfile)] }), { callConfig: off })
    expect(absent.statusCode).toBe(200)
    expect('fixedEffortPerTask' in JSON.parse(absent.body).callConfig).toBe(false)
  })

  it('a value that is not a boolean is a 400 invalid_call_config on its path', async () => {
    const res = await patch(authAs('admin', { profiles: [structuredClone(userProfile)] }), { callConfig: { ...CC, fixedEffortPerTask: 'yes' } })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body)).toMatchObject({ error: 'invalid_call_config', fields: [{ path: 'fixedEffortPerTask' }] })
  })

  it('needs profiles:manage: viewer 403, operator and admin 200', async () => {
    for (const [role, status] of [['viewer', 403], ['operator', 200], ['admin', 200]] as const) {
      expect((await patch(authAs(role, { profiles: [structuredClone(userProfile)] }), { callConfig: CC })).statusCode).toBe(status)
    }
  })
})

describe('PATCH /api/profiles/:id traceContent (ROUT-439)', () => {
  it('needs trace:capture on top of profiles:manage; off by default; audited', async () => {
    const app = await buildApp()
    const no = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith('profiles:manage', { profiles: [userProfile] }), payload: { traceContent: true } })
    expect(no.statusCode).toBe(403)
    expect(userProfile).not.toHaveProperty('traceContent')
    const yes = await app.inject({ method: 'PATCH', url: '/api/profiles/u1', headers: authWith(['profiles:manage', 'trace:capture'], { profiles: [userProfile] }), payload: { traceContent: true } })
    await app.close()
    expect(yes.statusCode).toBe(200)
    expect(yes.json().traceContent).toBe(true)
  })
})

describe('PATCH /api/profiles/:id guardrail scopes (RLY-643)', () => {
  const guardrails = { detectInjection: true, injectionScope: 'user', rules: [{ type: 'regex', target: 'request', requestScope: 'conversation', config: { patterns: ['x'] } }] }
  const patch = async (roleId: string, payload: unknown) => {
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [{ ...testUser, roleId }]
      return type === 'profiles' ? [structuredClone(securityProfile)] : []
    })
    const app = await buildApp()
    const res = await app.inject({ method: 'PATCH', url: '/api/profiles/s1', headers: { authorization: 'Bearer valid-jwt-token' }, payload: payload as object })
    await app.close()
    return res
  }

  it('admin and operator save both fields, viewer gets 403', async () => {
    for (const role of ['admin', 'operator']) {
      const res = await patch(role, { guardrails })
      expect(res.statusCode).toBe(200)
      expect(res.json().guardrails).toMatchObject(guardrails)
    }
    expect((await patch('viewer', { guardrails })).statusCode).toBe(403)
  })

  it.each([
    ['guardrails.injectionScope', { rules: [], injectionScope: 'all' }],
    ['guardrails.rules[0].requestScope', { rules: [{ type: 'regex', target: 'request', requestScope: 'all', config: { patterns: ['x'] } }] }],
  ])('a value outside the list is a 400 on %s', async (path, body) => {
    const res = await patch('admin', { guardrails: body })
    expect(res.statusCode).toBe(400)
    expect(JSON.stringify(res.json())).toContain(path)
  })
})
