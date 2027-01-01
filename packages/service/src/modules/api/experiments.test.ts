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
    expect(res.json()).toMatchObject({ error: 'experiment_name_taken', message: 'An experiment named "prompt a vs b" already exists', params: { name: 'prompt a vs b' }, fields: [{ path: 'name' }] })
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
    expect(JSON.parse(res.body)).toMatchObject({ error: 'router_not_found', reason: 'router_id_not_found', params: { id: 'ghost' }, routerIds: ['ghost'] })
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
    expect(judge.json()).toMatchObject({ error: 'validation_failed', fields: [{ path: 'judge.sampleRate' }] })
    expect(judge.json().message).toContain('judge.sampleRate')
    expect(weight.statusCode).toBe(400)
    expect(weight.json()).toMatchObject({ error: 'validation_failed', fields: [{ path: 'variants.0.weight' }] })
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

describe('POST /api/experiments/:id/clone (ROUT-1307)', () => {
  const judge = { enabled: false, modelId: 'prov/judge', criteria: ['clear'], sampleRate: 0.5 }
  const source = (over: Record<string, any> = {}) => experiment({
    description: 'about', rotation: 'weighted', stickyKey: 'client',
    variants: [{ id: 'v-a', routerId: 'proj-a', name: 'A', weight: 3 }, { id: 'v-b', routerId: 'proj-b', weight: 1 }],
    judge, minSamplesPerVariant: 40, judgeScores: { 'v-a': { n: 2 } },
    ...over,
  })
  const clone = async (perm: string, body: unknown, data: Record<string, any[]> = { routers, experiments: [source()] }, id = 'exp-1') => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: `/api/experiments/${id}/clone`, headers: authWith(perm, data), payload: body as object })
    await app.close()
    return res
  }

  it('201: a copy with new id, name, token and variant ids, the settings kept, no verdicts, the source untouched', async () => {
    const res = await clone('experiments:manage', {})
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.id).not.toBe('exp-1')
    expect(body.name).toBe('Prompt A vs B copy')
    expect(body.token).toMatch(/^sk-rt-/)
    expect(body.token).not.toBe('sk-rt-secret')
    expect(body.tokens).toHaveLength(1)
    expect(body.tokens[0].token).toBeUndefined()
    expect(body).toMatchObject({ description: 'about', rotation: 'weighted', stickyKey: 'client', minSamplesPerVariant: 40, judge })
    expect(body.variants.map((v: any) => [v.routerId, v.name, v.weight])).toEqual([['proj-a', 'A', 3], ['proj-b', undefined, 1]])
    expect(body.variants.every((v: any) => v.id !== 'v-a' && v.id !== 'v-b')).toBe(true)
    expect(body.variants[0].id).not.toBe(body.variants[1].id)
    expect(body.judgeScores).toBeUndefined()
    expect(body.createdAt).not.toBe('2026-08-01T00:00:00.000Z')
    const list = written()
    expect(list).toHaveLength(2)
    expect(list[0]).toEqual(source())
    expect(list[1].tokens[0].token).toBe(body.token)
  })

  it('names: default numbers up when taken, explicit one is used, explicit taken is 409 in the error contract', async () => {
    const taken = [source(), experiment({ id: 'e2', name: 'prompt a vs b copy' })]
    expect((await clone('experiments:manage', {}, { routers, experiments: taken })).json().name).toBe('Prompt A vs B copy 2')
    expect((await clone('experiments:manage', { name: '  Mine ' })).json().name).toBe('Mine')
    const dup = await clone('experiments:manage', { name: 'PROMPT a vs b' })
    expect(dup.statusCode).toBe(409)
    expect(dup.json()).toMatchObject({ error: 'experiment_name_taken', fields: [{ path: 'name' }] })
  })

  it('issueToken false: no token, none returned', async () => {
    const res = await clone('experiments:manage', { issueToken: false })
    expect(res.statusCode).toBe(201)
    expect(res.json().token).toBeUndefined()
    expect(res.json().tokens).toEqual([])
  })

  it('keeps what is off off: no judge and no optional field appear', async () => {
    const bare = experiment()
    const res = await clone('experiments:manage', {}, { routers, experiments: [bare] })
    expect(Object.keys(res.json()).sort()).toEqual(['createdAt', 'id', 'name', 'rotation', 'token', 'tokens', 'variants'])
  })

  it('404 experiment_not_found, 400 validation_failed on name, 404 router_not_found with routerIds', async () => {
    const gone = await clone('experiments:manage', {}, { routers, experiments: [source()] }, 'ghost')
    expect(gone.statusCode).toBe(404)
    expect(gone.json().error).toBe('experiment_not_found')
    const bad = await clone('experiments:manage', { name: '   ' })
    expect(bad.statusCode).toBe(400)
    expect(bad.json()).toMatchObject({ error: 'validation_failed', fields: [{ path: 'name' }] })
    const noRouter = await clone('experiments:manage', {}, { routers: [routers[0]!], experiments: [source()] })
    expect(noRouter.statusCode).toBe(404)
    expect(noRouter.json()).toMatchObject({ error: 'router_not_found', routerIds: ['proj-b'] })
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('400 model_not_selectable when the judge model cannot be chosen any more', async () => {
    const res = await clone('experiments:manage', {}, { routers, experiments: [source({ judge: { ...judge, modelId: 'on/dis' } })], connections: [{ id: 'on', label: 'Live', providerId: 'openai', credentials: {}, enabled: true }], instances: [{ id: 'on/dis', connectionId: 'on', upstreamModelId: 'dis', contextWindow: 1000, enabled: false }] })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('model_not_selectable')
  })

  it('403 without experiments:manage (read-only role), nothing written', async () => {
    const res = await clone('experiments:read', {})
    expect(res.statusCode).toBe(403)
    expect(mockWriteConfig).not.toHaveBeenCalled()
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

// RLY-765: every refusal says what is missing, with the code of the catalog.
describe('experiment errors in the catalog', () => {
  it.each([
    ['GET', '/api/experiments/ghost', undefined, 'experiment_not_found'],
    ['GET', '/api/experiments/ghost/metrics', undefined, 'experiment_not_found'],
    ['PATCH', '/api/experiments/ghost', { name: 'x' }, 'experiment_not_found'],
    ['DELETE', '/api/experiments/ghost', undefined, 'experiment_not_found'],
    ['POST', '/api/experiments/ghost/tokens', {}, 'experiment_not_found'],
    ['PUT', '/api/experiments/exp-1/tokens/ghost', { userId: null }, 'token_not_found'],
    ['DELETE', '/api/experiments/exp-1/tokens/ghost', undefined, 'token_not_found'],
  ] as const)('%s %s is 404 with its code, sentence and params', async (method, url, payload, code) => {
    const app = await buildApp()
    const res = await app.inject({
      method, url, headers: authWith(method === 'GET' ? 'experiments:read' : 'experiments:manage', { experiments: [experiment()] }),
      ...(payload ? { payload } : {}),
    })
    await app.close()
    expect(res.statusCode).toBe(404)
    expect(res.json()).toMatchObject({ error: code, params: {} })
    expect(res.json().message).toContain('not found')
  })

  it('a token typed too short is 400 token_too_short with its sentence and params', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/experiments/exp-1/tokens', headers: authWith('experiments:manage', { experiments: [experiment()] }),
      payload: { token: 'sk-rt-short' },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({
      error: 'token_too_short', params: { min: 32, prefix: 'sk-rt-' },
      message: 'Too short: at least 32 characters are needed after "sk-rt-".', fields: [{ path: 'token' }],
    })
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
