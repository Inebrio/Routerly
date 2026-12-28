import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'
import { API_ERROR_CODES } from '@routerly/shared'
import { Writable } from 'node:stream'

// In-memory stand-in for the config store (same pattern as spend-groups.test.ts).
const store: Record<string, any> = {}
vi.mock('../config/loader.js', () => {
  class ConfigUpdateAbort extends Error {
    constructor(public readonly status: number, public readonly body: unknown) { super('abort') }
  }
  return {
    ConfigUpdateAbort,
    readConfig: vi.fn(async (k: string) => store[k] ?? []),
    writeConfig: vi.fn(),
    getOrCreateSecret: vi.fn(),
    updateConfig: vi.fn(async (k: string, fn: (c: any[]) => any) => { const next = await fn(store[k] ?? []); store[k] = next; return next }),
  }
})
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'test-jwt'),
  verifyToken: vi.fn(),
  generateRawToken: vi.fn(() => 'raw-refresh-token-xxxx'),
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../lib/crypto-cred.js', () => ({
  encryptCredential: vi.fn((v: string) => `enc:${v}`),
  decryptCredential: vi.fn((v: string) => { if (v === 'BROKEN') throw new Error('bad tag'); return `plain-${v}` }),
  loadCredentialKey: vi.fn(),
}))
vi.mock('../tokens/tokens.js', async (orig) => {
  const real = await orig<typeof import('../tokens/tokens.js')>()
  return { ...real, audienceOf: vi.fn(real.audienceOf), authenticateToken: vi.fn(real.authenticateToken), recordTokenUse: vi.fn() }
})
vi.mock('./crypto.js', async (orig) => {
  const real = await orig<typeof import('./crypto.js')>()
  return { ...real, sealSecrets: vi.fn(real.sealSecrets), openSecrets: vi.fn(real.openSecrets) }
})

import { apiRoutes } from '../api/api.js'
import { verifyToken } from '../auth/jwt.js'
import { logAudit } from '../audit/logger.js'
import { readConfig, updateConfig, writeConfig } from '../config/loader.js'
import { KdfBusyError, openSecrets, sealSecrets } from './crypto.js'
import { PASSPHRASE_LOG_REDACT } from './routes.js'
import { audienceOf, authenticateToken } from '../tokens/tokens.js'

const PASS = 'a-long-passphrase-123'
const KNOWN = ['sk-openai-KNOWN', 'AKIA-KNOWN', 'aws-secret-KNOWN', 'sk-rt-r1-KNOWN', 'sk-rt-r2-KNOWN', 'sk-ex-KNOWN', 'sk-c3-KNOWN']

function as(roleId: string, extra: Record<string, unknown> = {}) {
  vi.mocked(verifyToken).mockReturnValue({ sub: 'u' } as any)
  store.users = [{ id: 'u', email: 'u@x.io', roleId, routerIds: [], ...extra }]
  return { authorization: 'Bearer valid' }
}
function withPerms(...perms: string[]) {
  store.roles = [{ id: 'custom', name: 'Custom', permissions: perms }]
  return as('custom')
}

beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k]
  store.settings = {}
  store.connections = [
    { id: 'c1', providerId: 'openai', label: 'OpenAI', enabled: true, credentials: { apiKey: 'sk-openai-KNOWN' } },
    { id: 'c2', providerId: 'bedrock', label: 'AWS', enabled: true, credentials: { awsAccessKeyId: 'AKIA-KNOWN', awsSecretAccessKey: 'aws-secret-KNOWN', awsRegion: 'eu-west-1' } },
    // A label typed by hand: the catalog import names its models `<label>/<upstream>` (connections.ts, catalog/sync.ts).
    { id: 'c3', providerId: 'openai', label: 'TypeSafe AI – modelli decisionali', enabled: true, credentials: { apiKey: 'sk-c3-KNOWN' } },
    // The dedicated connection of a model created from the dashboard: `conn-for-<model id>`, the id is free text (api.ts).
    { id: 'conn-for-TypeSafe AI – modelli decisionali/gpt-4o-mini', providerId: 'openai', label: 'Dedicated', enabled: true, credentials: { apiKey: 'sk-c3-KNOWN' } },
  ]
  store.instances = [
    { id: 'm1', connectionId: 'c1', upstreamModelId: 'gpt', contextWindow: 1000 },
    { id: 'TypeSafe AI – modelli decisionali/jev-latest', connectionId: 'c3', upstreamModelId: 'jev-latest', contextWindow: 1000 },
  ]
  store.routers = [
    { id: 'r1', name: 'One', tokens: [{ id: 't1', token: 'sk-rt-r1-KNOWN', createdAt: '2026' }], members: [], models: [] },
    { id: 'r2', name: 'Two', tokens: [{ id: 't2', token: 'sk-rt-r2-KNOWN', createdAt: '2026' }], members: [], models: [] },
  ]
  store.experiments = [
    { id: 'e1', name: 'AB', rotation: 'random', variants: [{ id: 'v1', routerId: 'r1' }, { id: 'v2', routerId: 'r2' }], tokens: [{ id: 'et1', token: 'sk-ex-KNOWN', createdAt: '2026' }], createdAt: '2026' },
  ]
  store.spendGroups = [{ id: 'g1', name: 'G', routerIds: ['r1'], limits: [], createdAt: '2026' }]
  store.profiles = [{ id: 'p1', kind: 'routing', label: 'Mine', version: 1, builtin: false, policies: [], selector: 'x', fallbackStrategy: 'y' }]
})
afterEach(() => vi.clearAllMocks())

let logLines: string[] = []
async function app() {
  logLines = []
  const stream = new Writable({ write(chunk, _e, cb) { logLines.push(chunk.toString()); cb() } })
  const a = Fastify({ logger: { level: 'trace', stream, redact: { paths: PASSPHRASE_LOG_REDACT, censor: '[redacted]' } } })
  // The worst case: something logs the whole body and headers of every request.
  a.addHook('preHandler', async (req) => { req.log.info({ body: req.body, headers: req.headers }, 'request seen') })
  await a.register(apiRoutes)
  await a.ready()
  return a
}

async function post(headers: Record<string, string>, payload: unknown = {}) {
  const a = await app()
  const res = await a.inject({ method: 'POST', url: '/api/config/export', headers, payload: payload as object })
  await a.close()
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, text: res.body, headers: res.headers }
}

const auditCalls = () => vi.mocked(logAudit).mock.calls.map(c => c[0] as any)

describe('permissions by role', () => {
  it('admin exports (200), with and without secrets', async () => {
    expect((await post(as('admin'))).status).toBe(200)
    expect((await post(as('admin'), { includeTokens: true, includeCredentials: true, passphrase: PASS })).status).toBe(200)
  })

  it('operator exports without secrets but gets 403 on includeTokens and includeCredentials', async () => {
    expect((await post(as('operator'))).status).toBe(200)
    const t = await post(as('operator'), { includeTokens: true, passphrase: PASS })
    expect(t.status).toBe(403)
    expect(t.body).toEqual({ error: 'forbidden', message: 'Required permission: config:secrets', params: { permission: 'config:secrets' } })
    expect((await post(as('operator'), { includeCredentials: true, passphrase: PASS })).status).toBe(403)
  })

  it('viewer (read only) gets 403 on the export', async () => {
    const r = await post(as('viewer'))
    expect(r.status).toBe(403)
    expect(r.body.message).toBe('Required permission: config:export')
  })

  it('without a session the export is 401', async () => {
    expect((await post({}, { includeTokens: true, passphrase: PASS })).status).toBe(401)
  })

  it('a custom role does not get the new permissions by itself', async () => {
    expect((await post(withPerms('router:read', 'connections:read', 'connections:manage'))).status).toBe(403)
  })
})

describe('sections the caller cannot read', () => {
  it('are refused with 403 naming the missing permission', async () => {
    const h = withPerms('config:export', 'router:read')
    const r = await post(h, { sections: ['routers', 'connections'] })
    expect(r.status).toBe(403)
    expect(r.body.message).toBe('Required permission: connections:read')
    expect(r.body.fields).toEqual([{ path: 'sections.connections', message: 'requires connections:read' }])
    expect((await post(h, { sections: ['routers'] })).status).toBe(200)
    // The default asks for every section, so the same caller is refused.
    expect((await post(h)).status).toBe(403)
  })
})

describe('default export', () => {
  it('has the header, every section and no token or key', async () => {
    const r = await post(as('admin'))
    expect(r.body).toMatchObject({ format: 'routerly-config', version: 1 })
    expect(typeof r.body.routerlyVersion).toBe('string')
    expect(Object.keys(r.body)).toEqual(['format', 'version', 'exportedAt', 'routerlyVersion', 'sections', 'connections', 'models', 'spendGroups', 'profiles', 'routers', 'experiments'])
    expect(r.body.sections).toEqual(['connections', 'models', 'spendGroups', 'profiles', 'routers', 'experiments'])
    expect(r.headers['content-disposition']).toMatch(/^attachment; filename="routerly-config-\d{4}-\d{2}-\d{2}\.json"$/)
    for (const v of KNOWN) expect(r.text).not.toContain(v)
    expect(r.body).not.toHaveProperty('secrets')
    expect(r.headers['cache-control']).toBe('no-store')
  })
})

describe('export with secrets', () => {
  it('decrypts only with the right passphrase and holds the asked secrets', async () => {
    const r = await post(as('admin'), { includeTokens: true, includeCredentials: true, passphrase: PASS })
    for (const v of KNOWN) expect(r.text).not.toContain(v)
    expect(r.body.secrets.contains).toEqual({ tokens: true, credentials: true })
    await expect(openSecrets(r.body, 'another-passphrase')).rejects.toThrow()
    await expect(openSecrets({ ...r.body, exportedAt: '2020-01-01T00:00:00.000Z' }, PASS)).rejects.toThrow()
    const p = await openSecrets(r.body, PASS)
    expect(Object.values(p.routerTokens!).flat().map(t => t.token)).toEqual(['sk-rt-r1-KNOWN', 'sk-rt-r2-KNOWN'])
    expect(p.experimentTokens!.e1![0]!.token).toBe('sk-ex-KNOWN')
    expect(p.connectionCredentials!.c1).toEqual({ apiKey: 'sk-openai-KNOWN' })
  })

  it('scoped user with config:secrets gets no router or experiment token outside scope', async () => {
    store.roles = [{ id: 'custom', name: 'C', permissions: ['config:export', 'config:secrets', 'router:read', 'experiments:read'] }]
    const h = as('custom', { routerIds: ['r1'] })
    const r = await post(h, { sections: ['routers', 'experiments'], includeTokens: true, passphrase: PASS })
    expect(r.status).toBe(200)
    expect(r.body.routers.map((x: any) => x.id)).toEqual(['r1'])
    const p = await openSecrets(r.body, PASS)
    expect(Object.keys(p.routerTokens!)).toEqual(['r1'])
    expect(p.experimentTokens).toEqual({})
  })

  it('two exports with secrets at the same time: the second waits its turn', async () => {
    const a = await app()
    const body = { includeTokens: true, passphrase: PASS }
    const [x, y] = await Promise.all([
      a.inject({ method: 'POST', url: '/api/config/export', headers: as('admin'), payload: body }),
      a.inject({ method: 'POST', url: '/api/config/export', headers: as('admin'), payload: body }),
    ])
    await a.close()
    expect([x.statusCode, y.statusCode]).toEqual([200, 200])
  })

  it('a busy slot is a 429 config_transfer_busy with Retry-After', async () => {
    vi.mocked(sealSecrets).mockRejectedValueOnce(new KdfBusyError())
    const r = await post(as('admin'), { includeTokens: true, passphrase: PASS })
    expect(r.status).toBe(429)
    expect(r.body.error).toBe('config_transfer_busy')
    expect(r.headers['retry-after']).toBe('30')
  })
})

describe('unreadable credential', () => {
  it('answers 422 config_credential_unreadable, no document, audited as error', async () => {
    store.connections.push({ id: 'c3', providerId: 'openai-oauth', label: 'OAuth', enabled: true, credentials: { oauthEnc: 'BROKEN' } })
    const r = await post(as('admin'), { includeCredentials: true, passphrase: PASS })
    expect(r.status).toBe(422)
    expect(r.body).toEqual({
      error: 'config_credential_unreadable',
      message: 'A stored credential cannot be decrypted on this instance',
      fields: [{ path: 'connections.c3', message: 'credential unreadable' }],
    })
    expect(r.body).not.toHaveProperty('format')
    expect(auditCalls().find(e => e.action === 'config:export')).toMatchObject({ result: 'error', details: { connectionId: 'c3', withSecrets: true } })
  })
})

describe('personal access token', () => {
  it('acts with scope ∩ role: without config:secrets in its scope, 200 without secrets and 403 with', async () => {
    vi.mocked(audienceOf).mockReturnValueOnce('api' as any).mockReturnValueOnce('api' as any)
    const pat = {
      ok: true, user: { id: 'u', email: 'u@x.io', roleId: 'admin', routerIds: [] },
      token: { id: 'pat1' }, permissions: ['config:export', 'connections:read'],
    } as any
    vi.mocked(authenticateToken).mockResolvedValueOnce(pat).mockResolvedValueOnce(pat)
    const h = { authorization: 'Bearer pat-token' }
    store.users = [{ id: 'u', email: 'u@x.io', roleId: 'admin', routerIds: [] }]
    expect((await post(h, { sections: ['connections'] })).status).toBe(200)
    const denied = await post(h, { sections: ['connections'], includeCredentials: true, passphrase: PASS })
    expect(denied.status).toBe(403)
    expect(denied.body.message).toBe('Required permission: config:secrets')
  })
})

describe('validation', () => {
  it('a passphrase shorter than 12 characters is a 400 on passphrase, counted in code points', async () => {
    const r = await post(as('admin'), { includeTokens: true, passphrase: 'short-11chr' })
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ error: 'validation_failed', fields: [{ path: 'passphrase' }] })
    // An emoji is two UTF-16 units: with .length 6 of them would pass.
    expect((await post(as('admin'), { includeTokens: true, passphrase: '🔐'.repeat(11) })).status).toBe(400)
    expect((await post(as('admin'), { includeTokens: true, passphrase: '🔐'.repeat(12) })).status).toBe(200)
  })

  it('an empty section is present as [] and listed in sections', async () => {
    store.spendGroups = []
    const r = await post(as('admin'), { sections: ['spendGroups'] })
    expect(r.body.sections).toEqual(['spendGroups'])
    expect(r.body.spendGroups).toEqual([])
  })

  it('secrets without a passphrase, a passphrase without secrets, unknown fields and sections are 400', async () => {
    const h = as('admin')
    expect((await post(h, { includeTokens: true })).body.fields[0].path).toBe('passphrase')
    expect((await post(h, { passphrase: PASS })).status).toBe(400)
    expect((await post(h, { sections: ['users'] })).status).toBe(400)
    expect((await post(h, { sections: [] })).status).toBe(400)
    expect((await post(h, { includeTokens: true, passphrase: PASS, extra: 1 })).status).toBe(400)
    expect((await post(h, { sections: ['models'], includeTokens: true, passphrase: PASS })).body.fields[0].path).toBe('includeTokens')
    expect((await post(h, { sections: ['routers'], includeCredentials: true, passphrase: PASS })).body.fields[0].path).toBe('includeCredentials')
  })
})

describe('audit and logs', () => {
  it('records config:export with sections and withSecrets', async () => {
    await post(as('admin'), { sections: ['routers'], includeTokens: true, passphrase: PASS })
    const entry = auditCalls().find(e => e.action === 'config:export')
    expect(entry).toMatchObject({ result: 'success', details: { sections: ['routers'], withSecrets: true, includeTokens: true, includeCredentials: false } })
    await post(as('admin'))
    expect(auditCalls().filter(e => e.action === 'config:export').at(-1).details).toMatchObject({ withSecrets: false })
  })

  it('the passphrase never appears in audit, logs or response, whatever the outcome', async () => {
    const cases: Array<[() => Record<string, string>, unknown, number]> = [
      [() => as('admin'), { includeTokens: true, passphrase: PASS }, 200],
      [() => ({}), { includeTokens: true, passphrase: PASS }, 401],
      [() => as('operator'), { includeTokens: true, passphrase: PASS }, 403],
      [() => as('admin'), { includeTokens: true, passphrase: 'short-' + 'x'.repeat(4) }, 400],
      [() => { store.connections.push({ id: 'cx', providerId: 'openai-oauth', label: 'X', enabled: true, credentials: { oauthEnc: 'BROKEN' } }); return as('admin') }, { includeCredentials: true, passphrase: PASS + '-422' }, 422],
      [() => ({ ...as('admin'), 'x-routerly-passphrase': PASS }), { includeTokens: true, passphrase: PASS }, 429],
    ]
    for (const [headers, body, status] of cases) {
      if (status === 429) vi.mocked(sealSecrets).mockRejectedValueOnce(new KdfBusyError())
      vi.mocked(logAudit).mockClear()
      const r = await post(headers(), body)
      expect(r.status).toBe(status)
      const secret = (body as any).passphrase as string
      expect(r.text).not.toContain(secret)
      expect(JSON.stringify(auditCalls())).not.toContain(secret)
      expect(logLines.length).toBeGreaterThan(0)
      expect(logLines.join('\n')).not.toContain(secret)
      expect(logLines.join('\n')).toContain('[redacted]')
    }
  })
})

// ── Import preview (ROUT-1318) ──────────────────────────────────────────────────────────────────────────────────────

async function previewRaw(headers: Record<string, string>, payload: string | object) {
  const a = await app()
  const res = await a.inject({ method: 'POST', url: '/api/config/import/preview', headers: { 'content-type': 'application/json', ...headers }, payload: payload as any })
  await a.close()
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, text: res.body, headers: res.headers }
}
const preview = (headers: Record<string, string>, body: object) => previewRaw(headers, body)
/** A real export of this instance, with every secret when asked. */
async function exported(withSecrets = false) {
  const r = await post(as('admin'), withSecrets ? { includeTokens: true, includeCredentials: true, passphrase: PASS } : {})
  expect(r.status).toBe(200)
  vi.mocked(logAudit).mockClear()
  return r.body
}

describe('import preview: permissions by role', () => {
  it('admin previews with and without secrets (200)', async () => {
    const plain = await preview(as('admin'), { document: await exported() })
    expect(plain.status).toBe(200)
    expect(plain.body.secrets).toBe('none')
    const sealed = await preview(as('admin'), { document: await exported(true), passphrase: PASS })
    expect(sealed.status).toBe(200)
    expect(sealed.body.secrets).toBe('opened')
    expect(sealed.headers['cache-control']).toBe('no-store')
  })

  it('operator: 200 without secrets, 403 config:secrets opening them, 200 ignoring them', async () => {
    const doc = await exported(true)
    expect((await preview(as('operator'), { document: await exported() })).status).toBe(200)
    const denied = await preview(as('operator'), { document: doc, passphrase: PASS })
    expect(denied.status).toBe(403)
    expect(denied.body).toEqual({ error: 'forbidden', message: 'Required permission: config:secrets', params: { permission: 'config:secrets' } })
    const ignored = await preview(as('operator'), { document: doc, ignoreSecrets: true })
    expect(ignored.status).toBe(200)
    expect(ignored.body.secrets).toBe('ignored')
    expect(ignored.body.items.every((i: any) => i.tokens === undefined)).toBe(true)
  })

  it('read only (viewer) is 403 config:import; no session is 401', async () => {
    const doc = await exported()
    const r = await preview(as('viewer'), { document: doc })
    expect(r.status).toBe(403)
    expect(r.body.message).toBe('Required permission: config:import')
    expect((await preview({}, { document: doc })).status).toBe(401)
  })

  it('a custom role with config:import but without the read permission of a section of the file is 403 naming it', async () => {
    const doc = await exported()
    const r = await preview(withPerms('config:import', 'router:read', 'profiles:read', 'spend-groups:read', 'experiments:read'), { document: doc })
    expect(r.status).toBe(403)
    expect(r.body.fields).toEqual([{ path: 'document.sections.connections', message: 'requires connections:read' }, { path: 'document.sections.models', message: 'requires connections:read' }])
    const routersOnly = { ...doc, sections: ['routers'], connections: undefined, models: undefined, spendGroups: undefined, profiles: undefined, experiments: undefined }
    expect((await preview(withPerms('config:import', 'router:read'), { document: routersOnly })).status).toBe(200)
  })

  it('a personal access token acts with its own permissions', async () => {
    const doc = await exported()
    vi.mocked(audienceOf).mockReturnValueOnce('api' as any).mockReturnValueOnce('api' as any)
    const pat = (permissions: string[]) => ({ ok: true, user: { id: 'u', email: 'u@x.io', roleId: 'admin', routerIds: [] }, token: { id: 'pat1' }, permissions }) as any
    vi.mocked(authenticateToken).mockResolvedValueOnce(pat(['config:import', 'connections:read'])).mockResolvedValueOnce(pat(['connections:read']))
    store.users = [{ id: 'u', email: 'u@x.io', roleId: 'admin', routerIds: [] }]
    const connectionsOnly = { ...doc, sections: ['connections'], models: undefined, spendGroups: undefined, profiles: undefined, routers: undefined, experiments: undefined }
    expect((await preview({ authorization: 'Bearer pat-token' }, { document: connectionsOnly })).status).toBe(200)
    expect((await preview({ authorization: 'Bearer pat-token' }, { document: connectionsOnly })).status).toBe(403)
  })
})

describe('import preview: answer', () => {
  it('export then preview on the same instance is all unchanged, tokens included', async () => {
    const r = await preview(as('admin'), { document: await exported(true), passphrase: PASS })
    expect(r.body.counts).toEqual({ create: 0, update: 0, unchanged: 11, conflict: 0 })
    expect(r.body.baseRevision).toMatch(/^[0-9a-f]{64}$/)
    for (const v of KNOWN) expect(r.text).not.toContain(v)
  })

  it('a router outside the caller scope is not_in_scope and shows nothing of it', async () => {
    const doc = await exported()
    doc.routers[1].name = 'Changed elsewhere'
    store.roles = [{ id: 'custom', name: 'C', permissions: ['config:import', 'router:read'] }]
    const r = await preview(as('custom', { routerIds: ['r1'] }), { document: { ...doc, sections: ['routers'], connections: undefined, models: undefined, spendGroups: undefined, profiles: undefined, experiments: undefined } })
    expect(r.body.items.find((i: any) => i.id === 'r2')).toEqual({ section: 'routers', id: 'r2', name: 'Changed elsewhere', action: 'conflict', code: 'not_in_scope', detail: [{ path: 'id', message: 'router outside your assignment' }] })
  })
})

describe('import preview: errors', () => {
  const FIXED = { error: 'config_import_bad_passphrase', message: 'The passphrase is wrong or the file was changed after the export' }

  it('secrets without passphrase or ignoreSecrets, a passphrase without secrets, both at once: 400', async () => {
    const sealed = await exported(true)
    const r = await preview(as('admin'), { document: sealed })
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ error: 'validation_failed', fields: [{ path: 'passphrase' }] })
    expect((await preview(as('admin'), { document: await exported(), passphrase: PASS })).body.fields[0].path).toBe('passphrase')
    expect((await preview(as('admin'), { document: sealed, passphrase: PASS, ignoreSecrets: true })).status).toBe(400)
    expect((await preview(as('admin'), {})).body.fields[0].path).toBe('document')
    expect((await preview(as('admin'), { document: sealed, extra: 1 })).status).toBe(400)
  })

  it('wrong passphrase and altered file are the same 422', async () => {
    const doc = await exported(true)
    expect(await preview(as('admin'), { document: doc, passphrase: 'another-passphrase' })).toMatchObject({ status: 422, body: FIXED })
    const data = Buffer.from(doc.secrets.data, 'base64'); data[0] = data[0]! ^ 1
    expect(await preview(as('admin'), { document: { ...doc, secrets: { ...doc.secrets, data: data.toString('base64') } }, passphrase: PASS })).toMatchObject({ status: 422, body: FIXED })
    expect(await preview(as('admin'), { document: { ...doc, exportedAt: '2020-01-01T00:00:00.000Z' }, passphrase: PASS })).toMatchObject({ status: 422, body: FIXED })
  })

  it('unknown version and KDF beyond the limits are 422 config_import_unsupported', async () => {
    const doc = await exported(true)
    expect((await preview(as('admin'), { document: { ...doc, version: 99 }, passphrase: PASS })).body.error).toBe('config_import_unsupported')
    const r = await preview(as('admin'), { document: { ...doc, secrets: { ...doc.secrets, kdf: { ...doc.secrets.kdf, N: 2 ** 21 } } }, passphrase: PASS })
    expect(r).toMatchObject({ status: 422, body: { error: 'config_import_unsupported' } })
  })

  it('a body over 10 MB is 413 payload_too_large in the error contract; broken JSON is 400', async () => {
    const big = JSON.stringify({ document: { format: 'routerly-config', pad: 'x'.repeat(10 * 1024 * 1024) } })
    const r = await previewRaw(as('admin'), big)
    expect(r.status).toBe(413)
    expect(r.body).toEqual({ error: 'payload_too_large', message: 'The request is larger than 10 MB' })
    const broken = await previewRaw(as('admin'), '{"document": {"format": ')
    expect(broken.status).toBe(400)
    expect(broken.body).toEqual({ error: 'validation_failed', message: 'body: not valid JSON', fields: [{ path: 'body', message: 'not valid JSON' }] })
  })

  it('every error code of the preview is in the shared contract', () => {
    for (const code of ['config_import_unsupported', 'config_import_bad_passphrase', 'payload_too_large', 'config_transfer_busy', 'validation_failed']) {
      expect(API_ERROR_CODES).toContain(code)
    }
  })

  it('a secrets block that opens but holds another shape is 422 unsupported, not a crash', async () => {
    const doc = await exported()
    const head = { format: doc.format, version: doc.version, exportedAt: doc.exportedAt, routerlyVersion: doc.routerlyVersion, sections: doc.sections }
    const secrets = await sealSecrets(head, { tokens: true, credentials: false }, { routerTokens: { r1: 'not a list' } } as any, PASS)
    expect(await preview(as('admin'), { document: { ...doc, secrets }, passphrase: PASS })).toMatchObject({ status: 422, body: { error: 'config_import_unsupported' } })
  })

  it('a busy slot is 429 config_transfer_busy with Retry-After', async () => {
    const doc = await exported(true)
    vi.mocked(openSecrets).mockRejectedValueOnce(new KdfBusyError())
    const r = await preview(as('admin'), { document: doc, passphrase: PASS })
    expect(r.status).toBe(429)
    expect(r.body.error).toBe('config_transfer_busy')
    expect(r.headers['retry-after']).toBe('30')
  })
})

describe('import preview: nothing is written, the passphrase never shows', () => {
  it('in every outcome: no write, no success audit, the store unchanged; the passphrase in no log line or answer', async () => {
    const sealed = await exported(true)
    const cases: Array<[string, () => Record<string, string>, object, number]> = [
      ['opened', () => as('admin'), { document: sealed, passphrase: PASS }, 200],
      ['no session', () => ({}), { document: sealed, passphrase: PASS }, 401],
      ['operator', () => as('operator'), { document: sealed, passphrase: PASS }, 403],
      ['wrong', () => as('admin'), { document: sealed, passphrase: PASS + '-wrong' }, 422],
      ['busy', () => ({ ...as('admin'), 'x-routerly-passphrase': PASS }), { document: sealed, passphrase: PASS }, 429],
      ['plain', () => as('admin'), { document: { ...sealed, secrets: undefined } }, 200],
    ]
    for (const [label, headers, body, status] of cases) {
      if (status === 429) vi.mocked(openSecrets).mockRejectedValueOnce(new KdfBusyError())
      const h = headers() // sets the caller in the store first
      const before = structuredClone(store)
      vi.mocked(logAudit).mockClear(); vi.mocked(writeConfig).mockClear(); vi.mocked(updateConfig).mockClear()
      const r = await preview(h, body)
      expect(r.status, label).toBe(status)
      expect(vi.mocked(writeConfig), label).not.toHaveBeenCalled()
      expect(vi.mocked(updateConfig), label).not.toHaveBeenCalled()
      expect(auditCalls().filter(e => e.result === 'success'), label).toEqual([])
      expect(store, label).toEqual(before)
      const secret = (body as any).passphrase as string | undefined
      if (secret) {
        expect(r.text, label).not.toContain(secret)
        expect(logLines.join('\n'), label).not.toContain(secret)
        expect(logLines.join('\n'), label).toContain('[redacted]')
      }
    }
    expect(vi.mocked(readConfig)).toHaveBeenCalled()
  })
})
