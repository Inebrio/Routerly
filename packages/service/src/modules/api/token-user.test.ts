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
import { resolveExperimentByToken } from '../experiments/resolve.js'

const mockRead = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockWrite = vi.mocked(writeConfig as (key: string, value: any) => Promise<void>)
vi.mocked(updateConfig).mockImplementation(updateConfigVia(mockRead, mockWrite) as any)
vi.mocked(verifyToken).mockReturnValue({ sub: 'u1' } as any)

let store: Record<string, any[]>
const stored = { id: 't0', token: 'sk-rt-existing', tokenSnippet: 'sk-rt-exis', createdAt: '2026-12-01T00:00:00.000Z' }

function seed(roleId = 'operator', roles: any[] = []) {
  store = {
    users: [
      { id: 'u1', email: 'u@x.io', roleId, routerIds: [] },
      { id: 'dev', email: 'dev@x.io', roleId: 'viewer', routerIds: [] },
    ],
    roles,
    routers: [{ id: 'r1', name: 'R1', tokens: [{ ...stored }], members: [], models: [] }],
    experiments: [{ id: 'e1', name: 'E1', rotation: 'sticky', variants: [{ id: 'v', routerId: 'r1' }], tokens: [{ ...stored, id: 'x0', token: 'sk-rt-exp' }], createdAt: '2026-12-01T00:00:00.000Z' }],
  }
}

beforeEach(() => {
  seed()
  mockRead.mockImplementation(async (k) => structuredClone(store[k] ?? []))
  mockWrite.mockImplementation(async (k, v) => { store[k] = structuredClone(v) })
})
afterEach(() => vi.clearAllMocks())

async function call(method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) {
  const a = Fastify()
  await a.register(apiRoutes)
  const res = await a.inject({ method, url, headers: { authorization: 'Bearer jwt' }, ...(payload !== undefined ? { payload: payload as any } : {}) })
  await a.close()
  return res
}

const ROUTER = { key: 'routers', url: '/api/routers/r1/tokens', tokenId: 't0', create: 'token:create', update: 'token:update' }
const EXPERIMENT = { key: 'experiments', url: '/api/experiments/e1/tokens', tokenId: 'x0', create: 'experiment:token:create', update: 'experiment:token:update' }
const tokens = (key: string): any[] => store[key]![0].tokens
const lastAudit = () => vi.mocked(logAudit).mock.calls.at(-1)![0]
const UNKNOWN = { error: 'user_not_found', message: 'User not found', params: {}, fields: [{ path: 'userId', message: 'unknown user' }] }

describe.each([ROUTER, EXPERIMENT])('user of a token: $url (ROUT-1359)', ({ key, url, tokenId, create, update }) => {
  it('stores the user at creation, audits it and exposes it on read', async () => {
    const res = await call('POST', url, { userId: 'dev' })
    expect(res.statusCode).toBe(200)
    expect(res.json().tokenInfo.userId).toBe('dev')
    expect(tokens(key)[1].userId).toBe('dev')
    expect(lastAudit()).toMatchObject({ action: create, details: { userId: 'dev' } })
    const read = await call('GET', url.replace('/tokens', ''))
    expect(read.json().tokens[1].userId).toBe('dev')
  })

  it.each([{}, { userId: null }])('creates an unassigned token without the field (%j)', async (body) => {
    expect((await call('POST', url, body)).statusCode).toBe(200)
    expect(tokens(key)[1]).not.toHaveProperty('userId')
  })

  it('assigns and removes the user of an existing token', async () => {
    const set = await call('PUT', `${url}/${tokenId}`, { userId: 'dev' })
    expect(set.statusCode).toBe(200)
    expect(set.json().userId).toBe('dev')
    expect(set.json().token).toBeUndefined()
    expect(tokens(key)[0].userId).toBe('dev')
    expect(lastAudit()).toMatchObject({ action: update, details: { tokenId, userId: 'dev' } })
    expect((await call('PUT', `${url}/${tokenId}`, { userId: null })).statusCode).toBe(200)
    expect(tokens(key)[0]).not.toHaveProperty('userId')
  })

  it('answers 404 user_not_found and writes nothing', async () => {
    const before = structuredClone(tokens(key))
    for (const res of [await call('POST', url, { userId: 'ghost' }), await call('PUT', `${url}/${tokenId}`, { userId: 'ghost' })]) {
      expect(res.statusCode).toBe(404)
      expect(res.json()).toEqual(UNKNOWN)
    }
    expect(tokens(key)).toEqual(before)
  })

  it('rejects an empty userId', async () => {
    expect((await call('POST', url, { userId: '' })).statusCode).toBe(400)
    expect((await call('PUT', `${url}/${tokenId}`, { userId: '' })).statusCode).toBe(400)
  })

  it('answers 403 to a role without the write permission', async () => {
    seed('viewer')
    expect((await call('POST', url, { userId: 'dev' })).statusCode).toBe(403)
    expect((await call('PUT', `${url}/${tokenId}`, { userId: 'dev' })).statusCode).toBe(403)
    expect(tokens(key)).toHaveLength(1)
    expect(tokens(key)[0]).not.toHaveProperty('userId')
  })
})

describe('user of a token: edges (ROUT-1359)', () => {
  it('a role with token:write alone assigns a router token, not an experiment one', async () => {
    seed('tw', [{ id: 'tw', name: 'Token writer', permissions: ['token:write'] }])
    expect((await call('PUT', '/api/routers/r1/tokens/t0', { userId: 'dev' })).statusCode).toBe(200)
    expect((await call('PUT', '/api/experiments/e1/tokens/x0', { userId: 'dev' })).statusCode).toBe(403)
  })

  it('a router token update without userId leaves the assignment alone', async () => {
    tokens('routers')[0].userId = 'dev'
    expect((await call('PUT', '/api/routers/r1/tokens/t0', { labels: ['a'] })).statusCode).toBe(200)
    expect(tokens('routers')[0]).toEqual({ ...stored, userId: 'dev', labels: ['a'] })
    expect(lastAudit().details).not.toHaveProperty('userId')
  })

  it('a token saved before the field is unchanged by an update of another field', async () => {
    await call('PUT', '/api/routers/r1/tokens/t0', { labels: ['a'] })
    expect(tokens('routers')[0]).toEqual({ ...stored, labels: ['a'] })
  })

  it('the experiment update needs userId, and 404s on a missing experiment or token', async () => {
    expect((await call('PUT', '/api/experiments/e1/tokens/x0', {})).statusCode).toBe(400)
    expect((await call('PUT', '/api/experiments/nope/tokens/x0', { userId: 'dev' })).statusCode).toBe(404)
    expect((await call('PUT', '/api/experiments/e1/tokens/nope', { userId: 'dev' })).statusCode).toBe(404)
  })

  it('the request token of an experiment call carries the user', async () => {
    tokens('experiments')[0].userId = 'dev'
    expect((await resolveExperimentByToken('sk-rt-exp'))?.token.userId).toBe('dev')
  })
})
