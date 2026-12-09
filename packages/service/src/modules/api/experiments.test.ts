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
vi.mocked(updateConfig).mockImplementation(updateConfigVia(mockReadConfig, mockWriteConfig) as any)
const mockVerifyToken = vi.mocked(verifyToken)

afterEach(() => vi.clearAllMocks())
beforeEach(() => { mockReadConfig.mockImplementation(async () => []) })

async function buildApp() {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  return app
}

const testUser = { id: 'test-user-id', email: 'test@example.com', roleId: 'test-role', routerIds: [] }

function authWith(perm: string, data: Record<string, any[]> = {}) {
  mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
  mockReadConfig.mockImplementation(async (type: string) => {
    if (type === 'users') return [testUser]
    if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: [perm] }]
    return data[type] ?? []
  })
  return { authorization: 'Bearer valid-jwt-token' }
}

const routers = [
  { id: 'proj-a', name: 'A', tokens: [], members: [], models: [] },
  { id: 'proj-b', name: 'B', tokens: [], members: [], models: [] },
]

function experiment(over: Record<string, any> = {}) {
  return {
    id: 'exp-1',
    name: 'Prompt A vs B',
    rotation: 'sticky',
    variants: [{ id: 'v-a', routerId: 'proj-a' }, { id: 'v-b', routerId: 'proj-b' }],
    tokens: [{ id: 'tok-1', token: 'sk-rt-secret', tokenSnippet: 'sk-rt-secr', createdAt: '2026-08-01T00:00:00.000Z' }],
    createdAt: '2026-08-01T00:00:00.000Z',
    ...over,
  }
}

/** The experiments array as it was written back, for any route that persists. */
function written(): any[] {
  const call = mockWriteConfig.mock.calls.find(c => c[0] === 'experiments')
  return call![1]
}

describe('GET /api/experiments', () => {
  it('lists experiments with experiments:read and never returns the raw token', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/experiments', headers: authWith('experiments:read', { experiments: [experiment()] }) })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body).toHaveLength(1)
    expect(body[0].tokens[0].token).toBeUndefined()
    expect(body[0].tokens[0].tokenSnippet).toBe('sk-rt-secr')
  })

  it('forbids without experiments:read', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/experiments', headers: authWith('report:read') })
    await app.close()
    expect(res.statusCode).toBe(403)
  })
})

describe('GET /api/experiments/:id', () => {
  it('returns one experiment', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/experiments/exp-1', headers: authWith('experiments:read', { experiments: [experiment()] }) })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).name).toBe('Prompt A vs B')
  })

  it('404s on an unknown id', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/experiments/nope', headers: authWith('experiments:read', { experiments: [experiment()] }) })
    await app.close()
    expect(res.statusCode).toBe(404)
  })
})

describe('GET /api/experiments/:id/metrics', () => {
  const usage = [
    { id: 'u1', timestamp: '2026-08-01T10:00:00.000Z', routerId: 'proj-a', modelId: 'm1', inputTokens: 10, outputTokens: 5, cost: 0.01, latencyMs: 100, outcome: 'success', experimentId: 'exp-1', experimentVariantId: 'v-a' },
    { id: 'u2', timestamp: '2026-08-01T10:00:01.000Z', routerId: 'proj-b', modelId: 'm1', inputTokens: 10, outputTokens: 5, cost: 0.002, latencyMs: 300, outcome: 'error', experimentId: 'exp-1', experimentVariantId: 'v-b' },
    { id: 'u3', timestamp: '2026-08-01T10:00:02.000Z', routerId: 'proj-a', modelId: 'm1', inputTokens: 10, outputTokens: 5, cost: 9, latencyMs: 100, outcome: 'success' },
  ]

  it('reports one row per variant off the usage log', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET', url: '/api/experiments/exp-1/metrics',
      headers: authWith('experiments:read', { experiments: [experiment()], usage, routers }),
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.experimentId).toBe('exp-1')
    expect(body.totalCalls).toBe(2)
    expect(body.minSamplesPerVariant).toBe(30)
    expect(body.ready).toBe(false)
    expect(body.variants).toHaveLength(2)
    expect(body.variants[0]).toMatchObject({ variantId: 'v-a', name: 'A', calls: 1, errors: 0, cost: 0.01 })
    expect(body.variants[1]).toMatchObject({ variantId: 'v-b', name: 'B', calls: 1, errors: 1, errorRate: 1 })
  })

  it('measures only the calls inside the requested window', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/api/experiments/exp-1/metrics?from=2026-08-01T10:00:00.500Z&to=2026-08-01T10:00:01.500Z',
      headers: authWith('experiments:read', { experiments: [experiment()], usage, routers }),
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.totalCalls).toBe(1)
    expect(body.variants[0]).toMatchObject({ variantId: 'v-a', calls: 0 })
    expect(body.variants[1]).toMatchObject({ variantId: 'v-b', calls: 1 })
  })

  it('reads a date-only bound as the whole day, like /api/usage does', async () => {
    // A record early in the day: a bare `to` that stopped at midnight would drop it.
    const sameDay = [{ ...usage[0]!, timestamp: '2026-08-01T00:30:00.000Z' }]
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET', url: '/api/experiments/exp-1/metrics?from=2026-08-01&to=2026-08-01',
      headers: authWith('experiments:read', { experiments: [experiment()], usage: sameDay, routers }),
    })
    await app.close()
    expect(JSON.parse(res.body).totalCalls).toBe(1)
  })

  it('exposes uncountedRecords for the calls the comparison leaves out', async () => {
    const withOverhead = [
      ...usage,
      { id: 'u4', timestamp: '2026-08-01T10:00:03.000Z', routerId: 'proj-a', modelId: 'm1', inputTokens: 1, outputTokens: 0, cost: 0, latencyMs: 10, outcome: 'success', experimentId: 'exp-1', experimentVariantId: 'v-a', requestType: 'embedding' },
      { id: 'u5', timestamp: '2026-08-01T10:00:04.000Z', routerId: 'proj-a', modelId: 'm1', inputTokens: 0, outputTokens: 0, cost: 0, latencyMs: 5, outcome: 'success', experimentId: 'exp-1', experimentVariantId: 'v-a', callType: 'routing' },
    ]
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET', url: '/api/experiments/exp-1/metrics',
      headers: authWith('experiments:read', { experiments: [experiment()], usage: withOverhead, routers }),
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.totalCalls).toBe(2)
    expect(body.uncountedRecords).toBe(2)
  })

  it('400s with invalid_window on a malformed from or to instead of emptying the window', async () => {
    const app = await buildApp()
    const headers = authWith('experiments:read', { experiments: [experiment()], usage, routers })
    const badFrom = await app.inject({ method: 'GET', url: '/api/experiments/exp-1/metrics?from=nonsense', headers })
    const badTo = await app.inject({ method: 'GET', url: '/api/experiments/exp-1/metrics?to=yesterday', headers })
    await app.close()
    expect(badFrom.statusCode).toBe(400)
    expect(badFrom.json().error).toBe('invalid_window')
    expect(badFrom.json().message).toBeTruthy()
    expect(badTo.statusCode).toBe(400)
    expect(badTo.json().error).toBe('invalid_window')
  })

  it('measures the whole history when no window is given', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET', url: '/api/experiments/exp-1/metrics?from=&to=',
      headers: authWith('experiments:read', { experiments: [experiment()], usage, routers }),
    })
    await app.close()
    expect(JSON.parse(res.body).totalCalls).toBe(2)
  })

  it('counts the calls included in a subscription per variant and in total, the cost unchanged (ROUT-1338)', async () => {
    const data = {
      experiments: [experiment()], routers,
      connections: [{ id: 'c-cp', providerId: 'github-copilot' }, { id: 'c-oai', providerId: 'openai' }],
      instances: [{ id: 'copilot', connectionId: 'c-cp' }, { id: 'gpt', connectionId: 'c-oai' }],
      usage: [
        // Copilot has no price: an answered call of variant A, and one that failed.
        { id: 's1', timestamp: '2026-08-01T10:00:00.000Z', routerId: 'proj-a', modelId: 'copilot', modelResolved: true, inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success', experimentId: 'exp-1', experimentVariantId: 'v-a' },
        { id: 's2', timestamp: '2026-08-01T10:00:01.000Z', routerId: 'proj-a', modelId: 'copilot', modelResolved: true, inputTokens: 0, outputTokens: 0, latencyMs: 100, outcome: 'error', experimentId: 'exp-1', experimentVariantId: 'v-a' },
        { id: 's3', timestamp: '2026-08-01T10:00:02.000Z', routerId: 'proj-b', modelId: 'gpt', inputTokens: 10, outputTokens: 5, cost: 0.05, priceInput: 1, priceOutput: 1, latencyMs: 100, outcome: 'success', experimentId: 'exp-1', experimentVariantId: 'v-b' },
      ],
    }
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/experiments/exp-1/metrics', headers: authWith('experiments:read', data) })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body).toMatchObject({ totalCalls: 3, subscriptionCalls: 1, subscriptionOnly: false })
    expect(body.variants[0]).toMatchObject({ variantId: 'v-a', calls: 2, subscriptionCalls: 1, subscriptionOnly: true, cost: 0 })
    expect(body.variants[1]).toMatchObject({ variantId: 'v-b', subscriptionCalls: 0, subscriptionOnly: false, cost: 0.05 })
  })

  it('404s on an unknown id', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/experiments/nope/metrics', headers: authWith('experiments:read', { experiments: [experiment()] }) })
    await app.close()
    expect(res.statusCode).toBe(404)
  })

  it('forbids without experiments:read', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/experiments/exp-1/metrics', headers: authWith('report:read', { experiments: [experiment()] }) })
    await app.close()
    expect(res.statusCode).toBe(403)
  })
})

describe('POST /api/experiments', () => {
  it('creates an experiment with its own token, returned once', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/experiments',
      headers: authWith('experiments:manage', { routers }),
      payload: { name: 'New test', rotation: 'weighted', variants: [{ routerId: 'proj-a', weight: 50 }, { routerId: 'proj-b', weight: 50 }] },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
    const body = JSON.parse(res.body)
    expect(body.token).toMatch(/^sk-rt-[0-9a-f]{64}$/)
    expect(body.tokens[0].token).toBeUndefined()
    expect(body.variants.every((v: any) => typeof v.id === 'string' && v.id.length > 0)).toBe(true)
    expect(written()[0].name).toBe('New test')
  })

  it('defaults the rotation to sticky', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/experiments',
      headers: authWith('experiments:manage', { routers }),
      payload: { name: 'Minimal' },
    })
    await app.close()
    expect(JSON.parse(res.body).rotation).toBe('sticky')
  })

  it('rejects a duplicate name', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/experiments',
      headers: authWith('experiments:manage', { routers, experiments: [experiment()] }),
      payload: { name: 'prompt a vs b' },
    })
    await app.close()
    expect(res.statusCode).toBe(409)
  })

  it('rejects a variant pointing at an unknown router', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/experiments',
      headers: authWith('experiments:manage', { routers }),
      payload: { name: 'Bad', variants: [{ routerId: 'ghost' }] },
    })
    await app.close()
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body)).toEqual({ error: 'router_not_found', routerIds: ['ghost'] })
  })

  it('rejects an empty name', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/experiments',
      headers: authWith('experiments:manage', { routers }),
      payload: { name: '  ' },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
  })

  it('400 names the full field path and rejects a negative weight', async () => {
    const app = await buildApp()
    const call = (payload: Record<string, unknown>) => app.inject({
      method: 'POST', url: '/api/experiments',
      headers: authWith('experiments:manage', { routers }), payload,
    })
    const judge = await call({ name: 'J', judge: { enabled: true, modelId: 'm', criteria: [], sampleRate: 2 } })
    const weight = await call({ name: 'W', variants: [{ routerId: 'r', weight: -1 }] })
    await app.close()
    expect(judge.statusCode).toBe(400)
    expect(judge.json().error).toContain('judge.sampleRate')
    expect(weight.statusCode).toBe(400)
    expect(weight.json().error).toContain('variants.0.weight')
  })

  it('forbids without experiments:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/experiments',
      headers: authWith('experiments:read', { routers }),
      payload: { name: 'Nope' },
    })
    await app.close()
    expect(res.statusCode).toBe(403)
  })
})

describe('PATCH /api/experiments/:id', () => {
  it('edits every field, at any point in the experiment life', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/experiments/exp-1',
      headers: authWith('experiments:manage', { routers, experiments: [experiment()] }),
      payload: { rotation: 'round-robin', variants: [{ routerId: 'proj-a' }] },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).rotation).toBe('round-robin')
    expect(written()[0].variants).toHaveLength(1)
  })

  it('renames an experiment', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/experiments/exp-1',
      headers: authWith('experiments:manage', { routers, experiments: [experiment()] }),
      payload: { name: 'Renamed' },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).name).toBe('Renamed')
  })

  it('rejects an empty body and an unknown id', async () => {
    const app = await buildApp()
    const headers = authWith('experiments:manage', { routers, experiments: [experiment()] })
    const empty = await app.inject({ method: 'PATCH', url: '/api/experiments/exp-1', headers, payload: {} })
    const missing = await app.inject({ method: 'PATCH', url: '/api/experiments/ghost', headers, payload: { name: 'x' } })
    await app.close()
    expect(empty.statusCode).toBe(400)
    expect(missing.statusCode).toBe(404)
  })

  it('rejects a variant pointing at an unknown router', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/experiments/exp-1',
      headers: authWith('experiments:manage', { routers, experiments: [experiment()] }),
      payload: { variants: [{ routerId: 'ghost' }] },
    })
    await app.close()
    expect(res.statusCode).toBe(404)
  })
})

describe('experiment tokens', () => {
  it('issues an extra token, shown once', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/experiments/exp-1/tokens',
      headers: authWith('experiments:manage', { experiments: [experiment()] }),
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.token).toMatch(/^sk-rt-[0-9a-f]{64}$/)
    expect(body.tokenInfo.token).toBeUndefined()
    expect(written()[0].tokens).toHaveLength(2)
  })

  it('revokes a token', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'DELETE', url: '/api/experiments/exp-1/tokens/tok-1',
      headers: authWith('experiments:manage', { experiments: [experiment()] }),
    })
    await app.close()
    expect(res.statusCode).toBe(204)
    expect(written()[0].tokens).toHaveLength(0)
  })

  it('404s on an unknown token and an unknown experiment', async () => {
    const app = await buildApp()
    const headers = authWith('experiments:manage', { experiments: [experiment()] })
    const token = await app.inject({ method: 'DELETE', url: '/api/experiments/exp-1/tokens/ghost', headers })
    const exp = await app.inject({ method: 'POST', url: '/api/experiments/ghost/tokens', headers })
    await app.close()
    expect(token.statusCode).toBe(404)
    expect(exp.statusCode).toBe(404)
  })
})

describe('DELETE /api/experiments/:id', () => {
  it('deletes an experiment', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'DELETE', url: '/api/experiments/exp-1',
      headers: authWith('experiments:manage', { experiments: [experiment()] }),
    })
    await app.close()
    expect(res.statusCode).toBe(204)
    expect(written()).toHaveLength(0)
  })

  it('forbids without experiments:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'DELETE', url: '/api/experiments/exp-1',
      headers: authWith('experiments:read', { experiments: [experiment()] }),
    })
    await app.close()
    expect(res.statusCode).toBe(403)
  })
})
