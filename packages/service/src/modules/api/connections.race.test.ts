import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { readFile, rm } from 'node:fs/promises'
import type { ProviderConnection } from '@routerly/shared'

vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))

import { initConfigDirs, readConfig, writeConfig, updateConfig } from '../config/loader.js'
import { createSessionToken, loadSecret } from '../auth/jwt.js'
import { loadCredentialKey, encryptCredential, decryptCredential } from '../../lib/crypto-cred.js'
import { CONFIG_PATHS } from '../../lib/paths.js'
import { resolveOpenAIOAuthCredential } from '../provider/openai-oauth.js'
import { resolveAnthropicOAuthCredential } from '../provider/anthropic-oauth.js'
import { startOpenAILogin, pollOpenAILogin, _resetLoginSessions } from '../provider/openai-oauth-login.js'
import '../optimizers/headroom/index.js'
import { apiRoutes } from './api.js'

// Real-filesystem proof (RLY-628): connection writes are read, checked and written under the file lock, so none is lost.
let app: FastifyInstance

beforeAll(async () => {
  await initConfigDirs()
  await loadSecret()
  await loadCredentialKey()
})
beforeEach(async () => {
  _resetLoginSessions()
  await writeConfig('settings', { port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info' } as never)
  await writeConfig('roles', [{ id: 'manager', name: 'Manager', permissions: ['connections:read', 'connections:manage'] }] as never)
  await writeConfig('users', ['mgr:manager', 'view:viewer'].map((u) => {
    const [id, roleId] = u.split(':')
    return { id, email: `${id}@x.test`, passwordHash: 'x', roleId, routerIds: [] }
  }) as never)
  await writeConfig('instances', [])
  await writeConfig('connections', [])
  app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await app.close()
})

type Method = 'GET' | 'POST' | 'PATCH'
const call = (method: Method, url: string, payload?: object, as = 'mgr') =>
  app.inject({ method, url, headers: { authorization: `Bearer ${createSessionToken(as, 'x')}` }, ...(payload ? { payload } : {}) })
const body = (label: string) => ({ providerId: 'openai', label, credentials: { apiKey: `sk-${label}` }, enabled: true, catalogSync: false })
const connections = () => readConfig('connections')
const byId = async (id: string) => (await connections()).find((c) => c.id === id)!
const codes = (rs: { statusCode: number }[]) => rs.map((r) => r.statusCode).sort()

async function create(label: string): Promise<string> {
  const r = await call('POST', '/api/connections', body(label))
  expect(r.statusCode).toBe(201)
  return r.json().id as string
}

function gate() {
  let open!: () => void
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { wait, open }
}

/** Holds the connections lock, applies `change` when released: a save that lands while another request is running. */
function holdLock(change: (current: ProviderConnection[]) => ProviderConnection[]) {
  const held = gate()
  const done = updateConfig('connections', async (current) => { await held.wait; return change(current) })
  return { release: async () => { held.open(); await done } }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 100))

const patchCredentials = (id: string, credentials: object) => (current: ProviderConnection[]) =>
  current.map((c) => (c.id === id ? { ...c, credentials: { ...c.credentials, ...credentials } } : c))

describe('connection writes - concurrent requests', () => {
  it('16 concurrent creates with different labels are all saved', async () => {
    const labels = Array.from({ length: 16 }, (_, i) => `c${i}`)
    const rs = await Promise.all(labels.map((l) => call('POST', '/api/connections', body(l))))
    expect(rs.map((r) => r.statusCode)).toEqual(Array(16).fill(201))
    const listed = (await call('GET', '/api/connections')).json().map((c: { label: string }) => c.label)
    expect(listed.sort()).toEqual(labels.sort())
  })

  it('8 concurrent creates with one label save one connection', async () => {
    const rs = await Promise.all(Array.from({ length: 8 }, () => call('POST', '/api/connections', body('same'))))
    expect(codes(rs)).toEqual([201, ...Array(7).fill(400)])
    expect(rs.filter((r) => r.statusCode === 400).map((r) => r.json().error)).toEqual(Array(7).fill('label_taken'))
    expect(await connections()).toHaveLength(1)
  })

  it('8 concurrent patches of 8 connections are all saved', async () => {
    const ids = []
    for (let i = 0; i < 8; i++) ids.push(await create(`c${i}`))
    const rs = await Promise.all(ids.map((id, i) => call('PATCH', `/api/connections/${id}`, { label: `renamed${i}` })))
    expect(rs.map((r) => r.statusCode)).toEqual(Array(8).fill(200))
    expect((await connections()).map((c) => c.label)).toEqual(ids.map((_, i) => `renamed${i}`))
  })

  it('two concurrent patches of different fields of one connection are both saved', async () => {
    const id = await create('one')
    const rs = await Promise.all([{ label: 'new' }, { endpoint: 'http://e.test/v1' }].map((p) => call('PATCH', `/api/connections/${id}`, p)))
    expect(codes(rs)).toEqual([200, 200])
    expect(await byId(id)).toMatchObject({ label: 'new', endpoint: 'http://e.test/v1' })
  })

  it('a patch does not put back credentials saved while it was waiting', async () => {
    const id = await create('one')
    const lock = holdLock(patchCredentials(id, { apiKey: 'sk-rotated' }))
    const patch = call('PATCH', `/api/connections/${id}`, { label: 'new' })
    await settle()
    await lock.release()
    expect((await patch).statusCode).toBe(200)
    expect(await byId(id)).toMatchObject({ label: 'new', credentials: { apiKey: 'sk-rotated' } })
  })

  it('a patch of a connection deleted while it was waiting answers 404 and does not recreate it', async () => {
    const id = await create('one')
    const lock = holdLock(() => [])
    const patch = call('PATCH', `/api/connections/${id}`, { label: 'new' })
    await settle()
    await lock.release()
    expect((await patch).statusCode).toBe(404)
    expect(await connections()).toEqual([])
  })

  it('a patch that changes the provider encrypts the new token', async () => {
    const id = await create('one')
    const r = await call('PATCH', `/api/connections/${id}`, { providerId: 'anthropic-oauth', credentials: { apiKey: 'sk-ant-oat-new' } })
    expect(r.statusCode).toBe(200)
    expect(decryptCredential((await byId(id)).credentials['oauthEnc'] as string)).toBe('sk-ant-oat-new')
    expect(await readFile(CONFIG_PATHS.connections, 'utf-8')).not.toContain('sk-ant-oat-new')
  })

  it('credentials are mapped for the provider the connection has when saved', async () => {
    const id = await create('one')
    const lock = holdLock((current) => current.map((c) => ({ ...c, providerId: 'anthropic-oauth' })))
    const patch = call('PATCH', `/api/connections/${id}`, { credentials: { apiKey: 'sk-ant-oat-late' } })
    await settle()
    await lock.release()
    expect((await patch).statusCode).toBe(200)
    expect(decryptCredential((await byId(id)).credentials['oauthEnc'] as string)).toBe('sk-ant-oat-late')
    expect(await readFile(CONFIG_PATHS.connections, 'utf-8')).not.toContain('sk-ant-oat-late')
  })

  it('a user without connections:manage gets 403 and the file is unchanged', async () => {
    const id = await create('one')
    const before = await readFile(CONFIG_PATHS.connections, 'utf-8')
    const post = await call('POST', '/api/connections', body('two'), 'view')
    const patch = await call('PATCH', `/api/connections/${id}`, { label: 'new' }, 'view')
    expect([post.statusCode, patch.statusCode]).toEqual([403, 403])
    expect(await readFile(CONFIG_PATHS.connections, 'utf-8')).toBe(before)
  })

  it('the first create in a home without connections and instances answers within 5 seconds', async () => {
    await rm(CONFIG_PATHS.connections)
    await rm(CONFIG_PATHS.instances)
    await create('first')
    expect(await connections()).toHaveLength(1)
  }, 5_000)
})

const jwt = () => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.s`
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 })

/** A token endpoint that answers only when the test says so. */
function slowTokenEndpoint() {
  const asked = gate()
  const answer = gate()
  vi.stubGlobal('fetch', vi.fn(async () => {
    asked.open()
    await answer.wait
    return json({ access_token: jwt(), refresh_token: 'refresh-new', expires_in: 3600 })
  }))
  return { asked: asked.wait, answer: answer.open }
}

describe.each([
  ['openai-oauth', resolveOpenAIOAuthCredential],
  ['anthropic-oauth', resolveAnthropicOAuthCredential],
] as const)('%s token refresh', (providerId, resolve) => {
  const expiring = (): ProviderConnection => ({
    id: `conn-${providerId}`, providerId, label: 'sub', enabled: true,
    credentials: { oauthEnc: encryptCredential('access-old'), refreshEnc: encryptCredential('refresh-old'), expiresAt: Date.now() + 1000 },
  }) as ProviderConnection
  const refreshToken = async (c: ProviderConnection) => decryptCredential((await byId(c.id)).credentials['refreshEnc'] as string)

  it('keeps a label patched while the refresh was running', async () => {
    const c = expiring()
    await writeConfig('connections', [c])
    const endpoint = slowTokenEndpoint()
    const running = resolve(c)
    await endpoint.asked
    expect((await call('PATCH', `/api/connections/${c.id}`, { label: 'renamed' })).statusCode).toBe(200)
    endpoint.answer()
    await running
    expect((await byId(c.id)).label).toBe('renamed')
    expect(await refreshToken(c)).toBe('refresh-new')
  })

  it('does not bring back a connection deleted while it was running', async () => {
    const c = expiring()
    await writeConfig('connections', [c])
    const endpoint = slowTokenEndpoint()
    const running = resolve(c)
    await endpoint.asked
    await updateConfig('connections', () => [])
    endpoint.answer()
    await running
    expect(await connections()).toEqual([])
  })

  it('does not overwrite a re-authentication made while it was running', async () => {
    const c = expiring()
    await writeConfig('connections', [c])
    const endpoint = slowTokenEndpoint()
    const running = resolve(c)
    await endpoint.asked
    await updateConfig('connections', patchCredentials(c.id, { refreshEnc: encryptCredential('refresh-login') }))
    endpoint.answer()
    await running
    expect(await refreshToken(c)).toBe('refresh-login')
  })
})

describe('end of the OpenAI login', () => {
  /** Fake issuer; `during` runs while the token exchange is in flight. */
  function issuer(during: () => Promise<unknown> = async () => {}) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/usercode')) return json({ device_auth_id: 'd', user_code: 'U', interval: '1' })
      if (url.endsWith('/deviceauth/token')) return json({ authorization_code: 'c', code_verifier: 'v' })
      await during()
      return json({ access_token: jwt(), refresh_token: 'refresh-login' })
    }))
  }

  it('saves both the new connection and the ones created at the same time', async () => {
    let posts: Promise<{ statusCode: number }[]> | undefined
    issuer(async () => {
      posts = Promise.all(Array.from({ length: 8 }, (_, i) => call('POST', '/api/connections', body(`c${i}`))))
    })
    const s = await startOpenAILogin({ label: 'sub' })
    const done = await pollOpenAILogin(s.loginId)
    expect((await posts!).map((r) => r.statusCode)).toEqual(Array(8).fill(201))
    expect(done?.status).toBe('completed')
    const saved = await connections()
    expect(saved).toHaveLength(9)
    expect(saved.find((c) => c.id === done?.connectionId)?.label).toBe('sub')
  })

  it('writes nothing when the re-authenticated connection has moved to another provider', async () => {
    await writeConfig('connections', [{ id: 'sub', providerId: 'openai-oauth', label: 'sub', enabled: true, credentials: {} }] as never)
    issuer(async () => updateConfig('connections', (current) => current.map((c) => ({ ...c, providerId: 'openai' }))))
    const s = await startOpenAILogin({ connectionId: 'sub' })
    const done = await pollOpenAILogin(s.loginId)
    expect(done?.status).toBe('error')
    expect(done?.connectionId).toBeUndefined()
    expect((await byId('sub')).credentials).toEqual({})
  })
})
