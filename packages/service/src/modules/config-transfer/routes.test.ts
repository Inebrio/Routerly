import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'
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
  return { ...real, sealSecrets: vi.fn(real.sealSecrets) }
})

import { apiRoutes } from '../api/api.js'
import { verifyToken } from '../auth/jwt.js'
import { logAudit } from '../audit/logger.js'
import { KdfBusyError, openSecrets, sealSecrets } from './crypto.js'
import { PASSPHRASE_LOG_REDACT } from './routes.js'
import { audienceOf, authenticateToken } from '../tokens/tokens.js'

const PASS = 'a-long-passphrase-123'
const KNOWN = ['sk-openai-KNOWN', 'AKIA-KNOWN', 'aws-secret-KNOWN', 'sk-rt-r1-KNOWN', 'sk-rt-r2-KNOWN', 'sk-ex-KNOWN']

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
  ]
  store.instances = [{ id: 'm1', connectionId: 'c1', upstreamModelId: 'gpt', contextWindow: 1000 }]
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
    expect(t.body).toEqual({ error: 'forbidden', message: 'Required permission: config:secrets' })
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
