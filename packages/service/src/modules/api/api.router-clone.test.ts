import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

// Real file system on purpose: the name check, the permission check and the write run inside the real updateConfig lock.
const home = vi.hoisted(() => {
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'clone-'))
  process.env['ROUTERLY_HOME'] = dir
  return dir as string
})
// `afterRoutersRead`: a test callback run once after the next read of routers.json at the given count, to change the file between two reads.
const hook = vi.hoisted(() => ({ nthRoutersRead: 0, reads: 0, fn: undefined as undefined | (() => void) }))
vi.mock('../config/loader.js', async (orig) => {
  const real = await orig<typeof import('../config/loader.js')>()
  return {
    ...real,
    readConfig: (async (key: string) => {
      const v = await (real.readConfig as (k: string) => Promise<unknown>)(key)
      if (key === 'routers' && ++hook.reads === hook.nthRoutersRead && hook.fn) { const f = hook.fn; hook.fn = undefined; f() }
      return v
    }) as typeof real.readConfig,
  }
})
let sub = 'admin'
vi.mock('../auth/jwt.js', () => ({ createSessionToken: () => 'jwt', verifyToken: () => ({ sub }), generateRawToken: () => 'raw' }))
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }))
vi.mock('../update-checker/update-checker.js', () => ({
  updateChecker: { getLastResult: vi.fn(() => null), check: vi.fn(), getAvailableReleases: vi.fn(() => []), updateChannel: vi.fn() },
}))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(), compare: vi.fn() } }))

import Fastify from 'fastify'
import { PASSTHROUGH_MODEL_ID } from '@routerly/shared'
import { apiRoutes } from './api.js'
import { mintToken } from '../tokens/tokens.js'

const cfg = (n: string) => join(home, 'config', `${n}.json`)
const read = (n: string) => JSON.parse(readFileSync(cfg(n), 'utf8'))
const write = (n: string, v: unknown) => writeFileSync(cfg(n), JSON.stringify(v), { mode: 0o600 })
let app: Awaited<ReturnType<typeof build>>
async function build() { const a = Fastify({ logger: false }); await a.register(apiRoutes); await a.ready(); return a }
const as = (who: string) => { sub = who }
const call = (method: 'PUT' | 'POST' | 'GET', url: string, payload?: unknown, auth = 'Bearer x') =>
  app.inject({ method, url, headers: { authorization: auth }, ...(payload !== undefined ? { payload: payload as object } : {}) })
const clone = (id: string, body?: unknown, auth?: string) => call('POST', `/api/routers/${id}/clone`, body ?? {}, auth)
const stored = () => read('routers') as Record<string, any>[]
const copyOf = (id: string) => stored().find(r => r.id === id)!

const baseTokens = [{ id: 't-src', token: 'sk-rt-source-token-value-0123456789', tokenSnippet: 'sk-rt-sour', createdAt: '2026-01-01T00:00:00.000Z', labels: ['a'], scopes: ['s'], tags: { k: 'v' }, limits: [{ metric: 'cost', value: 1, period: 'daily' }] }]
const source = () => ({
  id: 'src', name: 'Main', models: [{ modelId: 'gone/model' }], timeoutMs: 1000, tokens: baseTokens,
  members: [{ userId: 'admin', role: 'admin', origin: 'creator' }, { userId: 'other', role: 'viewer', origin: 'assigned' }],
  revision: 'stale', routingWarnings: [{ code: 'x' }], effectiveRouting: { policies: [] },
  notifications: { channels: ['c1'] }, playgroundPresets: [{ id: 'p1', name: 'p', prompt: 'hi' }], description: 'd',
})
const reset = (routers: unknown[]) => write('routers', routers)

let apiTokenNoWrite = ''
let apiTokenOperator = ''
beforeAll(async () => {
  mkdirSync(join(home, 'config'), { recursive: true, mode: 0o700 })
  mkdirSync(join(home, 'data'), { recursive: true })
  const noWrite = mintToken({ name: 'ro', audience: 'api', expiresAt: '2099-01-01T00:00:00.000Z', permissions: ['router:read'] })
  const operator = mintToken({ name: 'op', audience: 'api', expiresAt: '2099-01-01T00:00:00.000Z' })
  apiTokenNoWrite = noWrite.raw
  apiTokenOperator = operator.raw
  write('roles', [
    { id: 'full', name: 'full', permissions: ['router:read', 'router:write', 'optimizers:manage', 'trace:capture'] },
    { id: 'plain', name: 'plain', permissions: ['router:read', 'router:write'] },
    { id: 'viewer', name: 'viewer', permissions: ['router:read'] },
  ])
  write('users', [
    { id: 'admin', email: 'a@x', roleId: 'full', routerIds: [] },
    { id: 'plain', email: 'p@x', roleId: 'plain', routerIds: [] },
    { id: 'viewer', email: 'v@x', roleId: 'viewer', routerIds: [] },
    { id: 'limited', email: 'l@x', roleId: 'plain', routerIds: ['src'] },
    { id: 'builtin-admin', email: 'ba@x', roleId: 'admin', routerIds: [] },
    { id: 'builtin-operator', email: 'bo@x', roleId: 'operator', routerIds: [] },
    { id: 'op', email: 'o@x', roleId: 'plain', routerIds: [], accessTokens: [operator.token, noWrite.token] },
  ])
  app = await build()
})
afterAll(async () => { await app.close(); rmSync(home, { recursive: true, force: true }) })
beforeEach(() => { as('admin'); hook.fn = undefined; hook.nthRoutersRead = 0; hook.reads = 0; reset([source()]) })

describe('POST /api/routers/:id/clone: what is copied', () => {
  it('201 for a router: new id, name and token; the source token does not open the copy; excluded fields absent', async () => {
    const res = await clone('src')
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.id).not.toBe('src')
    expect(body.name).toBe('Main copy')
    expect(body.token).toMatch(/^sk-rt-/)
    expect(body.token).not.toBe(baseTokens[0]!.token)
    const c = copyOf(body.id)
    expect(c.tokens).toHaveLength(1)
    expect(c.tokens[0].token).toBe(body.token)
    expect(c.tokens[0]).not.toHaveProperty('limits')
    expect(c.tokens[0]).not.toHaveProperty('labels')
    expect(c.members).toEqual([{ userId: 'admin', role: 'admin', origin: 'creator' }])
    for (const f of ['revision', 'routingWarnings', 'effectiveRouting']) expect(c).not.toHaveProperty(f)
    expect(c.notifications).toEqual({ channels: ['c1'] })
    expect(c.playgroundPresets).toEqual(source().playgroundPresets)
    expect(c.description).toBe('d')
    // the source is untouched
    expect(copyOf('src')).toEqual(source())
    expect(body.warnings).toBeDefined() // 'gone/model' does not exist any more
  })

  it('a source without optional fields is copied without switching anything on', async () => {
    reset([{ id: 'src', name: 'Min', tokens: [], members: [], models: [] }])
    const body = (await clone('src')).json()
    expect(Object.keys(copyOf(body.id)).sort()).toEqual(['id', 'members', 'models', 'name', 'tokens'])
  })

  it('the revision of the 201 is the one of a GET, and the first edit with it is accepted', async () => {
    const body = (await clone('src')).json()
    const got = (await call('GET', `/api/routers/${body.id}`)).json()
    expect(got.revision).toBe(body.revision)
    expect(got.routingWarnings).toEqual(body.routingWarnings)
    const put = await call('PUT', `/api/routers/${body.id}`, { description: 'changed', revision: body.revision })
    expect(put.statusCode).toBe(200)
  })

  it('issueToken false: no token', async () => {
    const res = await clone('src', { issueToken: false })
    expect(res.statusCode).toBe(201)
    expect(res.json()).not.toHaveProperty('token')
    expect(copyOf(res.json().id).tokens).toEqual([])
  })

  it('passthrough: new unique slug, no token without real models, exceptions copied; with a real model a token', async () => {
    reset([{ id: 'pt', kind: 'passthrough', slug: 'pt', name: 'Pt', tokens: [], members: [], models: [{ modelId: PASSTHROUGH_MODEL_ID }], exceptions: [{ id: 'e1', match: 'x', target: 'y' }] }])
    const a = await clone('pt')
    expect(a.statusCode).toBe(201)
    expect(a.json()).not.toHaveProperty('token')
    const ca = copyOf(a.json().id)
    expect(ca.slug).toBe('pt-copy')
    expect(ca.tokens).toEqual([])
    expect(ca.exceptions).toEqual([{ id: 'e1', match: 'x', target: 'y' }])
    const b = (await clone('pt')).json()
    expect(copyOf(b.id).slug).toBe('pt-copy-2')
    reset([{ id: 'pt', kind: 'passthrough', slug: 'pt', name: 'Pt', tokens: [], members: [], models: [{ modelId: PASSTHROUGH_MODEL_ID }, { modelId: 'a/b' }] }])
    expect((await clone('pt')).json().token).toMatch(/^sk-rt-/)
  })

  it('orchestrator: 201 with its candidates; a deleted candidate is 400 and nothing is written', async () => {
    reset([{ id: 'r1', name: 'R1', tokens: [], members: [], models: [] }, { id: 'orc', kind: 'orchestrator', name: 'Orc', tokens: [], members: [], models: [], candidates: [{ routerId: 'r1' }] }])
    const res = await clone('orc')
    expect(res.statusCode).toBe(201)
    expect(res.json().kind).toBe('orchestrator')
    expect(res.json().candidates.map((c: any) => c.routerId)).toEqual(['r1'])
    reset([{ id: 'orc', kind: 'orchestrator', name: 'Orc', tokens: [], members: [], models: [], candidates: [{ routerId: 'deleted' }] }])
    const bad = await clone('orc')
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error).toMatch(/Unknown candidate router/)
    expect(stored()).toHaveLength(1)
  })

  it('a copy of an orchestrator by a limited user shows the candidate outside its scope reduced, as the source does', async () => {
    reset([{ id: 'r1', name: 'R1', tokens: [], members: [], models: [] }, { id: 'src', kind: 'orchestrator', name: 'Orc', tokens: [], members: [], models: [], candidates: [{ routerId: 'r1' }] }])
    as('limited')
    const res = await clone('src')
    expect(res.statusCode).toBe(201)
    const got = (await call('GET', `/api/routers/${res.json().id}`)).json()
    expect(got.candidates).toEqual(res.json().candidates)
    expect((await call('GET', '/api/routers/r1')).statusCode).toBe(403)
  })
})

describe('POST /api/routers/:id/clone: errors', () => {
  it('404 router_not_found', async () => {
    const res = await clone('nope')
    expect(res.statusCode).toBe(404)
    expect(res.json().error).toBe('router_not_found')
  })

  it('409 router_name_taken with fields, on clone, creation and edit', async () => {
    reset([source(), { id: 'b', name: 'Other', tokens: [], members: [], models: [] }])
    const res = await clone('src', { name: '  other ' })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'router_name_taken', fields: [{ path: 'name' }] })
    expect(res.json().message).toContain('already exists')
    const create = await call('POST', '/api/routers', { name: 'OTHER' })
    expect(create.statusCode).toBe(409)
    expect(create.json()).toMatchObject({ error: 'router_name_taken', fields: [{ path: 'name' }] })
    const edit = await call('PUT', '/api/routers/src', { name: 'other' })
    expect(edit.statusCode).toBe(409)
    expect(edit.json()).toMatchObject({ error: 'router_name_taken', fields: [{ path: 'name' }] })
    // same name in the other scope is allowed, as before
    expect((await call('POST', '/api/routers', { name: 'Other', kind: 'passthrough' })).statusCode).toBe(201)
    expect(stored()).toHaveLength(3)
  })

  it('400 validation_failed on an empty name or a wrong issueToken', async () => {
    for (const body of [{ name: '   ' }, { name: '' }, { issueToken: 'yes' }]) {
      const res = await clone('src', body)
      expect(res.statusCode).toBe(400)
      expect(res.json().error).toBe('validation_failed')
    }
    expect(stored()).toHaveLength(1)
  })

  it('a source name of 300 characters is copied', async () => {
    const long = 'n'.repeat(300)
    reset([{ ...source(), name: long }])
    const res = await clone('src')
    expect(res.statusCode).toBe(201)
    expect(res.json().name).toBe(`${long} copy`)
  })

  it('two parallel default copies get " copy" and " copy 2"', async () => {
    const [a, b] = await Promise.all([clone('src'), clone('src')])
    expect([a.statusCode, b.statusCode]).toEqual([201, 201])
    expect([a.json().name, b.json().name].sort()).toEqual(['Main copy', 'Main copy 2'])
  })

  it('two parallel copies with the same explicit name: one 201, one 409', async () => {
    const res = await Promise.all([clone('src', { name: 'Same' }), clone('src', { name: 'same' })])
    expect(res.map(r => r.statusCode).sort()).toEqual([201, 409])
    expect(stored()).toHaveLength(2)
  })
})

describe('POST /api/routers/:id/clone: permissions', () => {
  it('a role with router:write clones; read-only gets 403 and nothing is written', async () => {
    as('plain')
    expect((await clone('src')).statusCode).toBe(201)
    as('viewer')
    const res = await clone('src')
    expect(res.statusCode).toBe(403)
    expect(stored()).toHaveLength(2)
  })

  it('an API token: with router:write (operator) 201 and its owner is the member; without it 403', async () => {
    const ok = await clone('src', {}, `Bearer ${apiTokenOperator}`)
    expect(ok.statusCode).toBe(201)
    expect(copyOf(ok.json().id).members).toEqual([{ userId: 'op', role: 'admin', origin: 'creator' }])
    const no = await clone('src', {}, `Bearer ${apiTokenNoWrite}`)
    expect(no.statusCode).toBe(403)
    expect(stored()).toHaveLength(2)
  })

  it.each([
    ['trace:capture', { traceContent: true }],
    ['optimizers:manage', { optimizersEnabled: true }],
    ['optimizers:manage', { compactor: { enabled: true } }],
    ['optimizers:manage', { inhibitCacheRewrites: true }],
  ])('without %s a source that has %j is 403 naming it, and nothing is written', async (perm, extra) => {
    reset([{ ...source(), ...extra }])
    as('plain')
    const res = await clone('src')
    expect(res.statusCode).toBe(403)
    expect(res.json().message).toContain(perm)
    expect(stored()).toHaveLength(1)
    as('admin')
    expect((await clone('src')).statusCode).toBe(201)
  })

  it('built-in roles: admin and operator clone; the operator lacks trace:capture, the admin has it', async () => {
    as('builtin-operator')
    expect((await clone('src')).statusCode).toBe(201)
    reset([{ ...source(), optimizersEnabled: true }])
    expect((await clone('src')).statusCode).toBe(201)
    reset([{ ...source(), traceContent: true }])
    const denied = await clone('src')
    expect(denied.statusCode).toBe(403)
    expect(denied.json().message).toContain('trace:capture')
    as('builtin-admin')
    expect((await clone('src')).statusCode).toBe(201)
  })

  it('switched-off values need no extra permission', async () => {
    reset([{ ...source(), traceContent: false, optimizersEnabled: false, compactor: { enabled: false }, optimizers: { steps: [] } }])
    as('plain')
    expect((await clone('src')).statusCode).toBe(201)
  })

  it('the source changing between the first read and the write is judged as it is when copied', async () => {
    as('plain')
    // A refused request ends at the route's first read of routers.json: counting the reads up to there tells where to change the file.
    reset([{ ...source(), traceContent: true }])
    hook.reads = 0
    expect((await clone('src')).statusCode).toBe(403)
    const firstRouteRead = hook.reads
    reset([source()])
    hook.reads = 0
    hook.nthRoutersRead = firstRouteRead
    hook.fn = () => reset([{ ...source(), traceContent: true }])
    const res = await clone('src')
    expect(res.statusCode).toBe(403)
    expect(res.json().message).toContain('trace:capture')
    expect(stored()).toHaveLength(1)
  })

  it('a limited user: outside its scope 403 router_not_assigned; inside it clones and sees the copy', async () => {
    reset([source(), { id: 'out', name: 'Out', tokens: [], members: [], models: [] }])
    as('limited')
    const out = await clone('out')
    expect(out.statusCode).toBe(403)
    expect(out.json().error).toBe('router_not_assigned')
    expect(stored()).toHaveLength(2)
    const res = await clone('src')
    expect(res.statusCode).toBe(201)
    const list = (await call('GET', '/api/routers')).json().map((r: any) => r.id)
    expect(list).toContain(res.json().id)
    expect(list).not.toContain('out')
  })
})
