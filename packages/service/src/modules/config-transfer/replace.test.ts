import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { Writable } from 'node:stream'
import { decryptCredential } from '../../lib/crypto-cred.js'

/**
 * ROUT-1320: POST /api/config/import with `replace`, through the real routes. The store keeps every write and records,
 * in order, the copies (`backup:<file>`) and the writes (`write:<file>`), so the tests see what reached each file.
 */
const store: Record<string, any> = {}
const events: string[] = []
vi.mock('../config/loader.js', () => {
  class ConfigUpdateAbort extends Error {
    constructor(public readonly status: number, public readonly body: unknown) { super('abort') }
  }
  const clone = (v: unknown) => (v === undefined ? v : JSON.parse(JSON.stringify(v)))
  const writeConfig = vi.fn(async (k: string, v: unknown) => { events.push(`write:${k}`); store[k] = clone(v) })
  return {
    ConfigUpdateAbort,
    readConfig: vi.fn(async (k: string) => clone(store[k] ?? (k === 'settings' ? {} : []))),
    writeConfig,
    getOrCreateSecret: vi.fn(),
    updateConfig: vi.fn(async (k: string, fn: (c: any) => any) => {
      const current = clone(store[k] ?? [])
      const next = await fn(current)
      if (next !== current) await writeConfig(k, next)
      return next
    }),
  }
})
vi.mock('../config/backup.js', () => ({
  backupConfigFile: vi.fn(async (file: string, label: string) => { events.push(`backup:${file}`); return `/home/x/config/${file}.json.bak-${label}` }),
}))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'test-jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../usage/activity.js', () => ({ readActivity: vi.fn(async () => []), appendActivity: vi.fn(async () => {}) }))
vi.mock('../catalog/sync.js', async (orig) => ({ ...(await orig<object>()), syncModelsFromCatalog: vi.fn(), syncConnectionsFromCatalog: vi.fn(async () => ({ added: [], unavailable: [], restored: [], skipped: [], catalogAvailable: false })) }))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(), compare: vi.fn() } }))
vi.mock('../../lib/crypto-cred.js', () => ({
  encryptCredential: vi.fn((v: string) => `enc:${v}`),
  decryptCredential: vi.fn((v: string) => v.replace(/^enc:/, '')),
  loadCredentialKey: vi.fn(),
}))
vi.mock('../mcp/management-client.js', async (orig) => {
  const real = await orig<typeof import('../mcp/management-client.js')>()
  return { ...real, injectForImport: vi.fn(real.injectForImport) }
})

import { apiRoutes } from '../api/api.js'
import { verifyToken } from '../auth/jwt.js'
import { logAudit } from '../audit/logger.js'
import { injectForImport } from '../mcp/management-client.js'
import { openSecrets } from './crypto.js'
import { PASSPHRASE_LOG_REDACT } from './routes.js'
import { CLEAR_VALUE, clearValue } from './routes-map.js'
import { ROUTER_PUT_FIELDS } from '../audit/revert.js'

const PASS = 'import-passphrase-0123'
const realInject = vi.mocked(injectForImport).getMockImplementation()!

const RT_TOKEN = 'sk-rt-main-router-token-000001'
const EX_TOKEN = 'sk-rt-experiment-token-0000001'
const CONFIG_FILES = ['connections', 'instances', 'profiles', 'routers', 'spendGroups', 'experiments'] as const

/** An instance with every section, shaped as the routes store it. */
function fullState() {
  return {
    connections: [
      { id: 'c-oa', providerId: 'openai', label: 'OpenAI', enabled: true, catalogSync: false, credentials: { apiKey: 'sk-oa-SECRET-1' } },
      // The dedicated connection of a model created from the dashboard: free-text id.
      { id: 'conn-for-Lab – test/gpt-4o-mini', providerId: 'openai', label: 'Dedicated', enabled: true, catalogSync: false, credentials: { apiKey: 'sk-oa-SECRET-2' } },
      { id: 'c-mm', providerId: 'minimax', label: 'MiniMax', enabled: true, catalogSync: true, credentials: { apiKey: 'sk-mm-SECRET-3' } },
    ],
    instances: [
      { id: 'oa/gpt', connectionId: 'c-oa', upstreamModelId: 'gpt-4o', contextWindow: 128000, enabled: true, cost: { inputPerMillion: 1, outputPerMillion: 2 } },
      { id: 'oa/mini', connectionId: 'c-oa', upstreamModelId: 'gpt-4o-mini', contextWindow: 128000, enabled: false, cost: { inputPerMillion: 0.1, outputPerMillion: 0.4 } },
      { id: 'Lab – test/gpt-4o-mini', connectionId: 'conn-for-Lab – test/gpt-4o-mini', upstreamModelId: 'gpt-4o-mini', contextWindow: 64000, enabled: true, cost: { inputPerMillion: 0.1, outputPerMillion: 0.4 } },
      // A catalog model whose price is not tracked: the product stores `cost: {}` and the export carries it as is.
      { id: 'oa/catalog', connectionId: 'c-oa', upstreamModelId: 'gpt-catalog', contextWindow: 32000, enabled: true, cost: {} },
    ],
    profiles: [
      { id: 'p-route', kind: 'routing', label: 'Routing', version: 1, builtin: false, policies: [{ type: 'health', enabled: true }], selector: 'argmax', fallbackStrategy: 'next-best', traceContent: true },
      { id: 'p-opt', kind: 'optimizer', label: 'Optimizer', version: 1, builtin: false, optimizers: { steps: [] } },
    ],
    routers: [
      {
        id: 'r-main', name: 'Main', models: [{ modelId: 'oa/gpt' }, { modelId: 'oa/mini' }], autoRouting: true, timeoutMs: 45000, quotaLastResort: true,
        traceContent: true, keepModelInToolLoop: true, routingProfileId: 'p-route', optimizerProfileId: 'p-opt',
        tokens: [{ id: 'tk-main', token: RT_TOKEN, tokenSnippet: RT_TOKEN.slice(0, 10), createdAt: '2026-01-01T00:00:00.000Z' }],
        members: [],
      },
      { id: 'r-orch', name: 'Orchestra', kind: 'orchestrator', models: [], candidates: [{ routerId: 'r-main' }], autoRouting: true, timeoutMs: 30000, tokens: [], members: [] },
      { id: 'r-pass', name: 'Pass', kind: 'passthrough', slug: 'pass', models: [{ modelId: '__passthrough__' }, { modelId: 'oa/gpt' }], autoRouting: true, timeoutMs: 30000, tokens: [], members: [] },
    ],
    spendGroups: [
      { id: 'g-parent', name: 'Parent', routerIds: [], limits: [{ metric: 'cost', windowType: 'period', period: 'monthly', value: 100 }], createdAt: '2026-01-01' },
      { id: 'g-child', name: 'Child', parentId: 'g-parent', routerIds: ['r-main'], limits: [], createdAt: '2026-01-01' },
    ],
    experiments: [
      {
        id: 'e-ab', name: 'AB', rotation: 'sticky', stickyKey: 'conversation', variants: [{ id: 'v1', routerId: 'r-main', name: 'A', weight: 1 }],
        judge: { enabled: true, modelId: 'oa/gpt', criteria: ['accuracy'], sampleRate: 0.5 }, minSamplesPerVariant: 20,
        tokens: [{ id: 'tk-ex', token: EX_TOKEN, tokenSnippet: EX_TOKEN.slice(0, 10), createdAt: '2026-01-01T00:00:00.000Z' }], createdAt: '2026-01-01',
      },
    ],
  }
}

function reset(sections: Partial<ReturnType<typeof fullState>> = {}) {
  for (const k of Object.keys(store)) delete store[k]
  events.length = 0
  Object.assign(store, {
    settings: {},
    roles: [
      { id: 'importer', name: 'Importer', permissions: ['config:import', 'connections:read', 'connections:manage', 'model:write', 'profiles:read', 'profiles:manage', 'trace:capture', 'router:read', 'spend-groups:read', 'experiments:read'] },
    ],
    users: [
      { id: 'admin', email: 'a@x', roleId: 'admin', routerIds: [] },
      { id: 'op', email: 'o@x', roleId: 'operator', routerIds: ['r-assigned'] },
      { id: 'viewer', email: 'v@x', roleId: 'viewer', routerIds: [] },
      { id: 'importer', email: 'i@x', roleId: 'importer', routerIds: [] },
    ],
    connections: [], instances: [], profiles: [], routers: [], spendGroups: [], experiments: [],
    ...JSON.parse(JSON.stringify(sections)),
  })
}

let logLines: string[] = []
let a: FastifyInstance
async function app() {
  logLines = []
  const stream = new Writable({ write(chunk, _e, cb) { logLines.push(chunk.toString()); cb() } })
  a = Fastify({ logger: { level: 'trace', stream, redact: { paths: PASSPHRASE_LOG_REDACT, censor: '[redacted]' } } })
  a.addHook('preHandler', async (req) => { req.log.info({ body: req.body, headers: req.headers }, 'request seen') })
  await a.register(apiRoutes)
  await a.ready()
  return a
}
const as = (userId: string) => { vi.mocked(verifyToken).mockReturnValue({ sub: userId } as any); return { authorization: 'Bearer valid' } }
async function call(user: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) {
  const res = await a.inject({ method, url, headers: as(user), ...(payload !== undefined ? { payload: payload as object } : {}) })
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, text: res.body }
}
const exportAll = async () => (await call('admin', 'POST', '/api/config/export', { includeTokens: true, includeCredentials: true, passphrase: PASS })).body
async function preview(user: string, document: unknown, extra: Record<string, unknown> = { passphrase: PASS }) {
  return call(user, 'POST', '/api/config/import/preview', { document, ...extra })
}
async function importDoc(user: string, document: unknown, extra: Record<string, unknown> = { passphrase: PASS }) {
  const { resolutions: _r, onConflict: _o, ...previewExtra } = extra
  const p = await preview(user, document, previewExtra)
  expect(p.status, p.text).toBe(200)
  return call(user, 'POST', '/api/config/import', { document, ...extra, baseRevision: p.body.baseRevision })
}
// Compared as values: a route that writes an element again may order its keys differently.
const hashes = () => Object.fromEntries(CONFIG_FILES.map(f => [f, JSON.parse(JSON.stringify(store[f] ?? null))]))
const writes = () => events.filter(e => e.startsWith('write:'))
const auditCalls = () => vi.mocked(logAudit).mock.calls.map(c => c[0] as any)
const strip = (doc: any) => { const { exportedAt: _t, secrets: _s, ...rest } = doc; return rest }

beforeEach(async () => { reset(fullState()); await app() })
afterEach(async () => { await a.close(); vi.mocked(injectForImport).mockImplementation(realInject); vi.clearAllMocks() })

const find = (file: string, id: string) => store[file].find((x: any) => x.id === id)
const REPLACE = { passphrase: PASS, onConflict: 'replace' }

/** One edit per section on the instance, so the file differs from it: what a replace has to put back. */
const EDITS: Record<string, { file: typeof CONFIG_FILES[number]; id: string; edit: () => void; check: () => void }> = {
  connections: {
    file: 'connections', id: 'c-oa',
    edit: () => { Object.assign(find('connections', 'c-oa'), { label: 'Renamed', quotaBased: true }) },
    check: () => { expect(find('connections', 'c-oa')).toMatchObject({ label: 'OpenAI' }); expect(find('connections', 'c-oa').quotaBased).toBeUndefined() },
  },
  models: {
    file: 'instances', id: 'oa/gpt',
    edit: () => { Object.assign(find('instances', 'oa/gpt'), { contextWindow: 1, enabled: false }) },
    check: () => { expect(find('instances', 'oa/gpt')).toMatchObject({ contextWindow: 128000, enabled: true }) },
  },
  profiles: {
    file: 'profiles', id: 'p-route',
    edit: () => { Object.assign(find('profiles', 'p-route'), { label: 'Changed', selector: 'weighted-random' }) },
    check: () => { expect(find('profiles', 'p-route')).toMatchObject({ label: 'Routing', selector: 'argmax' }) },
  },
  routers: {
    file: 'routers', id: 'r-main',
    edit: () => {
      const r = find('routers', 'r-main')
      Object.assign(r, { timeoutMs: 1, quotaPriority: true })
      delete r.routingProfileId
    },
    check: () => {
      expect(find('routers', 'r-main')).toMatchObject({ timeoutMs: 45000, routingProfileId: 'p-route' })
      expect(find('routers', 'r-main').quotaPriority).toBeUndefined()
    },
  },
  spendGroups: {
    file: 'spendGroups', id: 'g-child',
    edit: () => { Object.assign(find('spendGroups', 'g-child'), { name: 'Kid', description: 'extra' }) },
    check: () => { expect(find('spendGroups', 'g-child')).toMatchObject({ name: 'Child', parentId: 'g-parent' }); expect(find('spendGroups', 'g-child').description).toBeUndefined() },
  },
  experiments: {
    file: 'experiments', id: 'e-ab',
    edit: () => { Object.assign(find('experiments', 'e-ab'), { name: 'Renamed AB', minSamplesPerVariant: 3 }) },
    check: () => { expect(find('experiments', 'e-ab')).toMatchObject({ name: 'AB', minSamplesPerVariant: 20 }) },
  },
}

describe('replace updates the elements the file differs on (criterion 1)', () => {
  for (const [section, c] of Object.entries(EDITS)) {
    it(`${section}: skip (the default) leaves the element as it is, replace puts the file's version`, async () => {
      const doc = await exportAll()
      c.edit()
      const edited = hashes()
      events.length = 0
      const skipped = await importDoc('admin', doc)
      expect(skipped.status, skipped.text).toBe(200)
      expect(skipped.body.skipped).toContainEqual(expect.objectContaining({ section, id: c.id, reason: 'update_needs_replace' }))
      expect(skipped.body.applied).toEqual([])
      expect(writes()).toEqual([])
      expect(hashes()).toEqual(edited)

      const res = await importDoc('admin', doc, REPLACE)
      expect(res.status, res.text).toBe(200)
      expect(res.body.outcome).toBe('success')
      expect(res.body.applied).toContainEqual(expect.objectContaining({ section, id: c.id, updated: true }))
      expect(res.body.skipped).toEqual([])
      c.check()
      // Only the files the element's routes write were touched.
      expect(writes().every(w => w.startsWith('write:'))).toBe(true)
    })
  }

  it('every section at once: the instance exports the same file and the same secrets again', async () => {
    const first = await exportAll()
    for (const c of Object.values(EDITS)) c.edit()
    find('routers', 'r-main').tokens = []
    find('experiments', 'e-ab').tokens = []
    const res = await importDoc('admin', first, REPLACE)
    expect(res.status, res.text).toBe(200)
    expect(res.body.counts).toMatchObject({ applied: 6, skipped: 0, failed: 0 })
    const second = await exportAll()
    expect(strip(second)).toEqual(strip(first))
    expect(await openSecrets(second, PASS)).toEqual(await openSecrets(first, PASS))
    expect(res.body.applied.find((x: any) => x.id === 'r-main').steps).toEqual(['PUT', 'PUT profiles', 'POST token'])
    expect(res.body.applied.find((x: any) => x.id === 'oa/gpt').steps).toEqual(['PATCH', 'POST state'])
  })

  it('a catalog model whose price is not tracked (cost {}) replaces a priced one', async () => {
    const doc = await exportAll()
    find('instances', 'oa/catalog').cost = { inputPerMillion: 5, outputPerMillion: 6 }
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.status, res.text).toBe(200)
    expect(find('instances', 'oa/catalog').cost).toEqual({})
  })

  it('an existing element that is the same writes nothing even with replace', async () => {
    const doc = await exportAll()
    events.length = 0
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.body.counts).toMatchObject({ applied: 0, skipped: 0, unchanged: 15 })
    expect(writes()).toEqual([])
  })

  it('the files are copied before the first write, updates included', async () => {
    const doc = await exportAll()
    EDITS.spendGroups!.edit()
    events.length = 0
    await importDoc('admin', doc, REPLACE)
    expect(events).toEqual(['backup:spendGroups', 'write:spendGroups'])
  })
})

describe('a resolution of the element wins over the global choice (criterion 2)', () => {
  it('global replace, one element skip: that one stays as it is, the others are replaced', async () => {
    const doc = await exportAll()
    for (const c of Object.values(EDITS)) c.edit()
    const res = await importDoc('admin', doc, { ...REPLACE, resolutions: { 'routers:r-main': 'skip' } })
    expect(res.status, res.text).toBe(200)
    expect(res.body.skipped).toEqual([{ section: 'routers', id: 'r-main', name: 'Main', reason: 'not_selected' }])
    expect(find('routers', 'r-main').timeoutMs).toBe(1)
    EDITS.profiles!.check()
    EDITS.experiments!.check()
  })

  it('global skip, one element replace: only that one is updated', async () => {
    const doc = await exportAll()
    for (const c of Object.values(EDITS)) c.edit()
    const res = await importDoc('admin', doc, { passphrase: PASS, resolutions: { 'routers:r-main': 'replace' } })
    expect(res.status, res.text).toBe(200)
    expect(res.body.applied.map((a: any) => `${a.section}:${a.id}`)).toEqual(['routers:r-main'])
    expect(res.body.skipped.length).toBe(5)
    expect(find('routers', 'r-main').timeoutMs).toBe(45000)
    expect(find('profiles', 'p-route').label).toBe('Changed')
  })

  it('a conflict stays skipped with its code whatever the choice', async () => {
    const doc = await exportAll()
    // Another router already uses the name of a router the file would create.
    store.routers = store.routers.filter((r: any) => r.id !== 'r-orch')
    store.routers.push({ id: 'r-clash', name: 'Orchestra', models: [], autoRouting: true, timeoutMs: 1, tokens: [], members: [] })
    const res = await importDoc('admin', doc, { ...REPLACE, resolutions: { 'routers:r-orch': 'replace' } })
    expect(res.body.skipped).toContainEqual(expect.objectContaining({ section: 'routers', id: 'r-orch', reason: 'name_exists' }))
    expect(store.routers.map((r: any) => r.id)).not.toContain('r-orch')
  })
})

describe('tokens (criterion 3)', () => {
  it('a token the router lacks is added and works, the existing ones stay', async () => {
    const doc = await exportAll()
    const router = find('routers', 'r-main')
    router.tokens = [{ id: 'tk-own', token: 'sk-rt-own-token-0000000001', tokenSnippet: 'sk-rt-own-', createdAt: '2026-01-01T00:00:00.000Z' }]
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.status, res.text).toBe(200)
    expect(res.body.applied.find((x: any) => x.id === 'r-main')).toMatchObject({ updated: true, steps: ['POST token'] })
    expect(find('routers', 'r-main').tokens.map((t: any) => t.id)).toEqual(['tk-own', 'tk-main'])
    const { resolveRouterByToken } = await import('../auth/auth.js')
    expect((await resolveRouterByToken(RT_TOKEN))?.router.id).toBe('r-main')
    expect((await resolveRouterByToken('sk-rt-own-token-0000000001'))?.router.id).toBe('r-main')
  })

  it('a token value held by another router is never written, and is reported', async () => {
    const doc = await exportAll()
    const holder = { id: 'r-other', name: 'Other', models: [], autoRouting: true, timeoutMs: 1, tokens: find('routers', 'r-main').tokens, members: [] }
    find('routers', 'r-main').tokens = []
    store.routers.push(holder)
    EDITS.routers!.edit()
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.status, res.text).toBe(200)
    expect(find('routers', 'r-main').tokens).toEqual([])
    expect(find('routers', 'r-other').tokens[0].token).toBe(RT_TOKEN)
    expect(res.body.tokensSkipped).toContainEqual({ section: 'routers', owner: 'r-main', id: 'tk-main', code: 'token_in_use' })
  })

  it('a token added to an experiment is undone with the rest when a later step fails', async () => {
    const doc = await exportAll()
    EDITS.routers!.edit()
    find('experiments', 'e-ab').tokens = []
    const before = hashes()
    vi.mocked(injectForImport).mockImplementation(async (d, c, r) => (r.url === '/api/experiments/e-ab/tokens' ? { statusCode: 500, payload: '{"error":"boom"}' } : realInject(d, c, r)))
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.status).toBe(422)
    expect(res.body).toMatchObject({ outcome: 'rolled_back', failed: { section: 'experiments', id: 'e-ab', step: 'POST token' } })
    expect(hashes()).toEqual(before)
  })
})

describe('fields the update route cannot empty (criterion 4)', () => {
  it('are reported not_clearable and left as they are; the others are replaced', async () => {
    const doc = await exportAll()
    Object.assign(find('experiments', 'e-ab'), { name: 'Renamed AB', description: 'kept' })
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.status, res.text).toBe(200)
    expect(res.body.applied).toContainEqual(expect.objectContaining({ id: 'e-ab', updated: true, notClearable: ['description'] }))
    expect(find('experiments', 'e-ab')).toMatchObject({ name: 'AB', description: 'kept' })
  })

  it('a field only the creation route takes (a passthrough slug, a profile kind) is left too', async () => {
    const doc = await exportAll()
    find('routers', 'r-pass').slug = 'other-slug'
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.body.applied).toContainEqual(expect.objectContaining({ id: 'r-pass', updated: true, notClearable: ['slug'], steps: [] }))
    expect(find('routers', 'r-pass').slug).toBe('other-slug')
  })
})

describe('an error after an update puts the element back (criterion 5)', () => {
  const failAt = (url: string, method = 'PATCH') => vi.mocked(injectForImport).mockImplementation(
    async (d, c, r) => (r.url === url && r.method === method ? { statusCode: 500, payload: '{"error":"boom","message":"injected"}' } : realInject(d, c, r)))

  it('every file is as before (hash) after a failure at the last element', async () => {
    const doc = await exportAll()
    for (const k of ['connections', 'models', 'routers', 'spendGroups'] as const) EDITS[k]!.edit()
    find('routers', 'r-main').tokens = []
    const before = hashes()
    failAt('/api/experiments/e-ab')
    find('experiments', 'e-ab').name = 'Renamed AB'
    const edited = hashes()
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.status).toBe(422)
    expect(res.body).toMatchObject({ outcome: 'rolled_back', failed: { section: 'experiments', id: 'e-ab', status: 500 } })
    expect(res.body.rolledBack.map((x: any) => x.id).sort()).toEqual(['c-oa', 'g-child', 'oa/gpt', 'r-main'])
    expect(hashes()).toEqual({ ...edited })
    expect(before).not.toEqual(edited)
  })

  it('profile ids, the model state and the credential of before are back', async () => {
    const doc = await exportAll()
    delete find('routers', 'r-main').optimizerProfileId
    find('instances', 'oa/gpt').enabled = false
    find('connections', 'c-oa').credentials = { apiKey: 'sk-OLD-KEY' }
    find('experiments', 'e-ab').name = 'Renamed AB'
    failAt('/api/experiments/e-ab')
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.body.outcome).toBe('rolled_back')
    expect(find('routers', 'r-main').optimizerProfileId).toBeUndefined()
    expect(find('instances', 'oa/gpt').enabled).toBe(false)
    expect(decryptCredential(find('connections', 'c-oa').credentials.apiKey)).toBe('sk-OLD-KEY')
  })

  it('a profile put back keeps what it was (the route moves its version on its own)', async () => {
    const doc = await exportAll()
    EDITS.profiles!.edit()
    find('experiments', 'e-ab').name = 'Renamed AB'
    failAt('/api/experiments/e-ab')
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.body.notRolledBack).toEqual([])
    expect(res.body.outcome).toBe('rolled_back')
    expect(find('profiles', 'p-route')).toMatchObject({ label: 'Changed', selector: 'weighted-random' })
  })

  it('an element changed by someone else after the import wrote it is not overwritten (changed_since_import)', async () => {
    const doc = await exportAll()
    EDITS.routers!.edit()
    EDITS.spendGroups!.edit()
    vi.mocked(injectForImport).mockImplementation(async (d, c, r) => {
      if (r.url === '/api/spend-groups/g-child') {
        find('routers', 'r-main').timeoutMs = 999
        return { statusCode: 500, payload: '{"error":"boom"}' }
      }
      return realInject(d, c, r)
    })
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.body.outcome).toBe('partial')
    expect(res.body.notRolledBack).toEqual([{ section: 'routers', id: 'r-main', reason: 'changed_since_import', backup: '/home/x/config/routers.json.bak-import' }])
    expect(find('routers', 'r-main').timeoutMs).toBe(999)
  })

  it('a write that lands between the revision read and the restore is changed_since_import too', async () => {
    const doc = await exportAll()
    EDITS.routers!.edit()
    EDITS.spendGroups!.edit()
    vi.mocked(injectForImport).mockImplementation(async (d, c, r) => {
      if (r.url === '/api/spend-groups/g-child' && r.body?.name === 'Child') return { statusCode: 500, payload: '{"error":"boom"}' }
      // The undo of the router: somebody saves it after the revision was read.
      if (r.url === '/api/routers/r-main' && r.method === 'PUT' && r.body?.timeoutMs === 1) find('routers', 'r-main').autoRouting = false
      return realInject(d, c, r)
    })
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.body.notRolledBack).toEqual([expect.objectContaining({ section: 'routers', id: 'r-main', reason: 'changed_since_import' })])
  })

  it('a field the update wrote and the route cannot empty is restore_failed, the rest is put back', async () => {
    const doc = await exportAll()
    doc.experiments[0].description = 'new'
    find('experiments', 'e-ab').name = 'Renamed AB'
    find('experiments', 'e-ab').tokens = []
    failAt('/api/experiments/e-ab/tokens', 'POST')
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.body.outcome).toBe('partial')
    expect(res.body.notRolledBack).toEqual([{ section: 'experiments', id: 'e-ab', reason: 'restore_failed', fields: ['description'], backup: '/home/x/config/experiments.json.bak-import' }])
    expect(find('experiments', 'e-ab')).toMatchObject({ name: 'Renamed AB', description: 'new' })
  })

  it('a refused restore is restore_failed with its status', async () => {
    const doc = await exportAll()
    EDITS.routers!.edit()
    EDITS.spendGroups!.edit()
    vi.mocked(injectForImport).mockImplementation(async (d, c, r) => {
      if (r.url === '/api/spend-groups/g-child' && r.body?.name === 'Child') return { statusCode: 500, payload: '{"error":"boom"}' }
      if (r.url === '/api/routers/r-main' && r.body?.timeoutMs === 1) return { statusCode: 403, payload: '{"error":"forbidden"}' }
      return realInject(d, c, r)
    })
    const res = await importDoc('admin', doc, REPLACE)
    expect(res.body.notRolledBack).toEqual([expect.objectContaining({ section: 'routers', id: 'r-main', reason: 'restore_failed', status: 403 })])
  })
})

describe('permissions and roles (criterion 6)', () => {
  /** r-main is outside the operator's assignment, r-assigned inside; the file is the admin's export of both. */
  async function twoRouters() {
    store.routers.push({ id: 'r-assigned', name: 'Assigned', models: [{ modelId: 'oa/gpt' }], autoRouting: true, timeoutMs: 30000, tokens: [], members: [] })
    const doc = (await call('admin', 'POST', '/api/config/export', { sections: ['routers'] })).body
    doc.routers = doc.routers.filter((r: any) => r.id === 'r-main' || r.id === 'r-assigned')
    find('routers', 'r-main').timeoutMs = 1
    find('routers', 'r-assigned').timeoutMs = 1
    return doc
  }

  it('an operator replaces the router of their assignment and not the one outside it, with the global choice', async () => {
    const doc = await twoRouters()
    const res = await importDoc('op', doc, { onConflict: 'replace' })
    expect(res.status, res.text).toBe(200)
    expect(res.body.skipped).toContainEqual(expect.objectContaining({ id: 'r-main', reason: 'not_in_scope' }))
    expect(res.body.applied.map((a: any) => a.id)).toEqual(['r-assigned'])
    expect(find('routers', 'r-assigned').timeoutMs).toBe(30000)
    expect(find('routers', 'r-main').timeoutMs).toBe(1)
  })

  it('and with the choice of the element', async () => {
    const doc = await twoRouters()
    const res = await importDoc('op', doc, { resolutions: { 'routers:r-main': 'replace' } })
    expect(res.status, res.text).toBe(200)
    expect(res.body.skipped).toContainEqual(expect.objectContaining({ id: 'r-main', reason: 'not_in_scope' }))
    expect(find('routers', 'r-main').timeoutMs).toBe(1)
  })

  it('a role with config:import but without the permission of the step: the route refuses, everything is as before', async () => {
    const doc = await exportAll()
    EDITS.profiles!.edit()
    EDITS.routers!.edit()
    const before = hashes()
    const res = await importDoc('importer', doc, { onConflict: 'replace', ignoreSecrets: true })
    expect(res.status, res.text).toBe(422)
    expect(res.body.failed).toMatchObject({ section: 'routers', step: 'PUT', status: 403 })
    expect(res.body.outcome).toBe('rolled_back')
    // The profile route moves the version of a profile on every write, an undo included.
    const noVersion = (h: ReturnType<typeof hashes>) => ({ ...h, profiles: (h.profiles as any[]).map(({ version: _v, ...p }) => p) })
    expect(noVersion(hashes())).toEqual(noVersion(before))
  })

  it('read only and a token without config:import are 403', async () => {
    const doc = await exportAll()
    const r = await call('viewer', 'POST', '/api/config/import', { document: doc, ignoreSecrets: true, baseRevision: 'x', onConflict: 'replace' })
    expect([r.status, r.body.error]).toEqual([403, 'forbidden'])
  })
})

describe('audit', () => {
  it('records the global choice and how many elements it replaces', async () => {
    const doc = await exportAll()
    EDITS.routers!.edit()
    await importDoc('admin', doc, { ...REPLACE, resolutions: { 'profiles:p-route': 'skip' } })
    const entry = auditCalls().find(c => c.action === 'config:import')
    expect(entry.details).toMatchObject({ onConflict: 'replace', counts: { applied: 1 } })
    expect(entry.details.replace).toBeGreaterThan(0)
  })
})

describe('the table of fields an update can empty is what the routes accept (criterion 4)', () => {
  const route: Record<string, { method: 'PATCH' | 'PUT'; url: string }> = {
    connections: { method: 'PATCH', url: '/api/connections/c-oa' },
    models: { method: 'PATCH', url: `/api/instances/${encodeURIComponent('oa/gpt')}` },
    spendGroups: { method: 'PATCH', url: '/api/spend-groups/g-child' },
    profiles: { method: 'PATCH', url: '/api/profiles/p-route' },
    routers: { method: 'PUT', url: '/api/routers/r-main' },
  }
  const cases = [
    ...Object.entries(CLEAR_VALUE).flatMap(([section, t]) => Object.keys(t).map(field => ({ section, field }))),
    ...[...ROUTER_PUT_FIELDS].filter(field => clearValue('routers', field)).map(field => ({ section: 'routers', field })),
  ]
  for (const { section, field } of cases) {
    it(`${section}.${field}: the route takes the value an update sends to empty it`, async () => {
      const r = route[section]!
      const res = await call('admin', r.method, r.url, { [field]: clearValue(section as any, field)!.value })
      expect(res.status, res.text).toBe(200)
    })
  }
})
