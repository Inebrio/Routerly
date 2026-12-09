import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../config/loader.js')>()), readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn(), getOrCreateSecret: vi.fn() }))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'test-jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw-refresh-token-xxxx') }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))

import { apiRoutes } from './api.js'
import { readConfig, writeConfig, updateConfig } from '../config/loader.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { verifyToken } from '../auth/jwt.js'
import { logAudit } from '../audit/logger.js'
import { resolveRouterByToken } from '../auth/auth.js'
import { resolveExperimentByToken } from '../experiments/resolve.js'
import { diffConfig, ROUTER_CHANGE_FIELDS } from '../audit/config-changes.js'
import { API_ERROR_CODES } from '@routerly/shared'

const mockRead = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockWrite = vi.mocked(writeConfig as (key: string, value: any) => Promise<void>)
vi.mocked(updateConfig).mockImplementation(updateConfigVia(mockRead, mockWrite) as any)
vi.mocked(verifyToken).mockReturnValue({ sub: 'u1' } as any)

/** Manual value used across the tests: strong, 44 chars after the prefix. */
const MANUAL = 'sk-rt-Q7vK2mX9pL4wR8tZ1nB6cJ3hF5gD0sA_yE-uT9oWr2'

let store: Record<string, any[]>
const logs: string[] = []

function seed(roleId = 'operator', roles: any[] = []) {
  store = {
    users: [{ id: 'u1', email: 'u@x.io', roleId, routerIds: [] }],
    roles,
    routers: [{ id: 'r1', name: 'R1', tokens: [], members: [], models: [] }, { id: 'r2', name: 'R2', tokens: [], members: [], models: [] }],
    experiments: [{ id: 'e1', name: 'E1', rotation: 'sticky', variants: [{ id: 'v', routerId: 'r1' }], tokens: [], createdAt: '2026-12-01T00:00:00.000Z' }],
  }
}

beforeEach(() => {
  seed()
  logs.length = 0
  mockRead.mockImplementation(async (k) => structuredClone(store[k] ?? []))
  // The pause widens the read->write window, so a missing lock shows up as two 200s.
  mockWrite.mockImplementation(async (k, v) => { await new Promise(r => setTimeout(r, 5)); store[k] = structuredClone(v) })
})
afterEach(() => vi.clearAllMocks())

async function app() {
  const a = Fastify({ logger: { level: 'trace', stream: { write: (s: string) => { logs.push(s) } } } })
  await a.register(apiRoutes)
  await a.ready()
  return a
}
const headers = { authorization: 'Bearer jwt', 'content-type': 'application/json' }
const post = (a: Awaited<ReturnType<typeof app>>, url: string, payload: unknown = {}) => a.inject({ method: 'POST', url, headers, payload: payload as any })
const ROUTER = '/api/routers/r1/tokens'
const EXPERIMENT = '/api/experiments/e1/tokens'

describe('manual router and experiment tokens (ROUT-1313)', () => {
  it.each([ROUTER, EXPERIMENT])('%s: a valid manual value is saved, returned once, audited as manual and authenticates', async (url) => {
    const a = await app()
    const res = await post(a, url, { token: `  ${MANUAL}  ` })
    expect(res.statusCode).toBe(200)
    expect(res.json().token).toBe(MANUAL)
    expect(res.json().tokenInfo.token).toBeUndefined()
    expect(res.json().tokenInfo.tokenSnippet).toBe(MANUAL.slice(0, 10))
    expect(vi.mocked(logAudit).mock.calls.at(-1)![0].details).toMatchObject({ source: 'manual' })
    if (url === ROUTER) expect((await resolveRouterByToken(MANUAL))?.router.id).toBe('r1')
    else expect((await resolveExperimentByToken(MANUAL))?.experiment.id).toBe('e1')
    // Read back: the list never carries the value.
    const list = await a.inject({ method: 'GET', url: url === ROUTER ? '/api/routers/r1' : '/api/experiments/e1', headers })
    expect(list.body).not.toContain(MANUAL)
    await a.close()
  })

  it.each([ROUTER, EXPERIMENT])('%s: without a value the token is generated as before, audited as generated', async (url) => {
    const a = await app()
    const res = await post(a, url, url === ROUTER ? {} : undefined)
    await a.close()
    expect(res.statusCode).toBe(200)
    expect(res.json().token).toMatch(/^sk-rt-[0-9a-f]{64}$/)
    expect(vi.mocked(logAudit).mock.calls.at(-1)![0].details).toMatchObject({ source: 'generated' })
  })

  const cases: [string, string][] = [
    [`${MANUAL}!`, 'token_invalid_chars'],
    ['Q7vK2mX9pL4wR8tZ1nB6cJ3hF5gD0sA_yE-uT9oWr2Q7vK', 'token_prefix_required'],
    ['sk-rt-mcp-Q7vK2mX9pL4wR8tZ1nB6cJ3hF5gD0sA_yE-uT9oW', 'token_prefix_reserved'],
    ['sk-rt-Q7vK2mX9pL4wR8tZ1nB6cJ3h', 'token_too_short'],
    [`sk-rt-${'Q7vK2mX9pL4wR8tZ1nB6cJ3hF5gD0sA_yE-uT9oW'.repeat(4)}`, 'token_too_long'],
    [`sk-rt-${'ab'.repeat(20)}`, 'token_weak'],
  ]
  it.each([ROUTER, EXPERIMENT])('%s: each broken rule is a 400 with its own code, on fields token, without the value', async (url) => {
    const a = await app()
    for (const [value, code] of cases) {
      const res = await post(a, url, { token: value })
      expect(res.statusCode, code).toBe(400)
      const body = res.json()
      expect(body).toMatchObject({ error: code, fields: [{ path: 'token' }] })
      expect(API_ERROR_CODES).toContain(code)
      expect(body.message.length).toBeGreaterThan(10)
      expect(res.body).not.toContain(value)
    }
    const wrongType = await post(a, url, { token: 42 })
    expect(wrongType.statusCode).toBe(400)
    expect(wrongType.json()).toMatchObject({ error: 'validation_failed', fields: [{ path: 'token' }] })
    await a.close()
    expect(mockWrite).not.toHaveBeenCalled()
  })

  it('a value already held by a router or an experiment is a 409 token_taken on both routes, naming no owner', async () => {
    const a = await app()
    expect((await post(a, ROUTER, { token: MANUAL })).statusCode).toBe(200)
    const pairs = [
      await post(a, '/api/routers/r2/tokens', { token: MANUAL }), // router -> router
      await post(a, ROUTER, { token: MANUAL }), // same router
      await post(a, EXPERIMENT, { token: MANUAL }), // router -> experiment
    ]
    const OTHER = 'sk-rt-Zp8Lq3Wn7Rt2Yx9Vb4Mc6Kd1Hf5Gj0Sa_Ue-Io7Pw'
    expect((await post(a, EXPERIMENT, { token: OTHER })).statusCode).toBe(200)
    pairs.push(await post(a, '/api/routers/r2/tokens', { token: OTHER })) // experiment -> router
    await a.close()
    for (const res of pairs) {
      expect(res.statusCode).toBe(409)
      expect(res.json()).toMatchObject({ error: 'token_taken', fields: [{ path: 'token' }] })
      for (const leak of [MANUAL, OTHER, 'r1', 'R1', 'e1', 'E1']) expect(res.json().message).not.toContain(leak)
    }
  })

  it('the value of a revoked token is accepted again', async () => {
    const a = await app()
    const created = await post(a, ROUTER, { token: MANUAL })
    const del = await a.inject({ method: 'DELETE', url: `/api/routers/r1/tokens/${created.json().tokenInfo.id}`, headers: { authorization: headers.authorization } })
    expect(del.statusCode).toBeLessThan(300)
    expect((await post(a, EXPERIMENT, { token: MANUAL })).statusCode).toBe(200)
    await a.close()
  })

  it.each([[ROUTER, EXPERIMENT], [ROUTER, '/api/routers/r2/tokens'], [EXPERIMENT, ROUTER]])('concurrent creations of one value (%s, %s): exactly one 200 and one 409', async (u1, u2) => {
    const a = await app()
    const [x, y] = await Promise.all([post(a, u1, { token: MANUAL }), post(a, u2, { token: MANUAL })])
    await a.close()
    expect([x.statusCode, y.statusCode].sort()).toEqual([200, 409])
    const held = [...store.routers!.flatMap(r => r.tokens), ...store.experiments!.flatMap(e => e.tokens)].filter(t => t.token === MANUAL)
    expect(held).toHaveLength(1)
  })

  it('the value never reaches logs, audit, change history or error answers', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}))
    const a = await app()
    const bodies: string[] = []
    bodies.push((await post(a, ROUTER, { token: MANUAL })).body.replace(MANUAL, '<returned once>'))
    bodies.push((await post(a, EXPERIMENT, { token: MANUAL })).body)
    bodies.push((await post(a, ROUTER, { token: `${MANUAL}!` })).body)
    await a.close()
    const consoleOut = spies.flatMap(s => s.mock.calls.flat().map(String)).join('\n')
    spies.forEach(s => s.mockRestore())
    expect(logs.join('\n')).not.toContain(MANUAL)
    expect(consoleOut).not.toContain(MANUAL)
    expect(JSON.stringify(vi.mocked(logAudit).mock.calls)).not.toContain(MANUAL)
    expect(bodies.join('\n')).not.toContain(MANUAL)
    // Change history: a later router edit diffs fields, and tokens is excluded.
    const before = store.routers![0]
    expect(JSON.stringify(diffConfig({ ...before, tokens: [] }, before, ROUTER_CHANGE_FIELDS))).not.toContain(MANUAL)
  })
})

describe('manual token permissions', () => {
  const tokenWriter = [{ id: 'tw', name: 'Token writer', permissions: ['token:write'] }]
  const routerWriter = [{ id: 'rw', name: 'Router writer', permissions: ['router:write'] }]
  it.each([
    ['operator', [], ROUTER, 200], ['tw', tokenWriter, ROUTER, 200], ['rw', routerWriter, ROUTER, 200], ['viewer', [], ROUTER, 403],
    ['operator', [], EXPERIMENT, 200], ['admin', [], EXPERIMENT, 200], ['viewer', [], EXPERIMENT, 403], ['rw', routerWriter, EXPERIMENT, 403],
  ] as const)('role %s on %s answers %i', async (roleId, roles, url, status) => {
    seed(roleId, [...roles])
    const a = await app()
    const res = await post(a, url, { token: MANUAL })
    await a.close()
    expect(res.statusCode).toBe(status)
    if (status === 403) expect(mockWrite).not.toHaveBeenCalled()
  })
})

describe('a token value in other bodies is ignored (ROUT-1026)', () => {
  const STORED = { id: 'tk1', token: 'sk-rt-stored-value-0000000000000000000000', tokenSnippet: 'sk-rt-stor', createdAt: '2026-12-01T00:00:00.000Z' }
  const values = (k: 'routers' | 'experiments') => store[k]!.flatMap((e: any) => (e.tokens ?? []).map((t: any) => t.token))

  it('POST /api/routers and POST /api/experiments generate the first token, never take `token` or `tokens`', async () => {
    const a = await app()
    const r = await post(a, '/api/routers', { name: 'R3', models: [], token: MANUAL, tokens: [{ id: 'x', token: MANUAL }] })
    const e = await post(a, '/api/experiments', { name: 'E2', variants: [{ routerId: 'r1' }], token: MANUAL, tokens: [{ id: 'x', token: MANUAL }] })
    await a.close()
    expect(r.statusCode).toBe(201)
    expect(e.statusCode).toBe(201)
    expect([...values('routers'), ...values('experiments')]).not.toContain(MANUAL)
    expect(r.json().token).toMatch(/^sk-rt-[0-9a-f]{64}$/)
    expect(e.json().token).toMatch(/^sk-rt-[0-9a-f]{64}$/)
  })

  it('PUT /api/routers/:id/tokens/:tokenId keeps the stored value', async () => {
    store.routers![0].tokens = [STORED]
    const a = await app()
    const res = await a.inject({ method: 'PUT', url: '/api/routers/r1/tokens/tk1', headers, payload: { labels: ['x'], token: MANUAL } })
    await a.close()
    expect(res.statusCode).toBe(200)
    expect(store.routers![0].tokens).toEqual([{ ...STORED, labels: ['x'] }])
  })

  it('PUT /api/routers/:id and PATCH /api/experiments/:id keep the stored tokens', async () => {
    store.routers![0].tokens = [STORED]
    store.experiments![0].tokens = [{ ...STORED, id: 'te1', token: 'sk-rt-other-stored-0000000000000000000000' }]
    const a = await app()
    const r = await a.inject({ method: 'PUT', url: '/api/routers/r1', headers, payload: { name: 'R1b', tokens: [{ id: 'x', token: MANUAL }] } })
    const e = await a.inject({ method: 'PATCH', url: '/api/experiments/e1', headers, payload: { name: 'E1b', tokens: [{ id: 'x', token: MANUAL }] } })
    await a.close()
    expect(r.statusCode).toBe(200)
    expect(e.statusCode).toBe(200)
    expect(store.routers![0].tokens).toEqual([STORED])
    expect([store.routers![0].name, store.experiments![0].name]).toEqual(['R1b', 'E1b'])
    expect(values('experiments')).toEqual(['sk-rt-other-stored-0000000000000000000000'])
  })
})
