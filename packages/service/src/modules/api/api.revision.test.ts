import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

// Real file system on purpose (ROUT-1227 AC1): the 409 is decided inside the real updateConfig lock.
// vi.hoisted: the env must be set before the loader module reads it at import time.
const home = vi.hoisted(() => {
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'rev-'))
  process.env['ROUTERLY_HOME'] = dir
  return dir as string
})
vi.mock('../auth/jwt.js', () => ({ createSessionToken: () => 'jwt', verifyToken: () => ({ sub: 'u1' }), generateRawToken: () => 'raw' }))
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }))
vi.mock('../update-checker/update-checker.js', () => ({
  updateChecker: { getLastResult: vi.fn(() => null), check: vi.fn(), getAvailableReleases: vi.fn(() => []), updateChannel: vi.fn() },
}))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(), compare: vi.fn() } }))

import Fastify from 'fastify'
import { apiRoutes } from './api.js'
import { canonicalJson, routerRevision, tokenRevision, memberRevision } from './revision.js'

const h = { authorization: 'Bearer x' }
const cfg = (n: string) => join(home, 'config', `${n}.json`)
const read = (n: string) => JSON.parse(readFileSync(cfg(n), 'utf8'))
const write = (n: string, v: unknown) => writeFileSync(cfg(n), JSON.stringify(v), { mode: 0o600 }) // 0600: the permission guard blocks writes on looser secret files
const baseRouter = () => ({
  id: 'r1', slug: 'r1', name: 'r1', models: [], timeoutMs: 1000,
  tokens: [{ id: 't1', token: 'secret-value', tokenSnippet: 'secret-val', createdAt: '2026-01-01T00:00:00.000Z', labels: ['a'] }],
  members: [{ userId: 'u2', role: 'viewer', origin: 'assigned' }],
  playgroundPresets: [],
})
let app: Awaited<ReturnType<typeof build>>
async function build() {
  const a = Fastify({ logger: false })
  await a.register(apiRoutes)
  await a.ready()
  return a
}
const setRole = (permissions: string[]) => write('roles', [{ id: 'role', name: 'role', permissions }])
const call = (method: 'PUT' | 'PATCH' | 'POST' | 'GET', url: string, payload?: unknown) => app.inject({ method, url, headers: h, ...(payload !== undefined ? { payload: payload as object } : {}) })
const getRouter = async () => { const r = await call('GET', '/api/routers/r1'); if (r.statusCode !== 200) console.log('DBG', r.statusCode, r.body); return r.json() }

beforeAll(async () => {
  mkdirSync(join(home, 'config'), { recursive: true, mode: 0o700 })
  mkdirSync(join(home, 'data'), { recursive: true })
  write('users', [{ id: 'u1', email: 'u1@x', roleId: 'role', routerIds: [] }, { id: 'u2', email: 'u2@x', roleId: 'role', routerIds: [] }])
  setRole(['router:read', 'router:write', 'token:write'])
  write('routers', [baseRouter()])
  app = await build()
})
afterAll(async () => { await app.close(); rmSync(home, { recursive: true, force: true }) })

describe('revision helpers', () => {
  it('canonicalJson sorts keys recursively and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [{ y: 1, x: undefined }], c: 2 } })).toBe('{"a":{"c":2,"d":[{"y":1}]},"b":1}')
  })
  it('is 16 hex chars and ignores key order', () => {
    const r = routerRevision({ ...baseRouter(), name: 'x' } as never)
    expect(r).toMatch(/^[0-9a-f]{16}$/)
    expect(routerRevision({ name: 'x', timeoutMs: 1000, models: [], slug: 'r1', id: 'r1', tokens: [], members: [] } as never)).toBe(r)
  })
  it('token revision ignores lastUsedAt and the secret', () => {
    const t = baseRouter().tokens[0]!
    expect(tokenRevision({ ...t, lastUsedAt: 'now', token: 'other' })).toBe(tokenRevision(t))
    expect(memberRevision({ userId: 'u', role: 'viewer' })).not.toBe(memberRevision({ userId: 'u', role: 'admin' }))
  })
})

describe('revision on the API (ROUT-1227)', () => {
  it('AC1: two parallel PUTs with the same revision: one 200, one 409 with the current revision, first write kept', async () => {
    write('routers', [baseRouter()])
    const rev = (await getRouter()).revision as string
    const [a, b] = await Promise.all([
      call('PUT', '/api/routers/r1', { name: 'first', revision: rev }),
      call('PUT', '/api/routers/r1', { name: 'second', revision: rev }),
    ])
    const codes = [a.statusCode, b.statusCode].sort()
    expect(codes).toEqual([200, 409])
    const winner = a.statusCode === 200 ? a : b
    const loser = a.statusCode === 200 ? b : a
    expect(loser.json()).toMatchObject({ error: 'revision_conflict', fields: [{ path: 'revision' }], revision: winner.json().revision })
    const stored = read('routers')[0]
    expect(stored.name).toBe(winner.json().name)
    expect(stored).not.toHaveProperty('revision')
  })

  it('AC2: writes without revision work as before', async () => {
    write('routers', [baseRouter()])
    expect((await call('PUT', '/api/routers/r1', { name: 'n1' })).statusCode).toBe(200)
    expect((await call('PATCH', '/api/routers/r1/guardrails', { pii: { policies: [] } })).statusCode).toBe(200)
    expect((await call('PUT', '/api/routers/r1/profiles', { security: null })).statusCode).toBe(200)
    expect((await call('PUT', '/api/routers/r1/tokens/t1', { labels: ['b'] })).statusCode).toBe(200)
    expect((await call('PUT', '/api/routers/r1/members/u2', { role: 'editor' })).statusCode).toBe(200)
  })

  it('AC3: router revision is stable for token use, token/member/preset changes; changes on PUT, PATCH, profiles', async () => {
    write('routers', [baseRouter()])
    const r0 = (await getRouter()).revision
    const raw = read('routers')
    raw[0].tokens[0].lastUsedAt = 'now'
    raw[0].tokens.push({ id: 't2', token: 'x', createdAt: 'c' })
    raw[0].members.push({ userId: 'u3', role: 'viewer' })
    raw[0].playgroundPresets = [{ id: 'p' }]
    write('routers', raw)
    expect((await getRouter()).revision).toBe(r0)
    raw[0].tokens.pop(); raw[0].members.pop(); write('routers', raw)
    expect((await getRouter()).revision).toBe(r0)
    const r1 = (await call('PUT', '/api/routers/r1', { name: 'changed', revision: r0 })).json().revision
    expect(r1).not.toBe(r0)
    const patched = await call('PATCH', '/api/routers/r1/guardrails', { pii: { policies: [] }, revision: r1 })
    expect(patched.statusCode).toBe(200)
    expect(patched.json().revision).not.toBe(r1)
    expect(patched.json()).toHaveProperty('effectiveRouting')
    const r2 = patched.json().revision
    const prof = await call('PUT', '/api/routers/r1/profiles', { security: null, routing: { mode: 'custom' }, revision: r2 })
    expect(prof.statusCode).toBe(200)
    expect(prof.json().revision).not.toBe(r2)
  })

  it('AC3: a model removed from the system changes the router revision', async () => {
    const raw = baseRouter() as Record<string, unknown>
    write('routers', [raw])
    const r0 = (await getRouter()).revision
    write('routers', [{ ...raw, models: [{ modelId: 'gone' }] }])
    expect((await getRouter()).revision).not.toBe(r0)
  })

  it('AC3 (ROUT-1124): DELETE /api/models/:id?cascade=true on a used model changes the router revision; a stale PUT is then a 409', async () => {
    write('instances', [{ id: 'gone', provider: 'openai' }, { id: 'kept', provider: 'openai' }])
    write('routers', [{ ...baseRouter(), models: [{ modelId: 'gone' }, { modelId: 'kept' }] }])
    setRole(['router:read', 'router:write', 'token:write', 'model:write'])
    const r0 = (await getRouter()).revision
    const del = await app.inject({ method: 'DELETE', url: '/api/models/gone?cascade=true', headers: h })
    expect(del.statusCode).toBe(204)
    const after = await getRouter()
    expect(after.models.map((m: { modelId: string }) => m.modelId)).toEqual(['kept'])
    expect(after.revision).not.toBe(r0)
    const stale = await call('PUT', '/api/routers/r1', { name: 'x', revision: r0 })
    expect(stale.statusCode).toBe(409)
    expect(stale.json()).toMatchObject({ error: 'revision_conflict', revision: after.revision })
    setRole(['router:read', 'router:write', 'token:write'])
  })

  it('AC4: token and member revisions; a wrong revision is a 409 and writes nothing', async () => {
    write('routers', [baseRouter()])
    const r = await getRouter()
    const t = r.tokens[0], m = r.members[0]
    expect(t.revision).toMatch(/^[0-9a-f]{16}$/)
    expect(JSON.stringify(r)).not.toContain('secret-value')
    const before = readFileSync(cfg('routers'), 'utf8')
    const badT = await call('PUT', '/api/routers/r1/tokens/t1', { labels: ['z'], revision: 'bad' })
    expect(badT.statusCode).toBe(409)
    expect(badT.json()).toMatchObject({ error: 'revision_conflict', revision: t.revision })
    const badM = await call('PUT', '/api/routers/r1/members/u2', { role: 'admin', revision: 'bad' })
    expect(badM.statusCode).toBe(409)
    expect(readFileSync(cfg('routers'), 'utf8')).toBe(before)
    const okT = await call('PUT', '/api/routers/r1/tokens/t1', { labels: ['z'], revision: t.revision })
    expect(okT.statusCode).toBe(200)
    expect(okT.json().revision).not.toBe(t.revision)
    const okM = await call('PUT', '/api/routers/r1/members/u2', { role: 'admin', revision: m.revision })
    expect(okM.statusCode).toBe(200)
    expect(okM.json().revision).not.toBe(m.revision)
    const raw = read('routers'); raw[0].tokens[0].lastUsedAt = 'now'; write('routers', raw)
    expect((await getRouter()).tokens[0].revision).toBe(okT.json().revision)
  })

  it('AC5: a non-string revision is 400 validation_failed on all five writes; the file never holds revision', async () => {
    write('routers', [baseRouter()])
    for (const [method, url, payload] of [
      ['PUT', '/api/routers/r1', { name: 'x' }],
      ['PATCH', '/api/routers/r1/guardrails', { pii: { policies: [] } }],
      ['PUT', '/api/routers/r1/profiles', { security: null }],
      ['PUT', '/api/routers/r1/tokens/t1', { labels: ['a'] }],
      ['PUT', '/api/routers/r1/members/u2', { role: 'viewer' }],
    ] as const) {
      const res = await call(method, url, { ...payload, revision: 5 })
      expect(res.statusCode, url).toBe(400)
      expect(res.json()).toMatchObject({ error: 'validation_failed', fields: [{ path: 'revision' }] })
    }
    expect(readFileSync(cfg('routers'), 'utf8')).not.toContain('revision')
  })

  it('POST with revision (and nested revisions in a PUT body) is accepted and never stored', async () => {
    write('routers', [baseRouter()])
    const created = await call('POST', '/api/routers', { name: 'second', revision: 'whatever', models: [], tokens: [{ id: 'x', revision: 'y' }] })
    expect(created.statusCode).toBe(201)
    expect((await call('POST', '/api/routers/r1/tokens', { revision: 'x' })).json().tokenInfo.revision).toMatch(/^[0-9a-f]{16}$/)
    expect((await call('PUT', '/api/routers/r1', { name: 'r1', models: [{ modelId: 'm', revision: 'q' }].slice(0, 0), tokens: [{ revision: 'q' }] })).statusCode).toBe(200)
    expect(readFileSync(cfg('routers'), 'utf8')).not.toContain('revision')
  })

  it('AC6: no permission is 403 with a right or a wrong revision, never 409; GET exposes revision with router:read', async () => {
    write('routers', [baseRouter()])
    const rev = (await getRouter()).revision
    setRole(['router:read'])
    for (const revision of [rev, 'bad']) {
      expect((await call('PUT', '/api/routers/r1', { name: 'x', revision })).statusCode).toBe(403)
      expect((await call('PATCH', '/api/routers/r1/guardrails', { revision })).statusCode).toBe(403)
      expect((await call('PUT', '/api/routers/r1/profiles', { security: null, revision })).statusCode).toBe(403)
      expect((await call('PUT', '/api/routers/r1/tokens/t1', { labels: [], revision })).statusCode).toBe(403)
      expect((await call('PUT', '/api/routers/r1/members/u2', { role: 'viewer', revision })).statusCode).toBe(403)
    }
    expect((await call('GET', '/api/routers')).json()[0].revision).toBe(rev)
    setRole(['router:read', 'router:write', 'token:write'])
  })

  it('AC6: a router outside the user scope is 403 router_not_assigned, not 409', async () => {
    write('routers', [baseRouter(), { ...baseRouter(), id: 'r2', slug: 'r2', name: 'r2' }])
    write('users', [{ id: 'u1', email: 'u1@x', roleId: 'role', routerIds: ['r2'] }, { id: 'u2', email: 'u2@x', roleId: 'role', routerIds: [] }])
    const res = await call('PUT', '/api/routers/r1', { name: 'x', revision: 'bad' })
    expect(res.statusCode).toBe(403)
    expect(res.json().error).toBe('router_not_assigned')
  })
})
