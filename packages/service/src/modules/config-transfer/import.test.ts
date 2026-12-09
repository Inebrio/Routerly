import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { Writable } from 'node:stream'
import { createHash } from 'node:crypto'
import { API_ERROR_CODES } from '@routerly/shared'

/**
 * ROUT-1319: POST /api/config/import through the real routes. The store keeps every write and records, in order,
 * the copies (`backup:<file>`) and the writes (`write:<file>`), so the tests see what reached each file and when.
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
import { writeConfig } from '../config/loader.js'
import { backupConfigFile } from '../config/backup.js'
import { injectForImport } from '../mcp/management-client.js'
import { openSecrets } from './crypto.js'
import { PASSPHRASE_LOG_REDACT } from './routes.js'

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
async function call(user: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) {
  const res = await a.inject({ method, url, headers: as(user), ...(payload !== undefined ? { payload: payload as object } : {}) })
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, text: res.body }
}
const exportAll = async () => (await call('admin', 'POST', '/api/config/export', { includeTokens: true, includeCredentials: true, passphrase: PASS })).body
async function preview(user: string, document: unknown, extra: Record<string, unknown> = { passphrase: PASS }) {
  return call(user, 'POST', '/api/config/import/preview', { document, ...extra })
}
async function importDoc(user: string, document: unknown, extra: Record<string, unknown> = { passphrase: PASS }) {
  const { resolutions: _r, ...previewExtra } = extra
  const p = await preview(user, document, previewExtra)
  expect(p.status, p.text).toBe(200)
  return call(user, 'POST', '/api/config/import', { document, ...extra, baseRevision: p.body.baseRevision })
}
const hashes = () => Object.fromEntries(CONFIG_FILES.map(f => [f, createHash('sha256').update(JSON.stringify(store[f] ?? null)).digest('hex')]))
const writes = () => events.filter(e => e.startsWith('write:'))
const auditCalls = () => vi.mocked(logAudit).mock.calls.map(c => c[0] as any)
const strip = (doc: any) => { const { exportedAt: _t, secrets: _s, ...rest } = doc; return rest }

beforeEach(async () => { reset(fullState()); await app() })
afterEach(async () => { await a.close(); vi.mocked(injectForImport).mockImplementation(realInject); vi.clearAllMocks() })

describe('round trip (criterion 1)', () => {
  it('export, import on an empty instance, export again: the same document and the same secrets', async () => {
    const first = await exportAll()
    reset()
    const res = await importDoc('admin', first)
    expect(res.status, res.text).toBe(200)
    expect(res.body.outcome).toBe('success')
    expect(res.body.counts).toMatchObject({ applied: 15, skipped: 0, failed: 0 })
    const second = await exportAll()
    expect(strip(second)).toEqual(strip(first))
    expect(await openSecrets(second, PASS)).toEqual(await openSecrets(first, PASS))
    expect(res.body.applied.find((x: any) => x.id === 'r-main').steps).toEqual(['POST', 'PUT', 'PUT profiles'])
    expect(res.body.applied.find((x: any) => x.id === 'p-route').steps).toEqual(['POST', 'PATCH'])
    expect(res.body.applied.find((x: any) => x.id === 'oa/mini').steps).toEqual(['POST', 'POST state'])
  })

  it('an orchestrator before the router it names, a child group before its parent: created after them', async () => {
    const doc = await exportAll()
    doc.routers.reverse()
    doc.spendGroups.reverse()
    reset()
    const res = await importDoc('admin', doc)
    expect(res.status, res.text).toBe(200)
    const order = res.body.applied.map((x: any) => `${x.section}:${x.id}`)
    expect(order.indexOf('routers:r-orch')).toBeGreaterThan(order.indexOf('routers:r-main'))
    expect(order.indexOf('spendGroups:g-child')).toBeGreaterThan(order.indexOf('spendGroups:g-parent'))
  })

  it('reimporting the same file writes nothing and reports everything unchanged (criterion 2)', async () => {
    const doc = await exportAll()
    events.length = 0
    const before = hashes()
    const res = await importDoc('admin', doc)
    expect(res.status, res.text).toBe(200)
    expect(res.body.counts).toEqual({ applied: 0, skipped: 0, unchanged: 15, failed: 0, rolledBack: 0, notRolledBack: 0 })
    expect(writes()).toEqual([])
    expect(res.body.backups).toEqual([])
    expect(hashes()).toEqual(before)
  })

  it('a file without secrets: connections that need a credential arrive disabled, routers without tokens', async () => {
    const doc = (await call('admin', 'POST', '/api/config/export', {})).body
    reset()
    const res = await importDoc('admin', doc, {})
    expect(res.status, res.text).toBe(200)
    expect(store.connections.find((c: any) => c.id === 'c-mm')).toMatchObject({ enabled: false })
    expect(store.connections.find((c: any) => c.id === 'c-oa')).toMatchObject({ enabled: true })
    expect(store.routers.find((r: any) => r.id === 'r-main').tokens).toEqual([])
  })
})

describe('conflicts are skipped and reported (criterion 3)', () => {
  it('name_exists, reference_missing and token_in_use', async () => {
    const doc = await exportAll()
    reset({
      // Another router holds the name "Main"'s token and a group is named like the file's.
      routers: [{ id: 'r-other', name: 'Other', models: [], tokens: [{ id: 'tk-x', token: RT_TOKEN, tokenSnippet: 'x', createdAt: '2026' }], members: [] }],
      spendGroups: [{ id: 'g-x', name: 'Parent', routerIds: [], limits: [], createdAt: '2026' }],
    } as any)
    // A model of a connection that is in neither the file nor the instance.
    doc.models.push({ id: 'ghost/m', connectionId: 'ghost', upstreamModelId: 'm', contextWindow: 1 })
    const res = await importDoc('admin', doc)
    expect(res.status, res.text).toBe(200)
    const skipped = Object.fromEntries(res.body.skipped.map((s: any) => [`${s.section}:${s.id}`, s.reason]))
    expect(skipped).toMatchObject({ 'spendGroups:g-parent': 'name_exists', 'models:ghost/m': 'reference_missing', 'spendGroups:g-child': 'reference_missing' })
    expect(res.body.tokensSkipped).toEqual([{ section: 'routers', owner: 'r-main', id: 'tk-main', code: 'token_in_use' }])
    expect(store.routers.find((r: any) => r.id === 'r-main').tokens).toEqual([])
    expect(store.routers.find((r: any) => r.id === 'r-other').tokens[0].token).toBe(RT_TOKEN)
    expect(store.experiments.map((e: any) => e.id)).toEqual(['e-ab'])
  })

  it('an existing element that differs is skipped as update_needs_replace (replace is in replace.test.ts)', async () => {
    const doc = await exportAll()
    store.routers.find((r: any) => r.id === 'r-main').timeoutMs = 1
    const res = await importDoc('admin', doc)
    expect(res.body.skipped).toEqual([{ section: 'routers', id: 'r-main', name: 'Main', reason: 'update_needs_replace' }])
    expect(store.routers.find((r: any) => r.id === 'r-main').timeoutMs).toBe(1)
    const p = await preview('admin', doc)
    for (const extra of [{ onConflict: 'merge' }, { resolutions: { 'routers:r-main': 'merge' } }]) {
      const r = await call('admin', 'POST', '/api/config/import', { document: doc, passphrase: PASS, baseRevision: p.body.baseRevision, ...extra })
      expect(r.status).toBe(400)
      expect(r.body.error).toBe('validation_failed')
    }
  })

  it('resolutions skip leaves an element out, and what points at it becomes reference_missing', async () => {
    const doc = await exportAll()
    reset()
    const res = await importDoc('admin', doc, { passphrase: PASS, resolutions: { 'routers:r-main': 'skip' } })
    expect(res.status, res.text).toBe(200)
    const skipped = Object.fromEntries(res.body.skipped.map((s: any) => [`${s.section}:${s.id}`, s.reason]))
    expect(skipped).toMatchObject({ 'routers:r-main': 'not_selected', 'routers:r-orch': 'reference_missing', 'experiments:e-ab': 'reference_missing' })
    expect(store.routers.map((r: any) => r.id)).toEqual(['r-pass'])
  })
})

describe('stale state and document errors write nothing (criteria 4, 5)', () => {
  it('a baseRevision the state no longer has is 409 config_import_stale', async () => {
    const doc = await exportAll()
    reset()
    const p = await preview('admin', doc)
    store.profiles = [{ id: 'p-new', kind: 'routing', label: 'New', version: 1, builtin: false, policies: [] }]
    events.length = 0
    const before = hashes()
    const res = await call('admin', 'POST', '/api/config/import', { document: doc, passphrase: PASS, baseRevision: p.body.baseRevision })
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ error: 'config_import_stale' })
    expect(res.body.baseRevision).not.toBe(p.body.baseRevision)
    expect(writes()).toEqual([])
    expect(hashes()).toEqual(before)
    expect(auditCalls().at(-1)).toMatchObject({ action: 'config:import', result: 'error', details: expect.objectContaining({ stale: true }) })
  })

  it('altered file, unknown version, wrong passphrase: the contract errors, no write', async () => {
    const doc = await exportAll()
    reset()
    const before = hashes()
    const altered = { ...doc, secrets: { ...doc.secrets, data: Buffer.from('tampered').toString('base64') } }
    const r1 = await call('admin', 'POST', '/api/config/import', { document: altered, passphrase: PASS, baseRevision: 'x' })
    expect([r1.status, r1.body.error]).toEqual([422, 'config_import_bad_passphrase'])
    const r2 = await call('admin', 'POST', '/api/config/import', { document: doc, passphrase: 'wrong-passphrase-000', baseRevision: 'x' })
    expect([r2.status, r2.body.error]).toEqual([422, 'config_import_bad_passphrase'])
    const r3 = await call('admin', 'POST', '/api/config/import', { document: { ...doc, version: 99 }, passphrase: PASS, baseRevision: 'x' })
    expect([r3.status, r3.body.error]).toEqual([422, 'config_import_unsupported'])
    const r4 = await call('admin', 'POST', '/api/config/import', { document: doc, passphrase: PASS })
    expect([r4.status, r4.body.error]).toEqual([400, 'validation_failed'])
    expect(writes()).toEqual([])
    expect(hashes()).toEqual(before)
  })

  it('two imports of the same file at once: one applies, the other is 409', async () => {
    const doc = await exportAll()
    reset()
    const p = await preview('admin', doc)
    const body = { document: doc, passphrase: PASS, baseRevision: p.body.baseRevision }
    const [x, y] = await Promise.all([call('admin', 'POST', '/api/config/import', body), call('admin', 'POST', '/api/config/import', body)])
    expect([x.status, y.status].sort()).toEqual([200, 409])
  })

  it('every error code of the import is in the shared contract', () => {
    for (const code of ['config_import_stale', 'config_import_failed', 'config_backup_failed']) expect(API_ERROR_CODES).toContain(code)
  })
})

describe('permissions and roles (criteria 6, 11)', () => {
  it('a role with config:import but without router:write: the router route refuses, the instance is as before', async () => {
    const doc = (await call('admin', 'POST', '/api/config/export', {})).body
    reset()
    const before = hashes()
    const res = await importDoc('importer', doc, {})
    expect(res.status, res.text).toBe(422)
    expect(res.body).toMatchObject({ error: 'config_import_failed', outcome: 'rolled_back', failed: { section: 'routers', step: 'POST', status: 403 } })
    expect(res.body.rolledBack.length).toBeGreaterThan(0)
    expect(res.body.notRolledBack).toEqual([])
    expect(hashes()).toEqual(before)
  })

  it('read only is 403; an operator cannot open secrets (403) but imports ignoring them (200)', async () => {
    const doc = await exportAll()
    reset()
    const v = await call('viewer', 'POST', '/api/config/import', { document: doc, ignoreSecrets: true, baseRevision: 'x' })
    expect([v.status, v.body.error]).toEqual([403, 'forbidden'])
    const o = await call('op', 'POST', '/api/config/import', { document: doc, passphrase: PASS, baseRevision: 'x' })
    expect(o.status).toBe(403)
    expect(o.body.message).toContain('config:secrets')
    expect(store.routers).toEqual([])
  })

  it('an operator with a limited assignment imports a new router, then reads and changes it', async () => {
    const doc = (await call('admin', 'POST', '/api/config/export', { sections: ['routers'] })).body
    doc.routers = [{ id: 'r-new', name: 'New one', models: [] }]
    reset()
    const res = await importDoc('op', doc, {})
    expect(res.status, res.text).toBe(200)
    expect((await call('op', 'GET', '/api/routers/r-new')).status).toBe(200)
    const put = await call('op', 'PUT', '/api/routers/r-new', { timeoutMs: 1000 })
    expect(put.status, put.text).toBe(200)
  })
})

describe('copies and undo (criteria 7, 9, 10)', () => {
  it('every file is copied before the first write', async () => {
    const doc = await exportAll()
    reset()
    const res = await importDoc('admin', doc)
    expect(res.status).toBe(200)
    const firstWrite = events.findIndex(e => e.startsWith('write:'))
    const copies = events.filter(e => e.startsWith('backup:'))
    expect(copies.sort()).toEqual(CONFIG_FILES.map(f => `backup:${f}`).sort())
    expect(events.slice(0, firstWrite).filter(e => e.startsWith('backup:'))).toHaveLength(copies.length)
    expect(res.body.backups).toHaveLength(6)
  })

  it('a copy that cannot be written stops the import before any write (500 config_backup_failed)', async () => {
    const doc = await exportAll()
    reset()
    vi.mocked(backupConfigFile).mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
    const p = await preview('admin', doc)
    const res = await call('admin', 'POST', '/api/config/import', { document: doc, passphrase: PASS, baseRevision: p.body.baseRevision })
    expect([res.status, res.body.error]).toEqual([500, 'config_backup_failed'])
    expect(writes()).toEqual([])
  })

  it('an error injected halfway: every file is as before (hash)', async () => {
    const doc = await exportAll()
    reset()
    const before = hashes()
    vi.mocked(injectForImport).mockImplementation(async (d, c, r) => (r.url === '/api/spend-groups' && r.method === 'POST' ? { statusCode: 500, payload: '{"error":"boom","message":"injected"}' } : realInject(d, c, r)))
    const res = await importDoc('admin', doc)
    expect(res.status).toBe(422)
    expect(res.body).toMatchObject({ outcome: 'rolled_back', failed: { section: 'spendGroups', status: 500, error: { error: 'boom' } } })
    expect(res.body.rolledBack.map((x: any) => x.section)).toEqual([...Array(3).fill('routers'), 'profiles', 'profiles', ...Array(4).fill('models'), ...Array(3).fill('connections')])
    expect(hashes()).toEqual(before)
  })

  it('an element someone changed after the import wrote it is not deleted: changed_since_import, with its copy', async () => {
    const doc = await exportAll()
    reset()
    vi.mocked(injectForImport).mockImplementation(async (d, c, r) => {
      if (r.url === '/api/spend-groups') {
        // Another user edits the router between its creation and the failure.
        store.routers.find((x: any) => x.id === 'r-pass').timeoutMs = 999
        return { statusCode: 500, payload: '{"error":"boom","message":"injected"}' }
      }
      return realInject(d, c, r)
    })
    const res = await importDoc('admin', doc)
    expect(res.body.outcome).toBe('partial')
    // What the kept router uses stays too: the routes refuse to delete a model in use and a connection with models.
    expect(res.body.notRolledBack).toEqual([
      { section: 'routers', id: 'r-pass', reason: 'changed_since_import', backup: '/home/x/config/routers.json.bak-import' },
      { section: 'models', id: 'oa/gpt', reason: 'delete_failed', status: 409, backup: '/home/x/config/instances.json.bak-import' },
      { section: 'connections', id: 'c-oa', reason: 'delete_failed', status: 409, backup: '/home/x/config/connections.json.bak-import' },
    ])
    expect(store.routers.map((r: any) => r.id)).toEqual(['r-pass'])
    expect(store.profiles).toEqual([])
    expect(res.body.notRolledBack.length + res.body.rolledBack.length).toBe(12)
  })

  it('a DELETE refused during the undo is delete_failed and the undo goes on', async () => {
    const doc = await exportAll()
    reset()
    vi.mocked(injectForImport).mockImplementation(async (d, c, r) => {
      if (r.url === '/api/spend-groups') return { statusCode: 500, payload: '{}' }
      if (r.method === 'DELETE' && r.url === '/api/profiles/p-opt') return { statusCode: 409, payload: '{"error":"profile_in_use"}' }
      return realInject(d, c, r)
    })
    const res = await importDoc('admin', doc)
    expect(res.body.outcome).toBe('partial')
    expect(res.body.notRolledBack).toEqual([{ section: 'profiles', id: 'p-opt', reason: 'delete_failed', status: 409, backup: '/home/x/config/profiles.json.bak-import' }])
    expect(store.profiles.map((p: any) => p.id)).toEqual(['p-opt'])
    expect(store.connections).toEqual([])
  })
})

describe('review findings', () => {
  it('a step that throws after its route wrote is undone with the rest', async () => {
    const doc = await exportAll()
    reset()
    const before = hashes()
    vi.mocked(injectForImport).mockImplementation(async (d, c, r) => {
      const res = await realInject(d, c, r)
      if (r.url === '/api/spend-groups') throw new Error('connection reset after the write')
      return res
    })
    const res = await importDoc('admin', doc)
    expect(res.status, res.text).toBe(422)
    expect(res.body.outcome).toBe('rolled_back')
    expect(res.body.rolledBack.map((x: any) => x.id)).toContain('g-parent')
    expect(hashes()).toEqual(before)
  })

  it('an unexpected error between steps still undoes what was created', async () => {
    const doc = await exportAll()
    reset()
    const before = hashes()
    const { readConfig } = await import('../config/loader.js')
    const real = vi.mocked(readConfig).getMockImplementation()!
    let created = false
    vi.mocked(injectForImport).mockImplementation(async (d, c, r) => { const res = await realInject(d, c, r); if (r.url === '/api/profiles') created = true; return res })
    vi.mocked(readConfig).mockImplementation(async (k: any) => {
      if (created && k === 'profiles') { created = false; throw new Error('disk read failed') }
      return real(k)
    })
    const res = await importDoc('admin', doc)
    vi.mocked(readConfig).mockImplementation(real)
    expect(res.status, res.text).toBe(422)
    expect(res.body.failed).toMatchObject({ section: 'profiles', status: 500 })
    expect(hashes()).toEqual(before)
  })

  it('a credential someone added to an imported connection keeps it from being deleted', async () => {
    const doc = (await call('admin', 'POST', '/api/config/export', {})).body
    reset()
    vi.mocked(injectForImport).mockImplementation(async (d, c, r) => {
      if (r.url === '/api/spend-groups') {
        store.connections.find((x: any) => x.id === 'c-mm').credentials = { apiKey: 'added-by-someone-else' }
        return { statusCode: 500, payload: '{}' }
      }
      return realInject(d, c, r)
    })
    const res = await importDoc('admin', doc, {})
    expect(res.body.notRolledBack).toContainEqual(expect.objectContaining({ section: 'connections', id: 'c-mm', reason: 'changed_since_import' }))
  })

  it('a resolution naming no element of the file is a 400, refused before the secrets are opened', async () => {
    const doc = await exportAll()
    reset()
    const p = await preview('admin', doc)
    const r = await call('admin', 'POST', '/api/config/import', { document: doc, passphrase: PASS, baseRevision: p.body.baseRevision, resolutions: { 'routers:r-main ': 'skip' } })
    expect([r.status, r.body.fields?.[0]?.path]).toEqual([400, 'resolutions.routers:r-main '])
    const spy = vi.spyOn(await import('./crypto.js'), 'openSecrets')
    const rep = await call('admin', 'POST', '/api/config/import', { document: doc, passphrase: PASS, baseRevision: p.body.baseRevision, resolutions: { 'routers:nope': 'replace' } })
    expect(rep.status).toBe(400)
    expect(spy).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
  })
})

describe('audit and secrets (criterion 8)', () => {
  it('config:import audited with counts, copies and outcome; the passphrase in no audit, log line or answer', async () => {
    const doc = await exportAll()
    const outcomes: number[] = []
    // 200 unchanged, 409 stale, 422 wrong passphrase, 403, 400.
    outcomes.push((await importDoc('admin', doc)).status)
    outcomes.push((await call('admin', 'POST', '/api/config/import', { document: doc, passphrase: PASS, baseRevision: 'old' })).status)
    outcomes.push((await call('admin', 'POST', '/api/config/import', { document: doc, passphrase: `${PASS}x`, baseRevision: 'x' })).status)
    outcomes.push((await call('op', 'POST', '/api/config/import', { document: doc, passphrase: PASS, baseRevision: 'x' })).status)
    outcomes.push((await call('admin', 'POST', '/api/config/import', { document: doc, passphrase: PASS, baseRevision: 'x', onConflict: 'merge' })).status)
    reset()
    const created = await importDoc('admin', doc)
    outcomes.push(created.status)
    vi.mocked(injectForImport).mockImplementation(async (d, c, r) => (r.url === '/api/experiments' ? { statusCode: 500, payload: '{}' } : realInject(d, c, r)))
    reset()
    const failed = await importDoc('admin', doc)
    outcomes.push(failed.status)
    expect(outcomes).toEqual([200, 409, 422, 403, 400, 200, 422])
    const success = auditCalls().filter(c => c.action === 'config:import' && c.result === 'success').at(-1)
    expect(success.details).toMatchObject({ sections: doc.sections, onConflict: 'skip', replace: 0, withSecrets: true, outcome: 'success', counts: expect.objectContaining({ applied: 15 }) })
    expect(success.details.backups).toHaveLength(6)
    const error = auditCalls().filter(c => c.action === 'config:import' && c.result === 'error').at(-1)
    expect(error.details).toMatchObject({ outcome: 'rolled_back', failed: { section: 'experiments', step: 'POST', status: 500 } })
    const everything = JSON.stringify(vi.mocked(logAudit).mock.calls) + logLines.join('') + created.text + failed.text
    expect(everything).not.toContain(PASS)
    for (const secret of [RT_TOKEN, EX_TOKEN, 'sk-oa-SECRET-1', 'sk-mm-SECRET-3']) expect(JSON.stringify(vi.mocked(logAudit).mock.calls) + created.text + failed.text).not.toContain(secret)
    expect(vi.mocked(writeConfig)).toHaveBeenCalled()
  })
})
