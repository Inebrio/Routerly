import { describe, it, expect, vi, afterAll } from 'vitest'
import Fastify from 'fastify'
import { Writable } from 'node:stream'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * ROUT-1025: a file with secrets moves between two instances, each with its own configuration directory and signing
 * secret. Real loader, credential cipher, routes and proxy authentication; only the session and the network are faked.
 */
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(), verifyToken: vi.fn(() => ({ sub: 'admin' })), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../catalog/sync.js', async (orig) => ({ ...(await orig<object>()), syncModelsFromCatalog: vi.fn(), syncConnectionsFromCatalog: vi.fn(async () => ({ added: [], unavailable: [], restored: [], skipped: [], catalogAvailable: false })) }))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))

const PASS = 'two-instances-passphrase-01'
const RT_TOKEN = 'sk-rt-moved-between-instances-0001'
const API_KEY = 'sk-oa-PLAIN-SECRET-api-key'
const OAUTH = 'sk-ant-oat01-PLAIN-SECRET-oauth-token'

const homes: string[] = []
const previousHome = process.env['ROUTERLY_HOME']
afterAll(async () => {
  if (previousHome === undefined) delete process.env['ROUTERLY_HOME']
  else process.env['ROUTERLY_HOME'] = previousHome
  await Promise.all(homes.map(h => rm(h, { recursive: true, force: true })))
})

/** A service instance of its own: modules are reloaded so paths and the credential key belong to its directory. */
async function boot() {
  vi.resetModules()
  const home = await mkdtemp(join(tmpdir(), 'rtr-transfer-'))
  homes.push(home)
  process.env['ROUTERLY_HOME'] = home
  const loader = await import('../config/loader.js')
  const cred = await import('../../lib/crypto-cred.js')
  const audit = await import('../audit/logger.js')
  const { apiRoutes } = await import('../api/api.js')
  const { default: authPlugin } = await import('../auth/auth.js')
  const { PASSPHRASE_LOG_REDACT } = await import('./routes.js')
  await loader.initConfigDirs()
  await cred.loadCredentialKey()
  await loader.writeConfig('users', [{ id: 'admin', email: 'a@x', roleId: 'admin', routerIds: [], passwordHash: 'x' }])
  const logs: string[] = []
  const stream = new Writable({ write(chunk, _e, cb) { logs.push(chunk.toString()); cb() } })
  const app = Fastify({ logger: { level: 'trace', stream, redact: { paths: PASSPHRASE_LOG_REDACT, censor: '[redacted]' } } })
  await app.register(authPlugin)
  await app.register(apiRoutes)
  app.get('/v1/probe', async (req) => ({ routerId: req.router.id }))
  await app.ready()
  const post = async (url: string, payload: object) => {
    const res = await app.inject({ method: 'POST', url, headers: { authorization: 'Bearer session' }, payload })
    return { status: res.statusCode, body: res.json(), text: res.body }
  }
  return { home, loader, cred, audit, app, logs, post }
}

describe('a configuration with secrets moves to another instance', () => {
  it('keeps ids, makes tokens and credentials work there, and leaves no secret in logs or audit', async () => {
    const a = await boot()
    await a.loader.writeConfig('connections', [
      { id: 'c-oa', providerId: 'openai', label: 'OpenAI', enabled: true, catalogSync: false, credentials: { apiKey: API_KEY } },
      { id: 'c-claude', providerId: 'anthropic-oauth', label: 'Claude', enabled: true, catalogSync: false, credentials: { oauthEnc: a.cred.encryptCredential(OAUTH) } },
    ])
    await a.loader.writeConfig('instances', [
      { id: 'oa/gpt', connectionId: 'c-oa', upstreamModelId: 'gpt-4o', contextWindow: 128000, enabled: true, cost: { inputPerMillion: 1, outputPerMillion: 2 } },
    ])
    await a.loader.writeConfig('routers', [
      { id: 'r-main', name: 'Main', models: [{ modelId: 'oa/gpt' }], autoRouting: true, timeoutMs: 30000, tokens: [{ id: 'tk-main', token: RT_TOKEN, tokenSnippet: RT_TOKEN.slice(0, 10), createdAt: '2026-01-01T00:00:00.000Z' }], members: [] },
    ])

    const exported = await a.post('/api/config/export', { includeTokens: true, includeCredentials: true, passphrase: PASS })
    expect(exported.status, exported.text).toBe(200)
    const doc = exported.body

    const b = await boot()
    expect(await b.loader.getOrCreateSecret()).not.toBe(await readFile(join(a.home, 'config', 'secret'), 'utf-8'))
    const probe = () => b.app.inject({ method: 'GET', url: '/v1/probe', headers: { authorization: `Bearer ${RT_TOKEN}` } })
    expect((await probe()).statusCode).toBe(401)

    const preview = await b.post('/api/config/import/preview', { document: doc, passphrase: PASS })
    expect(preview.status, preview.text).toBe(200)
    // A model has no name of its own and its id can be a UUID: the preview names it by its upstream model.
    expect(preview.text).toContain('"id":"oa/gpt","name":"gpt-4o"')
    const applied = await b.post('/api/config/import', { document: doc, passphrase: PASS, baseRevision: preview.body.baseRevision })
    expect(applied.status, applied.text).toBe(200)
    expect(applied.body.outcome).toBe('success')

    const auth = await probe()
    expect(auth.statusCode, auth.body).toBe(200)
    expect(auth.json()).toEqual({ routerId: 'r-main' })

    const connections = await b.loader.readConfig('connections')
    expect(connections.map(c => c.id).sort()).toEqual(['c-claude', 'c-oa'])
    const claude = connections.find(c => c.id === 'c-claude')!.credentials as { oauthEnc: string }
    expect(b.cred.decryptCredential(claude.oauthEnc)).toBe(OAUTH)
    expect(() => a.cred.decryptCredential(claude.oauthEnc)).toThrow()
    expect((await b.loader.readConfig('instances'))[0]).toMatchObject({ id: 'oa/gpt', connectionId: 'c-oa' })

    const again = await b.post('/api/config/import/preview', { document: doc, passphrase: PASS })
    const second = await b.post('/api/config/import', { document: doc, passphrase: PASS, baseRevision: again.body.baseRevision })
    expect(second.body.counts).toMatchObject({ applied: 0, failed: 0 })

    // The audit is written in a queue: one more entry resolves only after the ones before it.
    await a.audit.logAudit({ userId: 't', email: 't', endpoint: 't', action: 't', result: 'success' })
    await b.audit.logAudit({ userId: 't', email: 't', endpoint: 't', action: 't', result: 'success' })
    const auditA = await readFile(join(a.home, 'data', 'audit.json'), 'utf-8')
    const auditB = await readFile(join(b.home, 'data', 'audit.json'), 'utf-8')
    expect(auditA).toContain('config:export')
    expect(auditB).toContain('config:import')
    const written = [auditA, auditB, ...a.logs, ...b.logs, exported.text, preview.text, applied.text].join('\n')
    for (const secret of [PASS, RT_TOKEN, API_KEY, OAUTH]) expect(written).not.toContain(secret)

    await a.app.close()
    await b.app.close()
  }, 60_000)
})
