import { clearCopilotSessions } from '../provider/github-copilot.js'
import { anthropicQuotaReader } from '../budget/anthropic-quota-reader.js'
import { balanceReaders } from '../budget/balance-readers.js'
import { describe, it, expect, vi, afterEach, beforeEach, beforeAll } from 'vitest'
import Fastify from 'fastify'
import { InMemoryResilienceStore } from '../resilience/store.js'
import { setResilienceStore } from '../resilience/index.js'
import { clearThrottle, allThrottle } from '../budget/quota-throttle-state.js'
import { clearProviderQuota, getProviderQuota, getProviderRead, recordProviderQuota, recordProviderRead } from '../budget/provider-quota.js'

vi.mock('../config/loader.js', () => {
  const readConfig = vi.fn()
  const writeConfig = vi.fn()
  // Same read-mutate-write contract as the real updateConfig, on top of the mocked read/write.
  const updateConfig = vi.fn(async (key: string, mutate: (current: unknown) => unknown) => {
    const current = await readConfig(key)
    const next = await mutate(current)
    if (next !== current) await writeConfig(key, next)
    return next
  })
  return { readConfig, writeConfig, updateConfig, getOrCreateSecret: vi.fn(), ConfigUpdateAbort: class extends Error { constructor(public status: number, public body: unknown) { super() } } }
})
// The sync itself is covered in catalog/sync.test.ts; here it must never reach the network.
vi.mock('../catalog/sync.js', async (orig) => ({ ...(await orig<typeof import('../catalog/sync.js')>()), syncModelsFromCatalog: vi.fn(), syncConnectionsFromCatalog: vi.fn() }))
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'test-jwt'),
  verifyToken: vi.fn(),
  generateRawToken: vi.fn(() => 'raw-refresh-token-xxxx'),
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../reverse-proxy/lanes/openaiOAuthForward.js', async (orig) => ({ ...(await orig<typeof import('../reverse-proxy/lanes/openaiOAuthForward.js')>()), resolveOpenAICodexAuth: vi.fn(), listCodexAccountModels: vi.fn() }))
vi.mock('uuid', () => ({ v4: vi.fn(() => 'test-uuid-1234') }))
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ unref: vi.fn() })),
}))
vi.mock('bcrypt', () => ({
  default: { hash: vi.fn(async (p: string) => `hashed:${p}`), compare: vi.fn() },
}))

import { apiRoutes } from './api.js'
import { buildConnectionCredentials, missingCredentialBody, oauthTokenWhitespaceBody } from './connections.js'
import { readConfig, writeConfig, getOrCreateSecret } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'
import { syncConnectionsFromCatalog } from '../catalog/sync.js'
import { logAudit } from '../audit/logger.js'
import { catalogFetcher } from '../catalog/fetcher.js'
import { resolveOpenAICodexAuth, listCodexAccountModels } from '../reverse-proxy/lanes/openaiOAuthForward.js'
const mockCodexAuth = vi.mocked(resolveOpenAICodexAuth)
const mockCodexModels = vi.mocked(listCodexAccountModels)
import { loadCredentialKey, encryptCredential, decryptCredential } from '../../lib/crypto-cred.js'
import { registerQuotaReader, stopProviderPoller } from '../budget/provider-read.js'
import { resolveAnthropicOAuthCredential } from '../provider/anthropic-oauth.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockWriteConfig = vi.mocked(writeConfig as (key: string, value: any) => Promise<void>)
const mockVerifyToken = vi.mocked(verifyToken)
const mockSync = vi.mocked(syncConnectionsFromCatalog)
const mockGetOrCreateSecret = vi.mocked(getOrCreateSecret)

beforeAll(async () => {
  mockGetOrCreateSecret.mockResolvedValue('d'.repeat(64)) // valid 32-byte hex secret
  await loadCredentialKey()
})

afterEach(() => vi.clearAllMocks())

// Baseline so plugin registration (which reads 'settings' at boot) never sees
// an un-mocked readConfig — set before each test, per-test auth()/overrides
// below replace it before the actual request is dispatched.
beforeEach(() => {
  mockReadConfig.mockImplementation(async () => [])
  mockSync.mockResolvedValue({ added: [], unavailable: [], restored: [], skipped: [], catalogAvailable: false })
})

async function buildApp() {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  return app
}

const testUser = { id: 'test-user-id', email: 'test@example.com', roleId: 'test-role', routerIds: [] }

/** Parameterized auth header helper: grants exactly one permission via a custom role. */
function auth(perm: string) {
  mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
  mockReadConfig.mockImplementation(async (type: string) => {
    if (type === 'users') return [testUser]
    if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: [perm] }]
    if (type === 'connections') return []
    if (type === 'instances') return []
    return []
  })
  return { authorization: 'Bearer valid-jwt-token' }
}

// ─── Step 7.1 ────────────────────────────────────────────────────────────────

describe('GET /api/connections resolvedEndpoint (ROUT-547)', () => {
  it('a connection without endpoint shows the provider default; its own endpoint wins; custom without one has none', async () => {
    const app = await buildApp()
    const headers = auth('connections:read')
    const base = mockReadConfig.getMockImplementation()!
    mockReadConfig.mockImplementation(async (type: string) => type === 'connections' ? [
      { id: 'o1', providerId: 'omniroute', label: 'OmniRoute', enabled: true, credentials: { apiKey: 'sk-secret' } },
      { id: 'o2', providerId: 'omniroute', label: 'Remote', endpoint: 'http://omni.lan:20128/v1', enabled: true },
      { id: 'c1', providerId: 'custom', providerName: 'x', label: 'X', endpoint: '', enabled: true },
    ] : base(type))
    const res = await app.inject({ method: 'GET', url: '/api/connections', headers })
    await app.close()
    const body = res.json() as Array<{ id: string; endpoint?: string; resolvedEndpoint?: string; credentials?: unknown }>
    expect(res.statusCode).toBe(200)
    expect(body.find(c => c.id === 'o1')).toMatchObject({ resolvedEndpoint: 'http://localhost:20128/v1' })
    expect(body.find(c => c.id === 'o1')?.endpoint).toBeUndefined()
    expect(body.find(c => c.id === 'o1')?.credentials).toBeUndefined()
    expect(body.find(c => c.id === 'o2')?.resolvedEndpoint).toBe('http://omni.lan:20128/v1')
    expect(body.find(c => c.id === 'c1')?.resolvedEndpoint).toBeUndefined()
  })
})

describe('POST /api/connections', () => {
  it('allows POST /api/connections with connections:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'openai', label: 'Main', credentials: { apiKey: 'sk' }, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
  })

  it('creates a connection when connections.json holds entries without a label (ROUT-359)', async () => {
    const app = await buildApp()
    const headers = auth('connections:manage')
    const base = mockReadConfig.getMockImplementation()!
    mockReadConfig.mockImplementation(async (type: string) =>
      type === 'connections' ? [{ id: 'conn-for-undefined' }] : base(type))
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers,
      payload: { providerId: 'openai', label: 'x', credentials: { apiKey: 'sk' }, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
  })

  it('forbids POST /api/connections without permission', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('model:read'),
      payload: { providerId: 'openai', label: 'Main', credentials: { apiKey: 'sk' }, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('rejects unknown providerId via descriptor registry', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'nope', label: 'x', credentials: {}, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
  })

  it('never echoes credentials on success', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'openai', label: 'Main', credentials: { apiKey: 'sk-secret' }, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
    const body = JSON.parse(res.body)
    expect(body.credentials).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain('sk-secret')
  })

  it('stores and returns providerName for a custom connection (T205)', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: {
        providerId: 'custom', providerName: 'deepseek', label: 'DeepSeek',
        credentials: { apiKey: 'sk' }, endpoint: 'https://api.deepseek.com/v1', enabled: true,
      },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect(JSON.parse(res.body).providerName).toBe('deepseek')
    const [, stored] = mockWriteConfig.mock.calls.find(c => c[0] === 'connections')!
    expect(stored[0].providerName).toBe('deepseek')
  })

  // ─── Step 8.1 — module gating ──────────────────────────────────────────────

  it('allows web connections even when a stale provider-web disabled record is stored', async () => {
    const app = await buildApp()
    const base = mockReadConfig.getMockImplementation()!
    mockReadConfig.mockImplementation(async (type: string) =>
      type === 'modules' ? [{ id: 'provider-web', enabled: false }] : base(type))
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'anthropic-web', label: 'x', credentials: { cookiePlain: 'sk-ant-sid01-x' }, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
  })

  it('allows oauth connections when provider-oauth module has no record (defaults enabled)', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'anthropic-oauth', label: 'x', credentials: { oauthPlain: 'tok' }, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
  })

  it('rejects an anthropic-oauth connection with an empty token (400)', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'anthropic-oauth', label: 'x', credentials: { oauthPlain: '' }, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('oauth_token_required')
  })

  it('ollama-cloud requires an API key (400) and accepts one (ROUT-649)', async () => {
    const app = await buildApp()
    const missing = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'ollama-cloud', label: 'oc', credentials: {}, enabled: true },
    })
    const ok = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'ollama-cloud', label: 'oc', credentials: { apiKey: 'k-secret' }, enabled: true },
    })
    await app.close()
    expect(missing.statusCode).toBe(400)
    expect(missing.json().error).toBe('api_key_required')
    expect(ok.statusCode).toBe(201)
    expect(JSON.stringify(ok.json())).not.toContain('k-secret')
  })

  it('PATCH to ollama-cloud without a stored key is refused (400 api_key_required, ROUT-649)', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'ollama', label: 'Local', credentials: {}, enabled: true }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' },
      payload: { providerId: 'ollama-cloud' },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('api_key_required')
    expect(res.json().fields[0].path).toBe('credentials.apiKey')
  })

  it('minimax requires an API key (400, MiniMax message) and accepts one (ROUT-975)', async () => {
    const app = await buildApp()
    const missing = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'minimax', label: 'mm', credentials: {}, enabled: true },
    })
    const ok = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'minimax', label: 'mm', credentials: { apiKey: 'k-secret' }, enabled: true },
    })
    await app.close()
    expect(missing.statusCode).toBe(400)
    expect(missing.json().error).toBe('api_key_required')
    expect(missing.json().message).toContain('MiniMax')
    expect(ok.statusCode).toBe(201)
    expect(JSON.stringify(ok.json())).not.toContain('k-secret')
  })

  it('rejects a web provider connection without a token (400 cookie_required)', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'openai-web', label: 'x', credentials: {}, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('cookie_required')
  })

  it('allows api-key providers without reading the modules config at all', async () => {
    const app = await buildApp()
    const headers = auth('connections:manage')
    mockReadConfig.mockClear()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers,
      payload: { providerId: 'openai', label: 'x', credentials: {}, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect(mockReadConfig).not.toHaveBeenCalledWith('modules')
  })

  // ─── Fix 1 — encrypt-on-persist for oauth/web connection credentials ───────

  it('encrypts oauthPlain/refreshPlain into oauthEnc/refreshEnc for an oauth-supportLevel provider', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: {
        providerId: 'anthropic-oauth', label: 'OAuth Conn',
        credentials: { oauthPlain: 'live-access-token', refreshPlain: 'refresh-token' },
        enabled: true,
      },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
    const body = JSON.parse(res.body)
    expect(body.credentials).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain('live-access-token')
    expect(JSON.stringify(body)).not.toContain('refresh-token')

    const written = mockWriteConfig.mock.calls[0]?.[1] as any[]
    const persisted = written[0]
    expect(persisted.credentials.oauthPlain).toBeUndefined()
    expect(persisted.credentials.refreshPlain).toBeUndefined()
    expect(decryptCredential(persisted.credentials.oauthEnc)).toBe('live-access-token')
    expect(decryptCredential(persisted.credentials.refreshEnc)).toBe('refresh-token')
  })

  it('encrypts cookiePlain/cfClearancePlain into cookieEnc/cfClearanceEnc for a web-supportLevel provider', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: {
        providerId: 'openai-web', label: 'Web Conn',
        credentials: { cookiePlain: 'session-cookie-value', cfClearancePlain: 'cf-clearance-value' },
        enabled: true,
      },
    })
    await app.close()
    expect(res.statusCode).toBe(201)

    const written = mockWriteConfig.mock.calls[0]?.[1] as any[]
    const persisted = written[0]
    expect(persisted.credentials.cookiePlain).toBeUndefined()
    expect(persisted.credentials.cfClearancePlain).toBeUndefined()
    expect(decryptCredential(persisted.credentials.cookieEnc)).toBe('session-cookie-value')
    expect(decryptCredential(persisted.credentials.cfClearanceEnc)).toBe('cf-clearance-value')
  })

  it('leaves a native/compatible provider credential (plaintext apiKey) byte-identical, no accidental encryption (control)', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'openai', label: 'Native Conn', credentials: { apiKey: 'sk-plaintext-abc' }, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(201)

    const written = mockWriteConfig.mock.calls[0]?.[1] as any[]
    const persisted = written[0]
    expect(persisted.credentials).toEqual({ apiKey: 'sk-plaintext-abc' })
  })

  it('round-trips: a connection created via POST with oauthPlain is readable by resolveAnthropicOAuthCredential', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: {
        providerId: 'anthropic-oauth', label: 'OAuth Conn',
        credentials: { oauthPlain: 'roundtrip-token', refreshPlain: 'roundtrip-refresh' },
        enabled: true,
      },
    })
    await app.close()
    expect(res.statusCode).toBe(201)

    const written = mockWriteConfig.mock.calls[0]?.[1] as any[]
    const persisted = written[0]
    // resolveAnthropicOAuthCredential requires a numeric expiresAt; the route doesn't set one
    // (it's plaintext, not part of the oauthPlain/refreshPlain convention) — simulate it here.
    const connection = { ...persisted, credentials: { ...persisted.credentials, expiresAt: Date.now() + 3600_000 } }
    const token = await resolveAnthropicOAuthCredential(connection)
    expect(token).toBe('roundtrip-token')
  })

  // ─── cloud provider credential fields (unified via buildConnectionCredentials) ───

  it('stores bedrock cloud credential fields as-is (plaintext at rest)', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: {
        providerId: 'bedrock', label: 'Bedrock Conn',
        credentials: {
          awsRegion: 'us-east-1', awsAccessKeyId: 'AKIA-x',
          awsSecretAccessKey: 'aws-secret', awsSessionToken: 'aws-session',
        },
        enabled: true,
      },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
    const body = JSON.parse(res.body)
    // Non-secret cloud fields are returned (so the edit form can prefill them); secrets are not.
    expect(body.credentials).toEqual({ awsRegion: 'us-east-1', awsAccessKeyId: 'AKIA-x' })
    expect(body.credentials.awsSecretAccessKey).toBeUndefined()
    expect(body.credentials.awsSessionToken).toBeUndefined()

    const persisted = (mockWriteConfig.mock.calls[0]?.[1] as any[])[0]
    expect(persisted.credentials).toEqual({
      awsRegion: 'us-east-1', awsAccessKeyId: 'AKIA-x',
      awsSecretAccessKey: 'aws-secret', awsSessionToken: 'aws-session',
    })
  })
})

// ─── buildConnectionCredentials (single source of truth for both API paths) ──────

describe('buildConnectionCredentials', () => {
  it('stores the openai-oauth auth file path as authFilePath, never as an encrypted token', () => {
    expect(buildConnectionCredentials('openai-oauth', { apiKey: '/root/custom-auth.json' }))
      .toEqual({ authFilePath: '/root/custom-auth.json' })
  })

  it('passes bedrock cloud fields through untouched (plaintext at rest)', () => {
    expect(buildConnectionCredentials('bedrock', {
      awsRegion: 'us-east-1', awsAccessKeyId: 'AKIA-x',
      awsSecretAccessKey: 'aws-secret', awsSessionToken: 'aws-session',
    })).toEqual({
      awsRegion: 'us-east-1', awsAccessKeyId: 'AKIA-x',
      awsSecretAccessKey: 'aws-secret', awsSessionToken: 'aws-session',
    })
  })

  it('passes azure cloud fields through untouched', () => {
    expect(buildConnectionCredentials('azure-openai', {
      azureResourceName: 'my-res', azureDeploymentId: 'dep-1', azureApiVersion: '2024-02-01',
    })).toEqual({
      azureResourceName: 'my-res', azureDeploymentId: 'dep-1', azureApiVersion: '2024-02-01',
    })
  })

  it('passes vertex cloud fields through untouched', () => {
    expect(buildConnectionCredentials('vertex', {
      vertexProjectId: 'proj', vertexLocation: 'us-central1', vertexServiceAccountKey: '{"k":"v"}',
    })).toEqual({
      vertexProjectId: 'proj', vertexLocation: 'us-central1', vertexServiceAccountKey: '{"k":"v"}',
    })
  })

  it('encrypts oauth apiKey into oauthEnc with no plaintext leak', () => {
    const out = buildConnectionCredentials('anthropic-oauth', { apiKey: 'live-token' })
    expect(out.oauthPlain).toBeUndefined()
    expect(out.apiKey).toBeUndefined()
    expect(decryptCredential(out.oauthEnc as string)).toBe('live-token')
    expect(JSON.stringify(out)).not.toContain('live-token')
  })

  it('encrypts web apiKey into cookieEnc', () => {
    const out = buildConnectionCredentials('openai-web', { apiKey: 'cookie-val' })
    expect(out.cookiePlain).toBeUndefined()
    expect(decryptCredential(out.cookieEnc as string)).toBe('cookie-val')
  })

  it('keeps a native apiKey as plaintext', () => {
    expect(buildConnectionCredentials('openai', { apiKey: 'sk-x' })).toEqual({ apiKey: 'sk-x' })
  })

  it('omits empty/blank fields instead of storing them empty', () => {
    expect(buildConnectionCredentials('bedrock', {
      awsRegion: '', awsAccessKeyId: 'AKIA-x',
    })).toEqual({ awsAccessKeyId: 'AKIA-x' })
  })
})

// ─── GET /api/providers/descriptors ─────────────────────────────────────────

describe('GET /api/providers/descriptors', () => {
  it('allows with connections:read and returns a non-empty list', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/providers/descriptors', headers: auth('connections:read') })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(Array.isArray(body)).toBe(true)
    expect(body.length).toBeGreaterThan(0)
    expect(body.some((d: any) => d.id === 'openai')).toBe(true)
  })

  it('says which providers have a quota reader at their default address', async () => {
    const stops = [anthropicQuotaReader, ...balanceReaders].map(registerQuotaReader)
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/providers/descriptors', headers: auth('connections:read') })
    await app.close()
    stops.forEach(stop => stop())
    const quotaRead = new Map((JSON.parse(res.body) as Array<{ id: string; quotaRead: boolean }>).map(d => [d.id, d.quotaRead]))
    for (const id of ['anthropic-oauth', 'openai-oauth', 'deepseek']) expect(quotaRead.get(id), id).toBe(true)
    for (const id of ['anthropic', 'openai', 'ollama']) expect(quotaRead.get(id), id).toBe(false)
  })

  it('forbids without connections:read', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/providers/descriptors', headers: auth('model:read') })
    await app.close()
    expect(res.statusCode).toBe(403)
  })
})

// ─── GET /api/connections ────────────────────────────────────────────────────

describe('GET /api/connections', () => {
  it('allows with connections:read and redacts credentials', async () => {
    const app = await buildApp()
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const headers = auth('connections:read')
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:read'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'openai', label: 'Main', credentials: { apiKey: 'secret' }, enabled: true }]
      return []
    })
    const res = await app.inject({ method: 'GET', url: '/api/connections', headers })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body).toHaveLength(1)
    expect(body[0].credentials).toBeUndefined()
  })

  it('forbids without connections:read', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/connections', headers: auth('model:read') })
    await app.close()
    expect(res.statusCode).toBe(403)
  })
})

// ROUT-862 (Carlo, 24/11): nothing arrives from the provider's /models. The two routes are gone.
describe('provider model list is gone', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('GET /api/connections/:id/models and POST .../models/test answer 404 and call no upstream', async () => {
    const f = vi.fn(); vi.stubGlobal('fetch', f)
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:read', 'model:read', 'connections:manage'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'openai', label: 'openai', endpoint: 'http://up.test/v1', credentials: { apiKey: 'sk-secret' }, enabled: true }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const headers = { authorization: 'Bearer valid-jwt-token' }
    expect((await app.inject({ method: 'GET', url: '/api/connections/c1/models', headers })).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: '/api/connections/c1/models/test', headers, payload: { upstreamIds: ['x'] } })).statusCode).toBe(404)
    await app.close()
    expect(f.mock.calls.filter(([u]) => /\/models$/.test(String(u)))).toEqual([])
  })
})

// ─── PATCH /api/connections/:id ──────────────────────────────────────────────

describe('PATCH /api/connections/:id', () => {
  it('allows with connections:manage and applies partial update', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'openai', label: 'Old', credentials: { apiKey: 'a' }, enabled: true }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' },
      payload: { label: 'New' },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.label).toBe('New')
    expect(body.credentials).toBeUndefined()
  })

  it('patches providerName on a custom connection (T205)', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'custom', providerName: 'mistral', label: 'Old', credentials: {}, enabled: true }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' },
      payload: { providerName: 'deepseek' },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).providerName).toBe('deepseek')
  })

  it('forbids without connections:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: auth('connections:read'),
      payload: { label: 'New' },
    })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('leaves stored credentials untouched when the patch omits credentials', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'bedrock', label: 'Old', credentials: { awsRegion: 'us-east-1', awsAccessKeyId: 'AKIA-x' }, enabled: true }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' },
      payload: { label: 'New' },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    const persisted = (mockWriteConfig.mock.calls[0]?.[1] as any[])[0]
    expect(persisted.credentials).toEqual({ awsRegion: 'us-east-1', awsAccessKeyId: 'AKIA-x' })
  })

  it('updates only the patched cloud field and preserves the rest', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'bedrock', label: 'Old', credentials: { awsRegion: 'us-east-1', awsAccessKeyId: 'AKIA-old' }, enabled: true }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' },
      payload: { credentials: { awsAccessKeyId: 'AKIA-new' } },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    const persisted = (mockWriteConfig.mock.calls[0]?.[1] as any[])[0]
    expect(persisted.credentials).toEqual({ awsRegion: 'us-east-1', awsAccessKeyId: 'AKIA-new' })
  })

  it('returns 404 for unknown id', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/nope', headers: auth('connections:manage'),
      payload: { label: 'New' },
    })
    await app.close()
    expect(res.statusCode).toBe(404)
  })

  it('rejects invalid body (label not a string)', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: auth('connections:manage'),
      payload: { label: 123 },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
  })

  // ─── Step 8.1 — module gating (PATCH resolves providerId from stored record) ─

  it('allows patching a non-gated field on an existing oauth connection when provider-oauth module is enabled', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'anthropic-oauth', label: 'Old', credentials: {}, enabled: true }]
      if (type === 'modules') return [{ id: 'provider-oauth', enabled: true }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' },
      payload: { label: 'New' },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.label).toBe('New')
  })

  // ─── Fix 1 — encrypt-on-persist for oauth/web connection credentials ───────

  it('encrypts the patched plaintext field and merges it onto the stored credentials (partial-preserving)', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return [{
        id: 'c1', providerId: 'anthropic-oauth', label: 'Old',
        credentials: { oauthEnc: encryptCredential('original-token'), refreshEnc: encryptCredential('original-refresh'), expiresAt: Date.now() + 3600_000 },
        enabled: true,
      }]
      if (type === 'modules') return [{ id: 'provider-oauth', enabled: true }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' },
      payload: { credentials: { oauthPlain: 'rotated-token' } },
    })
    await app.close()
    expect(res.statusCode).toBe(200)

    const written = mockWriteConfig.mock.calls[0]?.[1] as any[]
    const persisted = written.find((c: any) => c.id === 'c1')
    expect(decryptCredential(persisted.credentials.oauthEnc)).toBe('rotated-token')
    expect(persisted.credentials.oauthPlain).toBeUndefined()
    // Partial-preserving PATCH: refreshEnc wasn't resent, so the stored one is kept (not clobbered).
    expect(decryptCredential(persisted.credentials.refreshEnc)).toBe('original-refresh')
  })

  it('leaves stored credentials fully unchanged when the PATCH body has no credentials key', async () => {
    const app = await buildApp()
    const storedCreds = {
      oauthEnc: encryptCredential('unchanged-token'),
      refreshEnc: encryptCredential('unchanged-refresh'),
      expiresAt: Date.now() + 3600_000,
    }
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'anthropic-oauth', label: 'Old', credentials: storedCreds, enabled: true }]
      if (type === 'modules') return [{ id: 'provider-oauth', enabled: true }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' },
      payload: { label: 'New label only' },
    })
    await app.close()
    expect(res.statusCode).toBe(200)

    const written = mockWriteConfig.mock.calls[0]?.[1] as any[]
    const persisted = written.find((c: any) => c.id === 'c1')
    expect(persisted.credentials).toEqual(storedCreds)
  })
})

// ─── DELETE /api/connections/:id ─────────────────────────────────────────────

describe('connection labels are generated and unique', () => {
  /** Auth as connections:manage with a fixed set of stored connections. */
  function authWith(connections: any[]) {
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return connections
      return []
    })
    return { authorization: 'Bearer valid-jwt-token' }
  }

  it('names a connection after its provider when no label is sent', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: authWith([]),
      payload: { providerId: 'openai', credentials: {}, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect(JSON.parse(res.body).label).toBe('openai')
  })

  it('counts up when the generated name is already taken', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: authWith([
        { id: 'c1', providerId: 'openai', label: 'openai', credentials: {}, enabled: true },
      ]),
      payload: { providerId: 'openai', credentials: {}, enabled: true },
    })
    await app.close()
    expect(JSON.parse(res.body).label).toBe('openai-2')
  })

  it('names a custom connection after the upstream it points at', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: authWith([]),
      payload: { providerId: 'custom', providerName: 'DeepSeek', credentials: {}, enabled: true },
    })
    await app.close()
    expect(JSON.parse(res.body).label).toBe('deepseek')
  })

  it('rejects a label already worn by another connection', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: authWith([
        { id: 'c1', providerId: 'openai', label: 'Main', credentials: {}, enabled: true },
      ]),
      payload: { providerId: 'openai', label: ' main ', credentials: {}, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).message).toContain('already used')
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('rejects a PATCH that renames a connection onto another one', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c2', headers: authWith([
        { id: 'c1', providerId: 'openai', label: 'Main', credentials: {}, enabled: true },
        { id: 'c2', providerId: 'openai', label: 'Spare', credentials: {}, enabled: true },
      ]),
      payload: { label: 'Main' },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('lets a connection keep its own label through a PATCH', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: authWith([
        { id: 'c1', providerId: 'openai', label: 'Main', credentials: {}, enabled: true },
      ]),
      payload: { label: 'Main', enabled: false },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).label).toBe('Main')
  })

  it('regenerates the name when a PATCH clears the label', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: authWith([
        { id: 'c1', providerId: 'openai', label: 'Main', credentials: {}, enabled: true },
        { id: 'c2', providerId: 'openai', label: 'openai', credentials: {}, enabled: true },
      ]),
      payload: { label: '' },
    })
    await app.close()
    expect(JSON.parse(res.body).label).toBe('openai-2')
  })
})

describe('DELETE /api/connections/:id', () => {
  it('allows with connections:manage', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'openai', label: 'Main', credentials: {}, enabled: true }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({ method: 'DELETE', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' } })
    await app.close()
    expect(res.statusCode).toBe(204)
  })

  it('takes the connection quota readings and declared pause with it (ROUT-1092)', async () => {
    const app = await buildApp()
    const store = new InMemoryResilienceStore()
    setResilienceStore(store)
    store.record({ level: 'connection', id: 'c1' }, { category: 'rate-limit', resetAt: Date.now() + 3_600_000, window: 'unified-7d', origin: 'provider' })
    recordProviderQuota('c1', { 'anthropic-ratelimit-unified-7d-utilization': '1', 'anthropic-ratelimit-unified-7d-reset': String(Math.floor(Date.now() / 1000) + 3600) })
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'anthropic', label: 'Main', credentials: {}, enabled: true }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({ method: 'DELETE', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' } })
    await app.close()
    setResilienceStore(undefined)
    expect(res.statusCode).toBe(204)
    expect(store.snapshot().entries).toEqual([])
    expect(getProviderQuota('c1').size).toBe(0)
  })

  it('returns 409 listing models when the connection is in use', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'openai', label: 'Main', credentials: {}, enabled: true }]
      if (type === 'instances') return [{ id: 'm1', connectionId: 'c1' }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    mockWriteConfig.mockClear()
    const res = await app.inject({ method: 'DELETE', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' } })
    await app.close()
    expect(res.statusCode).toBe(409)
    expect(res.json().usedBy).toEqual(['m1'])
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('forbids without connections:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'DELETE', url: '/api/connections/c1', headers: auth('connections:read') })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('returns 404 for unknown id', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'DELETE', url: '/api/connections/nope', headers: auth('connections:manage') })
    await app.close()
    expect(res.statusCode).toBe(404)
  })
})

// ─── GET /api/instances ──────────────────────────────────────────────────────

describe('GET /api/instances', () => {
  it('allows with connections:read', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:read'] }]
      if (type === 'instances') return [{ id: 'i1', connectionId: 'c1', upstreamModelId: 'gpt-4o', cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 128000 }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({ method: 'GET', url: '/api/instances', headers: { authorization: 'Bearer valid-jwt-token' } })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body).toHaveLength(1)
  })

  it('forbids without connections:read', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/instances', headers: auth('model:read') })
    await app.close()
    expect(res.statusCode).toBe(403)
  })
})

// ─── POST /api/instances ─────────────────────────────────────────────────────

describe('POST /api/instances', () => {
  const validBody = {
    connectionId: 'c1',
    upstreamModelId: 'gpt-4o',
    cost: { inputPerMillion: 1, outputPerMillion: 2 },
    contextWindow: 128000,
  }

  it('allows with connections:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/instances', headers: auth('connections:manage'), payload: validBody })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.id).toBe('test-uuid-1234')
    expect(body.contextWindow).toBe(128000)
  })

  it('forbids without connections:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/instances', headers: auth('connections:read'), payload: validBody })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('rejects invalid body (missing contextWindow)', async () => {
    const app = await buildApp()
    const { contextWindow: _cw, ...invalid } = validBody
    const res = await app.inject({ method: 'POST', url: '/api/instances', headers: auth('connections:manage'), payload: invalid })
    await app.close()
    expect(res.statusCode).toBe(400)
  })
  it('keeps a valid price schedule and rejects an invalid one, never dropping it silently (ROUT-1041)', async () => {
    const window = { label: 'off-peak', from: '16:30', to: '00:30', timezone: 'UTC', inputPerMillion: 0.5, outputPerMillion: 1 }
    const app = await buildApp()
    const ok = await app.inject({ method: 'POST', url: '/api/instances', headers: auth('connections:manage'), payload: { ...validBody, cost: { ...validBody.cost, pricingSchedule: [window] } } })
    const bad = await app.inject({ method: 'POST', url: '/api/instances', headers: auth('connections:manage'), payload: { ...validBody, cost: { ...validBody.cost, pricingSchedule: [{ ...window, timezone: 'Mars/Base' }] } } })
    await app.close()
    expect(ok.statusCode).toBe(200)
    expect(JSON.parse(ok.body).cost.pricingSchedule).toEqual([window])
    expect(bad.statusCode).toBe(400)
    expect(JSON.parse(bad.body)).toMatchObject({ error: 'validation_failed', message: expect.stringContaining('timezone must be an IANA timezone'), fields: [{ path: 'cost.pricingSchedule[0].timezone', message: expect.any(String) }] })
  })
  it('answers a malformed body with validation_failed and the field path, on POST and PATCH (ROUT-1321)', async () => {
    const app = await buildApp()
    const post = await app.inject({ method: 'POST', url: '/api/instances', headers: auth('connections:manage'), payload: { ...validBody, contextWindow: 'big' } })
    const patch = await app.inject({ method: 'PATCH', url: '/api/instances/x', headers: auth('connections:manage'), payload: { cost: { inputPerMillion: 1, outputPerMillion: 2, pricingSchedule: [{ from: '01:00', to: '01:00', timezone: 'UTC', inputPerMillion: 0.5, outputPerMillion: 1 }] } } })
    await app.close()
    expect(JSON.parse(post.body)).toMatchObject({ error: 'validation_failed', message: 'Invalid instance', fields: [{ path: 'contextWindow' }] })
    expect(patch.statusCode).toBe(400)
    expect(JSON.parse(patch.body)).toMatchObject({ error: 'validation_failed', fields: [{ path: 'cost.pricingSchedule[0].to' }] })
  })
})

// ─── PATCH /api/instances/:id ─────────────────────────────────────────────────

describe('PATCH /api/instances/:id', () => {
  it('allows with connections:manage and applies partial update', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'instances') return [{ id: 'i1', connectionId: 'c1', upstreamModelId: 'gpt-4o', cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 128000 }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method: 'PATCH', url: '/api/instances/i1', headers: { authorization: 'Bearer valid-jwt-token' },
      payload: { contextWindow: 200000 },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.contextWindow).toBe(200000)
  })

  it('forbids without connections:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/instances/i1', headers: auth('connections:read'),
      payload: { contextWindow: 200000 },
    })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('returns 404 for unknown id', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/instances/nope', headers: auth('connections:manage'),
      payload: { contextWindow: 200000 },
    })
    await app.close()
    expect(res.statusCode).toBe(404)
  })

  it('rejects invalid body (contextWindow not a number)', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH', url: '/api/instances/i1', headers: auth('connections:manage'),
      payload: { contextWindow: 'not-a-number' },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
  })
})

// ─── kind on POST/PATCH /api/instances (ROUT-1106) ───────────────────────────

describe('kind on /api/instances (ROUT-1106)', () => {
  const seed = (instances: unknown[] = []) => {
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage', 'connections:read'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'openai', label: 'o', credentials: {}, enabled: true }, { id: 'cts', providerId: 'typesafe', label: 't', credentials: {}, enabled: true }]
      if (type === 'instances') return instances
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
  }
  const req = async (method: 'POST' | 'PATCH', url: string, payload: Record<string, unknown>) => {
    const app = await buildApp()
    const res = await app.inject({ method, url, headers: { authorization: 'Bearer t' }, payload })
    await app.close()
    return { status: res.statusCode, body: JSON.parse(res.body) }
  }
  const body = { connectionId: 'c1', upstreamModelId: 'my-vectors', cost: { inputPerMillion: 1, outputPerMillion: 0 }, contextWindow: 0 }

  it('POST with kind stores the flag, pins it and answers kind; an embedding id without kind is embedding', async () => {
    seed()
    const r = await req('POST', '/api/instances', { ...body, kind: 'embedding' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ kind: 'embedding', capabilities: { embedding: true }, fieldOverrides: { capabilities: true } })
    const auto = await req('POST', '/api/instances', { ...body, upstreamModelId: 'text-embedding-3-small' })
    expect(auto.body).toMatchObject({ kind: 'embedding', capabilities: { embedding: true } })
    expect(auto.body.fieldOverrides).toBeUndefined()
  })

  it('PATCH with kind rewrites the flags; 400 on conflict and on TypeSafe with a non-decision kind', async () => {
    seed([{ id: 'i1', connectionId: 'c1', upstreamModelId: 'gpt-4o', cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 0, capabilities: { tools: true, embedding: true } }])
    const r = await req('PATCH', '/api/instances/i1', { kind: 'chat' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ kind: 'chat', capabilities: { tools: true }, fieldOverrides: { capabilities: true } })
    const conflict = await req('PATCH', '/api/instances/i1', { kind: 'decision', capabilities: { embedding: true } })
    expect(conflict.status).toBe(400)
    expect(conflict.body).toMatchObject({ error: 'validation_failed', fields: [{ path: 'kind' }] })
    const ts = await req('POST', '/api/instances', { ...body, connectionId: 'cts', kind: 'embedding' })
    expect(ts.status).toBe(400)
    expect(ts.body.code).toBe('kind_not_supported')
  })

  it('GET answers decision for a TypeSafe instance without stored flag, as routing serves it', async () => {
    seed([{ id: 'ts1', connectionId: 'cts', upstreamModelId: 'jev-latest', cost: { inputPerMillion: 1, outputPerMillion: 1 }, contextWindow: 0 }])
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/instances', headers: { authorization: 'Bearer t' } })
    await app.close()
    expect(JSON.parse(res.body)[0].kind).toBe('decision')
  })

  it('403 without connections:manage, kind or not', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/instances', headers: auth('model:write'), payload: { ...body, kind: 'chat' } })
    await app.close()
    expect(res.statusCode).toBe(403)
  })
})

// ─── DELETE /api/instances/:id ────────────────────────────────────────────────

describe('DELETE /api/instances/:id', () => {
  it('allows with connections:manage', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'instances') return [{ id: 'i1', connectionId: 'c1', upstreamModelId: 'gpt-4o', cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 128000 }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({ method: 'DELETE', url: '/api/instances/i1', headers: { authorization: 'Bearer valid-jwt-token' } })
    await app.close()
    expect(res.statusCode).toBe(204)
  })

  it('forbids without connections:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'DELETE', url: '/api/instances/i1', headers: auth('connections:read') })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('returns 404 for unknown id', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'DELETE', url: '/api/instances/nope', headers: auth('connections:manage') })
    await app.close()
    expect(res.statusCode).toBe(404)
  })

  // ROUT-675 AC2: same router guard as DELETE /api/models/:id
  it('refuses with 409 when a router uses the model', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'instances') return [{ id: 'i1', connectionId: 'c1', upstreamModelId: 'x', cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 1 }]
      if (type === 'routers') return [{ id: 'r1', name: 'R', models: [{ modelId: 'i1' }] }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({ method: 'DELETE', url: '/api/instances/i1', headers: { authorization: 'Bearer valid-jwt-token' } })
    await app.close()
    expect(res.statusCode).toBe(409)
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })
})


describe('OpenAI OAuth login routes (ROUT-699)', () => {
  const openaiOAuthConnection = { id: 'c1', providerId: 'openai-oauth', label: 'chatgpt', credentials: { oauthEnc: 'x', refreshEnc: 'y', expiresAt: 0 }, enabled: true }
  function seedAccount(perms: string[], connections: unknown[]) {
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: perms }]
      if (type === 'connections') return connections
      return []
    })
    return { authorization: 'Bearer valid-jwt-token' }
  }

  const login = { method: 'POST' as const, url: '/api/oauth/openai/login', payload: {} }

  it('forbids starting a login without connections:manage', async () => {
    const app = await buildApp()
    const res = await app.inject({ ...login, headers: auth('connections:read') })
    await app.close()
    expect(res.statusCode).toBe(403)
  })

  it('forbids poll and cancel without connections:manage; unknown id is 404 with it', async () => {
    const app = await buildApp()
    const ro = auth('connections:read')
    expect((await app.inject({ method: 'GET', url: '/api/oauth/openai/login/x', headers: ro })).statusCode).toBe(403)
    expect((await app.inject({ method: 'DELETE', url: '/api/oauth/openai/login/x', headers: ro })).statusCode).toBe(403)
    const rw = auth('connections:manage')
    expect((await app.inject({ method: 'GET', url: '/api/oauth/openai/login/x', headers: rw })).statusCode).toBe(404)
    await app.close()
  })

  it('starts a login with connections:manage (no tokens in the response)', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ device_auth_id: 'd', user_code: 'AB-12', interval: '5' }), { status: 200 }))
    const app = await buildApp()
    const res = await app.inject({ ...login, headers: auth('connections:manage') })
    await app.close()
    f.mockRestore()
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ status: 'pending', userCode: 'AB-12' })
    expect(JSON.stringify(res.json())).not.toContain('device_auth_id')
  })

  it('rejects creating an openai-oauth connection with neither login nor auth file', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'openai-oauth', label: 'o', credentials: {}, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('oauth_credentials_required')
  })

  it('the account model list (catalog) needs connections:read and model:read; an unknown connection is 404', async () => {
    const app = await buildApp()
    const only = (perms: string[]) => { seedAccount(perms, [openaiOAuthConnection]); return { authorization: 'Bearer valid-jwt-token' } }
    expect((await app.inject({ method: 'GET', url: '/api/connections/c1/catalog', headers: only(['connections:read']) })).statusCode).toBe(403)
    expect((await app.inject({ method: 'GET', url: '/api/connections/c1/catalog', headers: only(['model:read']) })).statusCode).toBe(403)
    expect((await app.inject({ method: 'GET', url: '/api/connections/nope/catalog', headers: only(['connections:read', 'model:read']) })).statusCode).toBe(404)
    await app.close()
  })

  it('lists the models the account can use (no per-token price, flags the imported ones)', async () => {
    mockCodexAuth.mockResolvedValue({ accessToken: 'tok', accountId: 'acc' })
    mockCodexModels.mockResolvedValue([{ id: 'gpt-5.6-terra' }])
    vi.spyOn(catalogFetcher, 'get').mockResolvedValue({} as any)
    const app = await buildApp()
    const headers = seedAccount(['connections:read', 'model:read'], [openaiOAuthConnection])
    const res = await app.inject({ method: 'GET', url: '/api/connections/c1/catalog', headers })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([expect.objectContaining({ id: 'gpt-5.6-terra', present: false })])
    expect(mockCodexModels).toHaveBeenCalledWith('tok', 'acc')
  })

  it('an expired account login answers 422 authorization_expired, not a 401', async () => {
    mockCodexAuth.mockResolvedValue({ accessToken: 'tok', accountId: 'acc' })
    mockCodexModels.mockRejectedValueOnce(Object.assign(new Error('account login expired, reconnect it'), { code: 'authorization_expired' }))
    vi.spyOn(catalogFetcher, 'get').mockResolvedValue({} as any)
    const app = await buildApp()
    const headers = seedAccount(['connections:read', 'model:read'], [openaiOAuthConnection])
    const res = await app.inject({ method: 'GET', url: '/api/connections/c1/catalog', headers })
    await app.close()
    expect(res.statusCode).toBe(422)
    expect(res.json().error).toBe('authorization_expired')
  })
})

// ─── ROUT-675: orphan models (connection missing) ────────────────────────────

describe('orphan models', () => {
  const orphan = { id: 'anthropic-oauth/claude-opus-4-6', connectionId: 'gone', upstreamModelId: 'claude-opus-4-6', cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 1 }
  async function setup() {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['model:read', 'model:write'] }]
      if (type === 'instances') return [orphan]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    return app
  }
  const headers = { authorization: 'Bearer valid-jwt-token' }

  it('GET /api/models lists the orphan with orphan:true', async () => {
    const app = await setup()
    const res = await app.inject({ method: 'GET', url: '/api/models', headers })
    await app.close()
    expect(res.json()).toEqual([expect.objectContaining({ id: orphan.id, provider: 'anthropic-oauth', orphan: true, enabled: false })])
  })

  it('POST test answers ok:false with a clear message', async () => {
    const app = await setup()
    const res = await app.inject({ method: 'POST', url: `/api/models/${encodeURIComponent(orphan.id)}/test`, headers })
    await app.close()
    expect(res.json()).toMatchObject({ ok: false, error: expect.stringContaining('no longer exists') })
  })

  it('DELETE /api/models/:id removes it', async () => {
    const app = await setup()
    const res = await app.inject({ method: 'DELETE', url: `/api/models/${encodeURIComponent(orphan.id)}`, headers })
    await app.close()
    expect(res.statusCode).toBe(204)
    expect(mockWriteConfig).toHaveBeenCalledWith('instances', [])
  })
})


// ─── ROUT-437: catalog sync on connections ───────────────────────────────────

describe('catalog sync on connections (ROUT-437)', () => {
  const headers = { authorization: 'Bearer valid-jwt-token' }
  const summary = { added: ['openai/gpt-4o'], unavailable: [], restored: [], skipped: [], catalogAvailable: true }

  function seed(perms: string[], data: { connections?: unknown[]; instances?: unknown[]; routers?: unknown[] } = {}) {
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: perms }]
      if (type === 'connections') return data.connections ?? []
      if (type === 'instances') return data.instances ?? []
      if (type === 'routers') return data.routers ?? []
      return []
    })
    mockWriteConfig.mockClear()
  }
  const conn = (over: Record<string, unknown> = {}) => ({ id: 'c1', providerId: 'openai', label: 'openai', credentials: {}, enabled: true, catalogSync: true, ...over })
  const writtenConnection = () => (mockWriteConfig.mock.calls.find(c => c[0] === 'connections')?.[1] as any[])[0]

  describe('POST /api/connections', () => {
    const create = async (providerId: string, extra: Record<string, unknown> = {}) => {
      const app = await buildApp()
      const res = await app.inject({ method: 'POST', url: '/api/connections', headers, payload: { providerId, label: providerId, credentials: {}, enabled: true, ...extra } })
      await app.close()
      return res
    }

    it('defaults catalogSync to on, syncs the new connection and returns the summary', async () => {
      seed(['connections:manage'])
      mockSync.mockResolvedValue(summary)
      const res = await create('openai')
      expect(res.statusCode).toBe(201)
      expect(res.json().sync).toEqual(summary)
      expect(res.json().catalogSync).toBe(true)
      expect(writtenConnection().catalogSync).toBe(true)
      expect(mockSync).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ connectionId: 'test-uuid-1234', actor: expect.objectContaining({ id: 'test-user-id', email: 'test@example.com' }) }))
    })

    it.each(['ollama', 'custom', 'azure-openai', 'omniroute'])('defaults catalogSync to off for %s and does not sync', async (providerId) => {
      seed(['connections:manage'])
      const res = await create(providerId)
      expect(res.statusCode).toBe(201)
      expect(res.json().catalogSync).toBe(false)
      expect(res.json().sync).toEqual({ added: [], unavailable: [], restored: [], skipped: [], catalogAvailable: false })
      expect(mockSync).not.toHaveBeenCalled()
    })

    it('stores a valid quota and rejects a units window without limit', async () => {
      seed(['connections:manage'])
      const quota = { header: false, declared: [{ window: 'unified-7d', unit: 'percent', used: 40, declaredAt: '2026-01-15T10:00:00Z' }] }
      const ok = await create('openai', { quota })
      expect(ok.statusCode).toBe(201)
      expect(writtenConnection().quota).toEqual(quota)
      const bad = await create('openai', { quota: { declared: [{ window: 'requests', unit: 'units', used: 1, declaredAt: '2026-01-15T10:00:00Z' }] } })
      expect(bad.statusCode).toBe(400)
    })

    it('a connection without quota stays without it (backward compatible)', async () => {
      seed(['connections:manage'])
      await create('openai')
      expect(writtenConnection()).not.toHaveProperty('quota')
    })

    it('honours an explicit catalogSync: false', async () => {
      seed(['connections:manage'])
      const res = await create('openai', { catalogSync: false })
      expect(res.json().catalogSync).toBe(false)
      expect(mockSync).not.toHaveBeenCalled()
    })

    it('still creates the connection when the sync fails', async () => {
      seed(['connections:manage'])
      mockSync.mockRejectedValue(new Error('catalog down'))
      const res = await create('openai')
      expect(res.statusCode).toBe(201)
      expect(res.json().sync.catalogAvailable).toBe(false)
      expect(writtenConnection().id).toBe('test-uuid-1234')
    })

    it('stays forbidden without connections:manage even with auto-load', async () => {
      seed(['model:read'])
      const res = await create('openai')
      expect(res.statusCode).toBe(403)
      expect(mockSync).not.toHaveBeenCalled()
    })
  })

  describe('PATCH /api/connections/:id', () => {
    const patch = async (payload: Record<string, unknown>) => {
      const app = await buildApp()
      const res = await app.inject({ method: 'PATCH', url: '/api/connections/c1', headers, payload })
      await app.close()
      return res
    }

    it('PATCH quota replaces it, null clears it, and omitting it keeps it', async () => {
      const stored = { header: false }
      seed(['connections:manage'], { connections: [conn({ quota: stored })] })
      await patch({ enabled: true })
      expect(writtenConnection().quota).toEqual(stored)
      seed(['connections:manage'], { connections: [conn({ quota: stored })] })
      await patch({ quota: { headerMaxAgeSec: 60 } })
      expect(writtenConnection().quota).toEqual({ headerMaxAgeSec: 60 })
      seed(['connections:manage'], { connections: [conn({ quota: stored })] })
      await patch({ quota: null })
      expect(writtenConnection()).not.toHaveProperty('quota')
    })

    it('GET quota lists the windows of the connection with their origin; 404 for an unknown one, 403 without read', async () => {
      const app = await buildApp()
      const quota = { declared: [{ window: 'unified-7d', unit: 'percent', used: 40, declaredAt: new Date().toISOString() }] }
      seed(['connections:read'], { connections: [conn({ quota })] })
      const ok = await app.inject({ method: 'GET', url: '/api/connections/c1/quota', headers })
      expect(ok.statusCode).toBe(200)
      expect(ok.json().windows).toEqual([expect.objectContaining({ window: 'unified-7d', kind: 'weekly', unit: 'percent', limit: 100, used: 40, remaining: 60, origin: 'declared', stale: false })])
      expect((await app.inject({ method: 'GET', url: '/api/connections/nope/quota', headers })).statusCode).toBe(404)
      seed([], { connections: [conn()] })
      expect((await app.inject({ method: 'GET', url: '/api/connections/c1/quota', headers })).statusCode).toBe(403)
      await app.close()
    })

    it('PATCH quota.weights keeps the declared windows and freeWindow sent with it; null clears the weights too (ROUT-1258)', async () => {
      const stored = { declared: [{ window: 'unified-7d', unit: 'percent', used: 40, declaredAt: '2026-01-15T10:00:00Z' }], freeWindow: 'unified-7d' }
      seed(['connections:manage'], { connections: [conn({ quota: stored })] })
      const res = await patch({ quota: { ...stored, weights: { input: 1, output: 0, cacheRead: 0.1, cacheWrite: 1.25 } } })
      expect(res.statusCode).toBe(200)
      expect(writtenConnection().quota).toEqual({ ...stored, weights: { input: 1, output: 0, cacheRead: 0.1, cacheWrite: 1.25 } })
      seed(['connections:manage'], { connections: [conn({ quota: { ...stored, weights: { output: 4 } } })] })
      await patch({ quota: null })
      expect(writtenConnection()).not.toHaveProperty('quota')
    })

    it('PATCH quota accepts a family window key in declared and freeWindow (ROUT-1349)', async () => {
      const quota = { declared: [{ window: 'unified-7d_opus', unit: 'percent', used: 40, declaredAt: '2026-01-15T10:00:00Z' }], freeWindow: 'unified-7d_opus' }
      seed(['connections:manage'], { connections: [conn()] })
      expect((await patch({ quota })).statusCode).toBe(200)
      expect(writtenConnection().quota).toEqual(quota)
      expect((await patch({ quota: { freeWindow: 'Unified 7d' } })).statusCode).toBe(400)
    })

    it.each([
      [{ input: -1 }, 'quota.weights.input'],
      [{ output: 'a' }, 'quota.weights.output'],
      [{ cacheRead: null }, 'quota.weights.cacheRead'],
      [{ reads: 1 }, 'quota.weights'],
    ])('PATCH quota.weights %j is a 400 validation_failed naming %s', async (weights, field) => {
      seed(['connections:manage'], { connections: [conn()] })
      const res = await patch({ quota: { weights } })
      expect(res.statusCode).toBe(400)
      expect(res.json().error).toBe('validation_failed')
      expect(JSON.stringify(res.json().fields)).toContain(field)
      expect(mockWriteConfig).not.toHaveBeenCalledWith('connections', expect.anything())
    })

    it('GET quota returns the effective weights of each model of the connection with their origin (ROUT-1258)', async () => {
      const app = await buildApp()
      const instances = [
        { id: 'openai/priced', connectionId: 'c1', upstreamModelId: 'priced', cost: { inputPerMillion: 2, outputPerMillion: 8, cachePerMillion: 0.5 } },
        { id: 'openai/free', connectionId: 'c1', upstreamModelId: 'free', cost: { inputPerMillion: 0, outputPerMillion: 0 } },
        { id: 'other/m', connectionId: 'c2', upstreamModelId: 'm', cost: { inputPerMillion: 1, outputPerMillion: 1 } },
      ]
      seed(['connections:read'], { connections: [conn({ quota: { weights: { output: 3 } } })], instances })
      const res = await app.inject({ method: 'GET', url: '/api/connections/c1/quota', headers })
      expect(res.statusCode).toBe(200)
      const unknown = { value: null, origin: 'unknown' }
      expect(res.json().weights).toEqual([
        { modelId: 'openai/priced', input: { value: 1, origin: 'price' }, output: { value: 3, origin: 'set' }, cacheRead: { value: 0.25, origin: 'price' }, cacheWrite: unknown },
        { modelId: 'openai/free', input: unknown, output: { value: 3, origin: 'set' }, cacheRead: unknown, cacheWrite: unknown },
      ])
      seed(['connections:read'], { connections: [conn()] })
      expect((await app.inject({ method: 'GET', url: '/api/connections/c1/quota', headers })).json().weights).toEqual([])
      await app.close()
    })

    it('PATCH accepts quota.provider and keeps it (ROUT-1362)', async () => {
      seed(['connections:manage'], { connections: [conn()] })
      const provider = { enabled: true, intervalSec: 30, maxAgeSec: 600, historyHours: 744 }
      expect((await patch({ quota: { provider } })).statusCode).toBe(200)
      expect(writtenConnection().quota).toEqual({ provider })
    })

    it.each([
      [{ intervalSec: 29 }, 'quota.provider.intervalSec'],
      [{ intervalSec: 3601 }, 'quota.provider.intervalSec'],
      [{ maxAgeSec: 0 }, 'quota.provider.maxAgeSec'],
      [{ historyHours: 745 }, 'quota.provider.historyHours'],
      [{ token: 'x' }, 'quota.provider'],
    ])('PATCH quota.provider %j is a 400 validation_failed naming %s', async (provider, field) => {
      seed(['connections:manage'], { connections: [conn()] })
      const res = await patch({ quota: { provider } })
      expect(res.statusCode).toBe(400)
      expect(res.json().error).toBe('validation_failed')
      expect(JSON.stringify(res.json().fields)).toContain(field)
      expect(mockWriteConfig).not.toHaveBeenCalledWith('connections', expect.anything())
    })

    it.each([
      [{ credentials: { apiKey: 'sk-new' } }, false],
      [{ endpoint: 'https://other.test/v1' }, false],
      [{ providerId: 'anthropic' }, false],
      [{ credentials: {} }, true],
      [{ label: 'renamed', endpoint: '' }, true],
    ])('PATCH %j keeps the provider read of the connection: %s (ROUT-1362)', async (payload, kept) => {
      recordProviderRead('c1', [{ window: 'unified-7d', unit: 'percent', limit: 100, used: 40 }])
      seed(['connections:manage'], { connections: [conn({ credentials: { apiKey: 'sk-old' } })] })
      expect((await patch(payload)).statusCode).toBe(200)
      expect(getProviderRead('c1') !== undefined).toBe(kept)
    })

    it('GET quota shows a provider read with origin provider, and no credential (ROUT-1362)', async () => {
      const app = await buildApp()
      recordProviderRead('c1', [{ window: 'unified-7d', unit: 'percent', limit: 100, used: 55 }])
      seed(['connections:read'], { connections: [conn({ credentials: { apiKey: 'sk-top-secret' }, quota: { provider: { enabled: true } } })] })
      const res = await app.inject({ method: 'GET', url: '/api/connections/c1/quota', headers })
      expect(res.json().windows).toEqual([expect.objectContaining({ window: 'unified-7d', origin: 'provider', used: 55, remaining: 45, stale: false })])
      expect(res.body).not.toContain('sk-top-secret')
      await app.close()
      clearProviderQuota()
    })

    it('PATCH quota needs connections:manage', async () => {
      seed(['connections:read'], { connections: [conn()] })
      expect((await patch({ quota: { header: false } })).statusCode).toBe(403)
    })

    it.each([[undefined], [false]])('syncs and returns the summary when catalogSync goes from %s to true', async (before) => {
      seed(['connections:manage'], { connections: [conn(before === undefined ? { catalogSync: undefined } : { catalogSync: before })] })
      mockSync.mockResolvedValue(summary)
      const res = await patch({ catalogSync: true })
      expect(res.statusCode).toBe(200)
      expect(res.json().sync).toEqual(summary)
      expect(mockSync).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ connectionId: 'c1' }))
    })

    it('does not sync, and has no sync field, when catalogSync is already on', async () => {
      seed(['connections:manage'], { connections: [conn()] })
      const res = await patch({ catalogSync: true })
      expect(res.json().sync).toBeUndefined()
      expect(mockSync).not.toHaveBeenCalled()
    })

    it('turning catalogSync off does not sync', async () => {
      seed(['connections:manage'], { connections: [conn()] })
      const res = await patch({ catalogSync: false })
      expect(res.json()).toMatchObject({ catalogSync: false })
      expect(res.json().sync).toBeUndefined()
      expect(mockSync).not.toHaveBeenCalled()
    })
  })

  describe('POST /api/connections/:id/sync', () => {
    const sync = async () => {
      const app = await buildApp()
      const res = await app.inject({ method: 'POST', url: '/api/connections/c1/sync', headers })
      await app.close()
      return res
    }

    it('returns the summary (200) with connections:manage', async () => {
      seed(['connections:manage'], { connections: [conn()] })
      mockSync.mockResolvedValue(summary)
      const res = await sync()
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual(summary)
      expect(mockSync).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ connectionId: 'c1' }))
    })

    it('records catalog:sync in the audit log even when nothing changed', async () => {
      seed(['connections:manage'], { connections: [conn()] })
      mockSync.mockResolvedValue({ added: [], unavailable: [], restored: [], skipped: [], catalogAvailable: true })
      await sync()
      expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({ action: 'catalog:sync', result: 'success', userId: 'test-user-id' }))
    })

    it('returns 403 without connections:manage and audits forbidden', async () => {
      seed(['connections:read'], { connections: [conn()] })
      const res = await sync()
      expect(res.statusCode).toBe(403)
      expect(mockSync).not.toHaveBeenCalled()
      expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({ action: 'connections:manage', result: 'forbidden' }))
    })

    it('returns 404 for an unknown connection', async () => {
      seed(['connections:manage'], { connections: [] })
      expect((await sync()).statusCode).toBe(404)
    })

    it.each([[{ catalogSync: false }], [{ catalogSync: undefined }]])('returns 400 catalog_sync_disabled when catalogSync is off (%o)', async (over) => {
      seed(['connections:manage'], { connections: [conn(over)] })
      const res = await sync()
      expect(res.statusCode).toBe(400)
      expect(res.json().error).toBe('catalog_sync_disabled')
      expect(mockSync).not.toHaveBeenCalled()
    })
  })

  describe('DELETE /api/connections/:id', () => {
    const del = async () => {
      const app = await buildApp()
      const res = await app.inject({ method: 'DELETE', url: '/api/connections/c1', headers })
      await app.close()
      return res
    }
    const catalogModel = (id: string) => ({ id, connectionId: 'c1', upstreamModelId: id, source: 'catalog', enabled: false, isNew: true, cost: {}, contextWindow: 0 })
    const instancesWritten = () => mockWriteConfig.mock.calls.find(c => c[0] === 'instances')?.[1] as any[] | undefined

    it('drops unused catalog models with the connection and audits removedModels', async () => {
      seed(['connections:manage'], {
        connections: [conn()],
        instances: [catalogModel('openai/a'), catalogModel('openai/b'), { id: 'other', connectionId: 'c2', upstreamModelId: 'o', cost: {}, contextWindow: 0 }],
      })
      const res = await del()
      expect(res.statusCode).toBe(204)
      expect(instancesWritten()!.map(i => i.id)).toEqual(['other'])
      expect(mockWriteConfig).toHaveBeenCalledWith('connections', [])
      expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({ action: 'connection:delete', details: { id: 'c1', removedModels: ['openai/a', 'openai/b'] } }))
    })

    it('returns 409 naming a catalog model a router uses and writes nothing', async () => {
      seed(['connections:manage'], {
        connections: [conn()],
        instances: [catalogModel('openai/a'), catalogModel('openai/b')],
        routers: [{ id: 'r1', name: 'R', models: [{ modelId: 'openai/b' }], tokens: [] }],
      })
      const res = await del()
      expect(res.statusCode).toBe(409)
      expect(res.json().usedBy).toEqual(['openai/b'])
      expect(mockWriteConfig).not.toHaveBeenCalled()
    })

    it('returns 409 for a hand-made model even next to unused catalog models', async () => {
      seed(['connections:manage'], {
        connections: [conn()],
        instances: [catalogModel('openai/a'), { id: 'hand', connectionId: 'c1', upstreamModelId: 'hand', cost: {}, contextWindow: 0 }],
      })
      const res = await del()
      expect(res.statusCode).toBe(409)
      expect(res.json().usedBy).toEqual(['hand'])
      expect(mockWriteConfig).not.toHaveBeenCalled()
    })
  })
})

describe('catalog per connection: GET /api/connections/:id/catalog, POST /api/connections/:id/models/import (ROUT-768)', () => {
  const conn = { id: 'c1', providerId: 'openai', label: 'openai', credentials: {}, enabled: true }
  const custom = { id: 'c9', providerId: 'custom', label: 'mine', credentials: {}, enabled: true }
  const cat = { openai: { endpoint: 'x', models: [
    { id: 'gpt-a', input: 1, output: 2, contextWindow: 1000 }, { id: 'gpt-b', input: 3, output: 4 }, { id: 'gpt-c', input: 5, output: 6 },
    { id: 'gpt-old', input: 1, output: 1, deprecated: true },
  ] } }
  const PERMS = ['model:write', 'model:read', 'connections:manage', 'connections:read']
  function setup(instances: unknown[], perms: string[] = PERMS) {
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    vi.spyOn(catalogFetcher, 'get').mockResolvedValue(cat as any)
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: perms }]
      if (type === 'connections') return [conn, custom]
      if (type === 'instances') return instances
      return []
    })
  }
  const call = async (method: 'GET' | 'POST', url: string, body?: unknown) => {
    const app = await buildApp()
    const res = await app.inject({ method, url, headers: { authorization: 'Bearer t' }, ...(body !== undefined ? { payload: body as any } : {}) })
    await app.close()
    return res
  }
  const post = (url: string, body: unknown) => call('POST', url, body)
  const URL = '/api/connections/c1/models/import'
  const other = (id: string, conn: string, up: string) => ({ id, connectionId: conn, upstreamModelId: up, cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 0 })

  it('GET catalog lists the provider models with present for THIS connection only', async () => {
    setup([other('openai/gpt-a', 'c1', 'gpt-a'), other('second/gpt-b', 'c2', 'gpt-b')])
    const res = await call('GET', '/api/connections/c1/catalog')
    expect(res.statusCode).toBe(200)
    expect(res.json().map((e: any) => [e.id, e.provider, e.present])).toEqual([['gpt-a', 'openai', true], ['gpt-b', 'openai', false], ['gpt-c', 'openai', false]])
  })

  it('GET catalog: 422 connection_without_catalog, 404 unknown, 403 without model:read', async () => {
    setup([])
    const none = await call('GET', '/api/connections/c9/catalog')
    expect(none.statusCode).toBe(422)
    expect(none.json()).toMatchObject({ error: 'connection_without_catalog' })
    expect(none.json().message).toContain('add the model by hand')
    expect(none.json().message).not.toContain('lists only verified')
    expect((await call('GET', '/api/connections/zz/catalog')).statusCode).toBe(404)
    setup([], ['connections:read'])
    expect((await call('GET', '/api/connections/c1/catalog')).statusCode).toBe(403)
  })

  it('creates the chosen models enabled and not new, and reports the skipped ones', async () => {
    setup([other('other/gpt-b', 'c1', 'gpt-b')])
    const res = await post(URL, { models: ['gpt-a', 'gpt-b', 'nope', 'gpt-a'] })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ added: ['openai/gpt-a'], skipped: [
      { upstreamModelId: 'gpt-b', reason: 'already_present' }, { upstreamModelId: 'nope', reason: 'not_in_catalog' }] })
    const written = mockWriteConfig.mock.calls.find(c => c[0] === 'instances')![1]
    const created = written.find((i: any) => i.id === 'openai/gpt-a')
    expect(created).toMatchObject({ connectionId: 'c1', upstreamModelId: 'gpt-a', enabled: true, source: 'catalog', contextWindow: 1000 })
    expect(created.isNew).toBeUndefined()
  })

  it('a deprecated catalog model is not proposed and not imported: not_in_catalog (ROUT-938)', async () => {
    setup([])
    expect((await call('GET', '/api/connections/c1/catalog')).json().map((e: any) => e.id)).not.toContain('gpt-old')
    const res = await post(URL, { models: ['gpt-old', 'gpt-a'] })
    expect(res.json()).toEqual({ added: ['openai/gpt-a'], skipped: [{ upstreamModelId: 'gpt-old', reason: 'not_in_catalog' }] })
    // a provider whose catalog holds only deprecated models has no catalog at all
    vi.spyOn(catalogFetcher, 'get').mockResolvedValue({ openai: { endpoint: 'x', models: [{ id: 'gpt-old', input: 1, output: 2, deprecated: true }] } } as any)
    expect((await post(URL, { models: ['gpt-old'] })).statusCode).toBe(422)
  })

  it('a model with no official price, or a kind no router serves, is not proposed nor importable (ROUT-939)', async () => {
    setup([])
    vi.spyOn(catalogFetcher, 'get').mockResolvedValue({ openai: { endpoint: 'x', models: [
      { id: 'gpt-a', input: 1, output: 2 }, { id: 'gpt-free', input: 0, output: 0 },
      { id: 'gpt-noprice' }, { id: 'gpt-realtime-x', input: 1, output: 2 },
    ] } } as any)
    expect((await call('GET', '/api/connections/c1/catalog')).json().map((e: any) => e.id)).toEqual(['gpt-a', 'gpt-free'])
    const res = await post(URL, { models: ['gpt-noprice', 'gpt-realtime-x', 'gpt-free'] })
    expect(res.json()).toMatchObject({ added: ['openai/gpt-free'], skipped: [
      { upstreamModelId: 'gpt-noprice', reason: 'not_in_catalog' }, { upstreamModelId: 'gpt-realtime-x', reason: 'not_in_catalog' }] })
  })

  it('answers no verified-wording field on the catalog or the import (ROUT-938)', async () => {
    setup([])
    const listed = (await call('GET', '/api/connections/c1/catalog')).body
    expect(JSON.stringify(listed)).not.toMatch(/verified/i)
  })

  it('enabled:false creates them disabled; importing again adds nothing (idempotent)', async () => {
    setup([])
    expect((await post(URL, { models: ['gpt-a'], enabled: false })).json().added).toEqual(['openai/gpt-a'])
    const written = mockWriteConfig.mock.calls.find(c => c[0] === 'instances')![1]
    expect(written[0]).toMatchObject({ id: 'openai/gpt-a', enabled: false })
    mockWriteConfig.mockClear()
    setup(written)
    expect((await post(URL, { models: ['gpt-a'] })).json()).toEqual({ added: [], skipped: [{ upstreamModelId: 'gpt-a', reason: 'already_present' }] })
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('reports id_taken and writes nothing when nothing is added', async () => {
    setup([other('openai/gpt-c', 'c2', 'gpt-c')])
    const res = await post(URL, { models: ['gpt-c'] })
    expect(res.json()).toEqual({ added: [], skipped: [{ upstreamModelId: 'gpt-c', reason: 'id_taken' }] })
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('400 validation_failed with fields, 404 unknown, 422 without catalog', async () => {
    setup([])
    const bad = await post(URL, { models: [] })
    expect(bad.statusCode).toBe(400)
    expect(bad.json()).toMatchObject({ error: 'validation_failed', fields: [{ path: 'models' }] })
    expect((await post('/api/connections/zz/models/import', { models: ['gpt-a'] })).statusCode).toBe(404)
    const none = await post('/api/connections/c9/models/import', { models: ['gpt-a'] })
    expect(none.statusCode).toBe(422)
    expect(none.json().error).toBe('connection_without_catalog')
  })

  it('import with kind applies it to every selected model and pins it; without kind the catalog and the id decide (ROUT-1106)', async () => {
    setup([])
    vi.spyOn(catalogFetcher, 'get').mockResolvedValue({ openai: { endpoint: 'x', models: [
      { id: 'gpt-a', input: 1, output: 2 }, { id: 'text-embedding-3-small', input: 0.02, output: 0 },
    ] } } as any)
    const listed = (await call('GET', '/api/connections/c1/catalog')).json()
    expect(listed.map((e: any) => [e.id, e.kind])).toEqual([['gpt-a', 'chat'], ['text-embedding-3-small', 'embedding']])
    expect((await post(URL, { models: ['gpt-a', 'text-embedding-3-small'] })).statusCode).toBe(200)
    let written = mockWriteConfig.mock.calls.find(c => c[0] === 'instances')![1]
    expect(written.map((i: any) => [i.id, i.capabilities, i.fieldOverrides])).toEqual([
      ['openai/gpt-a', undefined, undefined], ['openai/text-embedding-3-small', { embedding: true }, undefined]])
    mockWriteConfig.mockClear()
    expect((await post(URL, { models: ['gpt-a', 'text-embedding-3-small'], kind: 'decision' })).statusCode).toBe(200)
    written = mockWriteConfig.mock.calls.find(c => c[0] === 'instances')![1]
    expect(written.map((i: any) => [i.capabilities, i.fieldOverrides])).toEqual([
      [{ decision: true }, { capabilities: true }], [{ decision: true }, { capabilities: true }]])
  })

  it('import with an unknown kind is 400 on fields.kind and writes nothing (ROUT-1106)', async () => {
    setup([])
    const bad = await post(URL, { models: ['gpt-a'], kind: 'image' })
    expect(bad.statusCode).toBe(400)
    expect(bad.json()).toMatchObject({ error: 'validation_failed', fields: [{ path: 'kind' }] })
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('403 unless the user has both connections:manage and model:write', async () => {
    setup([], ['model:write'])
    expect((await post(URL, { models: ['gpt-a'] })).statusCode).toBe(403)
    setup([], ['connections:manage'])
    expect((await post(URL, { models: ['gpt-a'] })).statusCode).toBe(403)
  })
})

// ─── ROUT-935: OAuth token inputs: ends trimmed, inner whitespace refused ─────

describe('OAuth token whitespace (ROUT-935)', () => {
  it('refuses a POST with a space inside the anthropic-oauth token and writes nothing', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'anthropic-oauth', label: 'x', credentials: { oauthPlain: 'sk-ant-oat01-abc def' }, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: 'oauth_token_whitespace', fields: [{ path: 'credentials.oauthPlain' }] })
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('trims the ends of the token on POST and stores the clean token', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST', url: '/api/connections', headers: auth('connections:manage'),
      payload: { providerId: 'anthropic-oauth', label: 'x', credentials: { oauthPlain: '  sk-ant-oat01-abc\n' }, enabled: true },
    })
    await app.close()
    expect(res.statusCode).toBe(201)
    const persisted = (mockWriteConfig.mock.calls[0]?.[1] as any[])[0]
    expect(decryptCredential(persisted.credentials.oauthEnc)).toBe('sk-ant-oat01-abc')
  })

  it('refuses a PATCH with an inner line break and writes nothing', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return [{ id: 'c1', providerId: 'anthropic-oauth', label: 'Claude', credentials: {}, enabled: true }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' },
      payload: { label: 'New', credentials: { oauthPlain: 'sk-ant-oat01-abc\ndef' } },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('oauth_token_whitespace')
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('refuses an openai-oauth token with a space, but accepts a spaced auth file path (the path is not a token)', () => {
    expect(oauthTokenWhitespaceBody('openai-oauth', { oauthPlain: 'a b' }, k => k)).toMatchObject({ error: 'oauth_token_whitespace' })
    expect(oauthTokenWhitespaceBody('openai-oauth', { apiKey: '/root/my dir/auth.json' }, k => k)).toBeNull()
  })

  it('does not check api-key providers', () => {
    expect(oauthTokenWhitespaceBody('anthropic', { apiKey: 'sk ant' }, k => k)).toBeNull()
  })

  it('trims the oauth token and the openai auth path in buildConnectionCredentials', () => {
    const creds = buildConnectionCredentials('anthropic-oauth', { apiKey: ' tok \n' })
    expect(decryptCredential(creds.oauthEnc as string)).toBe('tok')
    expect(buildConnectionCredentials('openai-oauth', { apiKey: ' /root/a.json ' })).toEqual({ authFilePath: '/root/a.json' })
  })
})

// ─── ROUT-655: GitHub Copilot device authorization ───────────────────────────

describe('GitHub Copilot connection routes', () => {
  const url = (path: string) => `/api/connections/github-copilot/${path}`
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
  const headers = { authorization: 'Bearer valid-jwt-token' }

  beforeAll(async () => {
    mockGetOrCreateSecret.mockResolvedValue('d'.repeat(64))
    await loadCredentialKey()
  })
  afterEach(() => vi.unstubAllGlobals())

  /** GitHub stub: the device is already approved; the token exchange answers `exchangeStatus`. */
  function stubGithub(exchangeStatus = 200) {
    vi.stubGlobal('fetch', vi.fn(async (input: string) => input.includes('access_token')
      ? reply({ access_token: 'gho_secret' })
      : reply(exchangeStatus === 200 ? { token: 'cop', expires_at: 4102444800 } : {}, exchangeStatus)))
  }
  const poll = (app: Awaited<ReturnType<typeof buildApp>>) =>
    app.inject({ method: 'POST', url: url('device-poll'), headers, payload: { deviceCode: 'dc' } })
  const create = (app: Awaited<ReturnType<typeof buildApp>>, credentials: object, providerId = 'github-copilot') =>
    app.inject({ method: 'POST', url: '/api/connections', headers, payload: { providerId, credentials, enabled: true } })

  it('requires connections:manage on both device routes', async () => {
    const app = await buildApp()
    const a = await app.inject({ method: 'POST', url: url('device-code'), headers: auth('connections:read') })
    const b = await app.inject({ method: 'POST', url: url('device-poll'), headers: auth('connections:read'), payload: { deviceCode: 'x' } })
    await app.close()
    expect([a.statusCode, b.statusCode]).toEqual([403, 403])
  })

  it('answers 502 github_unreachable when GitHub cannot be reached', async () => {
    const app = await buildApp()
    auth('connections:manage')
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ENOTFOUND') }))
    const res = await app.inject({ method: 'POST', url: url('device-code'), headers })
    await app.close()
    expect(res.statusCode).toBe(502)
    expect(res.json().error).toBe('github_unreachable')
  })

  it('never returns the GitHub token: the id creates the connection once, encrypted', async () => {
    const app = await buildApp()
    auth('connections:manage')
    stubGithub()
    const done = await poll(app)
    expect(done.json().status).toBe('authorized')
    expect(done.body).not.toContain('gho_secret')
    const { authorizationId } = done.json()

    mockWriteConfig.mockClear()
    const ok = await create(app, { authorizationId })
    expect(ok.statusCode).toBe(201)
    expect(ok.body).not.toContain('gho_secret')
    const written = JSON.stringify(mockWriteConfig.mock.calls)
    expect(written).toContain('oauthEnc')
    expect(written).not.toContain('gho_secret')
    expect(JSON.stringify(vi.mocked(logAudit).mock.calls)).not.toContain('gho_secret')

    const reused = await create(app, { authorizationId })
    await app.close()
    expect(reused.statusCode).toBe(400)
    expect(reused.json().error).toBe('authorization_expired')
  })

  it('refuses an unknown id, another provider and an expired id, writing nothing', async () => {
    const app = await buildApp()
    auth('connections:manage')
    stubGithub()
    const { authorizationId } = (await poll(app)).json()
    mockWriteConfig.mockClear()
    expect((await create(app, { authorizationId: 'nope' })).json().error).toBe('authorization_expired')
    expect((await create(app, { authorizationId }, 'openai')).statusCode).toBe(400)
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000)
    expect((await create(app, { authorizationId })).statusCode).toBe(400)
    now.mockRestore()
    await app.close()
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('reports no_access when the account has no Copilot, and keeps the id on a transient failure', async () => {
    const app = await buildApp()
    auth('connections:manage')
    stubGithub(403)
    expect((await poll(app)).json()).toEqual({ status: 'no_access' })
    stubGithub(500)
    expect((await poll(app)).json().status).toBe('authorized')
    await app.close()
  })

  it('rejects a github-copilot connection created without authorization', async () => {
    const app = await buildApp()
    auth('connections:manage')
    const res = await create(app, {})
    await app.close()
    expect(res.statusCode).toBe(400)
  })

  describe('models of the account (ROUT-655)', () => {
    const connection = () => ({ id: 'c1', label: 'cop', providerId: 'github-copilot', enabled: true, credentials: { oauthEnc: encryptCredential('gho_secret') } })
    function seed(instances: unknown[] = []) {
      auth('connections:read')
      mockVerifyToken.mockReturnValue({ sub: 'u', role: 'r' } as any)
      mockReadConfig.mockImplementation(async (key: string) => key === 'connections' ? [connection()]
        : key === 'instances' ? instances
        : key === 'roles' ? [{ id: 'r', name: 'r', permissions: ['connections:read', 'connections:manage', 'model:read', 'model:write'] }]
        : key === 'users' ? [{ id: 'u', roleId: 'r' }] : [])
    }
    function stubAccount(status = 200) {
      clearCopilotSessions()
      vi.stubGlobal('fetch', vi.fn(async (input: string) => input.endsWith('/copilot_internal/v2/token')
        ? reply({ token: 'cop', expires_at: 4102444800 })
        : reply({ data: [
          { id: 'gpt-4.1', name: 'GPT-4.1', capabilities: { type: 'chat', limits: { max_context_window_tokens: 128000 }, supports: { tool_calls: true } } },
          { id: 'off', policy: { state: 'disabled' } },
          { id: 'embed', capabilities: { type: 'embeddings' } },
        ] }, status)))
    }

    it('lists the chat models of the subscription and imports them without price', async () => {
      const app = await buildApp()
      seed()
      stubAccount()
      const list = await app.inject({ method: 'GET', url: '/api/connections/c1/catalog', headers })
      expect(list.json()).toEqual([expect.objectContaining({ id: 'gpt-4.1', contextWindow: 128000, pricing: null, present: false })])
      mockWriteConfig.mockClear()
      const res = await app.inject({ method: 'POST', url: '/api/connections/c1/models/import', headers, payload: { models: ['gpt-4.1', 'off'] } })
      await app.close()
      const saved = mockWriteConfig.mock.calls.find(c => c[0] === 'instances')![1]
      expect(res.json()).toEqual({ added: ['cop/gpt-4.1'], skipped: [{ upstreamModelId: 'off', reason: 'not_in_catalog' }] })
      expect(saved).toEqual([expect.objectContaining({ id: 'cop/gpt-4.1', connectionId: 'c1', upstreamModelId: 'gpt-4.1', enabled: true })])
      expect(saved[0]).not.toHaveProperty('source')
      expect(saved[0]).not.toHaveProperty('cost')
    })

    it.each([[401, 422, 'authorization_expired'], [403, 422, 'authorization_expired'], [500, 502, 'github_unreachable']])(
      'an account answering %i is a %i %s', async (upstream, status, error) => {
        const app = await buildApp()
        seed()
        stubAccount(upstream)
        const res = await app.inject({ method: 'GET', url: '/api/connections/c1/catalog', headers })
        await app.close()
        expect(res.statusCode).toBe(status)
        expect(res.json().error).toBe(error)
        expect(res.body).not.toContain('gho_secret')
      })
  })

  it('has no upstream model list (ROUT-862)', async () => {
    const app = await buildApp()
    auth('connections:read')
    const res = await app.inject({ method: 'GET', url: '/api/connections/c1/upstream-models', headers })
    await app.close()
    expect(res.statusCode).toBe(404)
  })
})

// ─── ROUT-699 (AC3, AC5): an imported auth.json is checked on save; the API catalog is not synced by default ───

describe('openai-oauth auth file on save (ROUT-699)', () => {
  const create = async (credentials: Record<string, unknown>) => {
    const headers = auth('connections:manage')
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/connections', headers, payload: { providerId: 'openai-oauth', label: 'chatgpt', credentials, enabled: true } })
    await app.close()
    return res
  }

  it('refuses a missing file with an actionable message that does not carry the path', async () => {
    const res = await create({ authFilePath: '/nonexistent-rout699/auth.json' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('auth_file_invalid')
    expect(res.json().message).toMatch(/does not exist on the host running Routerly/)
    expect(res.json().message).not.toContain('/nonexistent-rout699')
  })

  it('refuses a malformed file', async () => {
    const { mkdtemp, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'rout699-')); const p = join(dir, 'auth.json')
    await writeFile(p, '{oops')
    const res = await create({ authFilePath: p })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('auth_file_invalid')
    expect(res.json().message).toMatch(/not valid JSON/)
  })

  it('accepts a valid file and leaves catalog sync off: the account models are not the API catalog (AC5)', async () => {
    const { mkdtemp, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'rout699-')); const p = join(dir, 'auth.json')
    await writeFile(p, JSON.stringify({ tokens: { access_token: 'h.e.s', refresh_token: 'r', account_id: 'acc' } }))
    const res = await create({ authFilePath: p })
    expect(res.statusCode).toBe(201)
    expect(res.json().catalogSync).toBe(false)
  })

  // CLI (--api-key) and dashboard send the path in credentials.apiKey: it is checked the same way.
  describe('path sent as apiKey (CLI and dashboard form)', () => {
    const files = async () => {
      const { mkdtemp, writeFile } = await import('node:fs/promises')
      const { tmpdir } = await import('node:os')
      const { join } = await import('node:path')
      const dir = await mkdtemp(join(tmpdir(), 'rout699-'))
      const bad = join(dir, 'bad.json'); await writeFile(bad, '{oops')
      const incomplete = join(dir, 'incomplete.json'); await writeFile(incomplete, JSON.stringify({ tokens: { access_token: 'h.e.s' } }))
      return { missing: join(dir, 'missing.json'), bad, incomplete }
    }

    it.each([
      ['missing', /does not exist on the host running Routerly/],
      ['bad', /not valid JSON/],
      ['incomplete', /refresh/i],
    ] as const)('POST refuses a %s file', async (kind, message) => {
      const f = await files()
      const res = await create({ apiKey: f[kind] })
      expect(res.statusCode).toBe(400)
      expect(res.json().error).toBe('auth_file_invalid')
      expect(res.json().message).toMatch(message)
      // Named on the field that carried the path, so the dashboard shows it under that field.
      expect(res.json().fields).toEqual([{ path: 'credentials.apiKey', message: res.json().message }])
    })

    it('PATCH refuses a malformed file and leaves the stored connection untouched', async () => {
      const f = await files()
      const headers = auth('connections:manage')
      const base = mockReadConfig.getMockImplementation()!
      mockReadConfig.mockImplementation(async (type: string) =>
        type === 'connections' ? [{ id: 'c1', providerId: 'openai-oauth', label: 'chatgpt', credentials: { authFilePath: '/ok/auth.json' }, enabled: true }] : base(type))
      const app = await buildApp()
      const res = await app.inject({ method: 'PATCH', url: '/api/connections/c1', headers, payload: { credentials: { apiKey: f.bad } } })
      await app.close()
      expect(res.statusCode).toBe(400)
      expect(res.json().error).toBe('auth_file_invalid')
      expect(mockWriteConfig).not.toHaveBeenCalledWith('connections', expect.anything())
    })
  })
})

describe('connection quotaBased flag (ROUT-1059)', () => {
  const stored = [{ id: 'c1', providerId: 'custom', label: 'Old', credentials: {}, enabled: true }]

  it('PATCH sets the explicit flag and writes it to the connection', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return stored
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' },
      payload: { quotaBased: true },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).quotaBased).toBe(true)
    const written = mockWriteConfig.mock.calls.find(c => c[0] === 'connections')
    expect((written![1] as Array<{ quotaBased?: boolean }>)[0]!.quotaBased).toBe(true)
  })

  it('PATCH null clears the flag back to automatic (the key is absent afterwards)', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return [{ ...stored[0]!, quotaBased: false }]
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' },
      payload: { quotaBased: null },
    })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).quotaBased).toBeUndefined()
    expect('quotaBased' in (mockWriteConfig.mock.calls.find(c => c[0] === 'connections')![1] as object[])[0]!).toBe(false)
  })

  it('rejects a non-boolean quotaBased with 400', async () => {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: ['connections:manage'] }]
      if (type === 'connections') return stored
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method: 'PATCH', url: '/api/connections/c1', headers: { authorization: 'Bearer valid-jwt-token' },
      payload: { quotaBased: 'yes' },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
  })
})

describe('connection quotaCost (ROUT-1061)', () => {
  const cost = { inputPerMillion: 12, outputPerMillion: 60 }
  const stored = [{ id: 'c1', providerId: 'anthropic-oauth', label: 'Sub', credentials: { oauthEnc: 'x' }, enabled: true, quotaCost: cost }]
  async function send(method: 'POST' | 'PATCH' | 'GET', payload?: object, permissions = ['connections:manage']) {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [testUser]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions }]
      if (type === 'connections') return structuredClone(stored)
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    const res = await app.inject({
      method, url: method === 'PATCH' ? '/api/connections/c1' : '/api/connections',
      headers: { authorization: 'Bearer valid-jwt-token' }, ...(payload ? { payload } : {}),
    })
    await app.close()
    return res
  }
  const writtenList = () => mockWriteConfig.mock.calls.find(c => c[0] === 'connections')?.[1] as Array<Record<string, unknown>> | undefined
  const create = (extra: object, permissions?: string[]) =>
    send('POST', { providerId: 'openai', label: 'New', credentials: { apiKey: 'sk' }, enabled: true, ...extra }, permissions)

  it('POST stores it and returns it; null on create means none', async () => {
    const res = await create({ quotaCost: cost })
    expect(res.statusCode).toBe(201)
    expect(res.json().quotaCost).toEqual(cost)
    expect(writtenList()!.at(-1)!['quotaCost']).toEqual(cost)
    mockWriteConfig.mockClear()
    expect((await create({ quotaCost: null })).statusCode).toBe(201)
    expect(writtenList()!.at(-1)).not.toHaveProperty('quotaCost')
  })

  it('PATCH replaces it, keeps it when not named and removes it with null', async () => {
    const next = { inputPerMillion: 0, outputPerMillion: 0 }
    expect((await send('PATCH', { quotaCost: next })).json().quotaCost).toEqual(next)
    expect(writtenList()![0]!['quotaCost']).toEqual(next)
    mockWriteConfig.mockClear()
    expect((await send('PATCH', { enabled: false })).json().quotaCost).toEqual(cost)
    mockWriteConfig.mockClear()
    const cleared = await send('PATCH', { quotaCost: null })
    expect(cleared.statusCode).toBe(200)
    expect(cleared.json()).not.toHaveProperty('quotaCost')
    expect(writtenList()![0]).not.toHaveProperty('quotaCost')
  })

  it.each([
    [{ inputPerMillion: 1 }, 'quotaCost.outputPerMillion'],
    [{ inputPerMillion: -1, outputPerMillion: 1 }, 'quotaCost.inputPerMillion'],
    [{ inputPerMillion: 1, outputPerMillion: '2' }, 'quotaCost.outputPerMillion'],
    [{ inputPerMillion: 1, outputPerMillion: 2, cachePerMillion: 1 }, 'quotaCost'],
    [12, 'quotaCost'],
  ])('400 validation_failed naming the field for %j, on POST and PATCH', async (quotaCost, path) => {
    for (const res of [await create({ quotaCost }), await send('PATCH', { quotaCost })]) {
      expect(res.statusCode).toBe(400)
      expect(res.json()).toMatchObject({ error: 'validation_failed', fields: [{ path }] })
    }
    expect(writtenList()).toBeUndefined()
  })

  it('403 without connections:manage (viewer holds only connections:read), nothing written', async () => {
    expect((await create({ quotaCost: cost }, ['connections:read'])).statusCode).toBe(403)
    expect((await send('PATCH', { quotaCost: null }, ['connections:read'])).statusCode).toBe(403)
    expect(writtenList()).toBeUndefined()
  })

  it('GET returns it with connections:read, 403 without', async () => {
    const res = await send('GET', undefined, ['connections:read'])
    expect(res.json()[0].quotaCost).toEqual(cost)
    expect((await send('GET', undefined, ['model:read'])).statusCode).toBe(403)
  })
})


describe('connection pause on the connection reads (ROUT-1277)', () => {
  const headers = { authorization: 'Bearer valid-jwt-token' }
  const conn = { id: 'c1', providerId: 'anthropic-oauth', label: 'Claude', credentials: { oauthToken: 'secret' }, enabled: false }
  const instances = [
    { id: 'opus', connectionId: 'c1', providerId: 'anthropic-oauth', name: 'opus' },
    { id: 'sonnet', connectionId: 'c1', providerId: 'anthropic-oauth', name: 'sonnet' },
    { id: 'gpt', connectionId: 'c2', providerId: 'openai', name: 'gpt' },
  ]
  let store: InMemoryResilienceStore
  const as = (roleId: string, perms?: string[]) => {
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [{ ...testUser, roleId }]
      if (type === 'roles') return perms ? [{ id: roleId, name: 'Custom', permissions: perms }] : []
      if (type === 'connections') return [conn]
      if (type === 'instances') return instances
      return []
    })
  }
  beforeEach(() => {
    store = new InMemoryResilienceStore()
    setResilienceStore(store)
  })
  afterEach(() => setResilienceStore(undefined))

  it('admin, operator and viewer read the same pause on both GETs; without connections:read 403', async () => {
    const reset = Date.now() + 600_000
    store.record({ level: 'model', id: 'opus' }, { category: 'quota', resetAt: reset, origin: 'provider', window: 'unified-7d_opus' })
    store.record({ level: 'model', id: 'gpt' }, { category: 'quota', resetAt: reset, origin: 'provider' })
    const expected = { until: new Date(reset).toISOString(), window: 'unified-7d_opus', source: 'provider', scope: 'models', modelIds: ['opus'] }
    const app = await buildApp()
    for (const role of ['admin', 'operator', 'viewer']) {
      as(role)
      const list = await app.inject({ method: 'GET', url: '/api/connections', headers })
      expect(list.statusCode).toBe(200)
      expect(list.json()[0].pause).toEqual(expected) // a disabled connection still reports its pause
      expect(list.json()[0]).not.toHaveProperty('windows')
      expect(list.json()[0].credentials).toBeUndefined()
      const quota = await app.inject({ method: 'GET', url: '/api/connections/c1/quota', headers })
      expect(quota.json().pause).toEqual(expected)
    }
    as('custom', ['model:read'])
    expect((await app.inject({ method: 'GET', url: '/api/connections', headers })).statusCode).toBe(403)
    expect((await app.inject({ method: 'GET', url: '/api/connections/c1/quota', headers })).statusCode).toBe(403)
    await app.close()
  })

  it('no pause is null; a connection pause wins over the models', async () => {
    const app = await buildApp()
    as('viewer')
    expect((await app.inject({ method: 'GET', url: '/api/connections/c1/quota', headers })).json().pause).toBeNull()
    store.record({ level: 'connection', id: 'c1' }, { category: 'rate-limit', retryAfterMs: 60_000 })
    store.record({ level: 'model', id: 'opus' }, { category: 'quota', resetAt: Date.now() + 600_000, origin: 'provider' })
    expect((await app.inject({ method: 'GET', url: '/api/connections', headers })).json()[0].pause).toEqual(expect.objectContaining({ scope: 'connection', source: 'retry-after' }))
    await app.close()
  })

  it('without a resilience store the pause field is absent, never null, and the read succeeds', async () => {
    setResilienceStore(undefined)
    const app = await buildApp()
    as('viewer')
    const list = await app.inject({ method: 'GET', url: '/api/connections', headers })
    expect(list.statusCode).toBe(200)
    expect(list.json()[0]).not.toHaveProperty('pause')
    const quota = await app.inject({ method: 'GET', url: '/api/connections/c1/quota', headers })
    expect(quota.statusCode).toBe(200)
    expect(quota.json()).not.toHaveProperty('pause')
    await app.close()
  })

  it('?quota=1 adds the same windows as the quota route', async () => {
    const app = await buildApp()
    as('viewer')
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [{ ...testUser, roleId: 'viewer' }]
      if (type === 'connections') return [{ ...conn, quota: { declared: [{ window: 'unified-5h', unit: 'percent', used: 30, declaredAt: new Date().toISOString() }] } }]
      if (type === 'instances') return instances
      return []
    })
    vi.useFakeTimers({ toFake: ['Date'] }) // readAt/validUntil are stamped at read time
    const list = await app.inject({ method: 'GET', url: '/api/connections?quota=1', headers })
    const quota = await app.inject({ method: 'GET', url: '/api/connections/c1/quota', headers })
    vi.useRealTimers()
    expect(list.json()[0].windows).toEqual(quota.json().windows)
    expect(list.json()[0].windows).toEqual([expect.objectContaining({ window: 'unified-5h', used: 30 })])
    await app.close()
  })

  it('a pause sent in the body of POST or PATCH is never saved', async () => {
    const until = new Date(Date.now() + 60_000).toISOString()
    const pause = { until, source: 'provider', scope: 'connection' }
    const written = () => (mockWriteConfig.mock.calls.find(c => c[0] === 'connections')?.[1] as any[])
    const app = await buildApp()
    as('admin')
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [{ ...testUser, roleId: 'admin' }]
      if (type === 'connections') return [{ ...conn, catalogSync: false }]
      return []
    })
    const patch = await app.inject({ method: 'PATCH', url: '/api/connections/c1', headers, payload: { enabled: true, pause } })
    expect(patch.statusCode).toBe(200)
    expect(written()[0]).not.toHaveProperty('pause')
    mockWriteConfig.mockClear()
    const post = await app.inject({ method: 'POST', url: '/api/connections', headers, payload: { providerId: 'ollama', label: 'local', credentials: {}, enabled: true, pause } })
    expect(post.statusCode).toBe(201)
    expect(written().every(c => !('pause' in c))).toBe(true)
    await app.close()
  })
})

describe('connection quota alertAt (ROUT-1294)', () => {
  const headers = { authorization: 'Bearer valid-jwt-token' }
  const stored = [{ id: 'c1', providerId: 'anthropic-oauth', label: 'Sub', credentials: { oauthEnc: 'x' }, enabled: true, quota: { header: true, alertAt: [80] } }]
  // Built-in roles (admin, operator, viewer) resolved by roleId, as the server does.
  async function send(roleId: string, method: 'POST' | 'PATCH' | 'GET', url: string, payload?: object) {
    const app = await buildApp()
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [{ ...testUser, roleId }]
      if (type === 'connections') return structuredClone(stored)
      return []
    })
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    mockWriteConfig.mockClear()
    const res = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) })
    await app.close()
    return res
  }
  const written = () => mockWriteConfig.mock.calls.find(c => c[0] === 'connections')?.[1] as Array<Record<string, any>> | undefined
  const create = (role: string, quota: unknown) =>
    send(role, 'POST', '/api/connections', { providerId: 'openai', label: 'New', credentials: { apiKey: 'sk' }, enabled: true, catalogSync: false, quota })
  const patch = (role: string, quota: unknown) => send(role, 'PATCH', '/api/connections/c1', { quota })

  it.each([
    [[0], 'quota.alertAt[0]'],
    [[101], 'quota.alertAt[0]'],
    [[50.5], 'quota.alertAt[0]'],
    [[50, 50], 'quota.alertAt[1]'],
    [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 'quota.alertAt'],
    ['80', 'quota.alertAt'],
  ])('alertAt %j is a 400 validation_failed naming %s, on POST and PATCH; nothing written', async (alertAt, path) => {
    for (const res of [await create('admin', { alertAt }), await patch('admin', { alertAt })]) {
      expect(res.statusCode).toBe(400)
      expect(res.json()).toMatchObject({ error: 'validation_failed', fields: [{ path }] })
      expect(written()).toBeUndefined()
    }
  })

  it('operator and admin set it on POST (201) and PATCH (200); [] is kept as no alert', async () => {
    for (const role of ['admin', 'operator']) {
      const created = await create(role, { alertAt: [50, 80, 95] })
      expect(created.statusCode).toBe(201)
      expect(written()!.at(-1)!['quota']).toEqual({ alertAt: [50, 80, 95] })
      const patched = await patch(role, { header: true, alertAt: [] })
      expect(patched.statusCode).toBe(200)
      expect(written()![0]!['quota']).toEqual({ header: true, alertAt: [] })
    }
  })

  it('viewer gets 403 on POST and PATCH, nothing written', async () => {
    expect((await create('viewer', { alertAt: [80] })).statusCode).toBe(403)
    expect(written()).toBeUndefined()
    expect((await patch('viewer', { alertAt: [80] })).statusCode).toBe(403)
    expect(written()).toBeUndefined()
  })

  it('GET quota shows alertAt to a viewer; a connection without it reads an empty list', async () => {
    const res = await send('viewer', 'GET', '/api/connections/c1/quota')
    expect(res.statusCode).toBe(200)
    expect(res.json().alertAt).toEqual([80])
    const prev = stored[0]!.quota
    delete (stored[0] as { quota?: unknown }).quota
    try {
      expect((await send('viewer', 'GET', '/api/connections/c1/quota')).json().alertAt).toEqual([])
    } finally {
      stored[0]!.quota = prev
    }
  })

  it('thresholds are stored in ascending order whatever order they come in, so every surface shows them alike (ROUT-1091)', async () => {
    expect((await create('operator', { alertAt: [95, 50, 80] })).statusCode).toBe(201)
    expect(written()!.at(-1)!['quota']).toEqual({ alertAt: [50, 80, 95] })
    expect((await patch('operator', { header: true, alertAt: [80, 50] })).statusCode).toBe(200)
    expect(written()![0]!['quota']).toEqual({ header: true, alertAt: [50, 80] })
  })
})

describe('missingCredentialBody (one rule for the creation route and the import preview)', () => {
  it('names the five connections that could never work, and nothing else', () => {
    expect(missingCredentialBody('openai-oauth', {})?.error).toBe('oauth_credentials_required')
    expect(missingCredentialBody('openai-oauth', { authFilePath: '/x/auth.json' })).toBeNull()
    expect(missingCredentialBody('openai-oauth', { oauthEnc: 'e' })).toBeNull()
    expect(missingCredentialBody('anthropic-oauth', {})?.error).toBe('oauth_token_required')
    expect(missingCredentialBody('github-copilot', { oauthEnc: 'e' })).toBeNull()
    expect(missingCredentialBody('ollama-cloud', {})?.error).toBe('api_key_required')
    expect(missingCredentialBody('minimax', { apiKey: 'k' })).toBeNull()
    expect(missingCredentialBody('openai-web', {})?.error).toBe('cookie_required')
    expect(missingCredentialBody('openai-web', { cookieEnc: 'e' })).toBeNull()
    expect(missingCredentialBody('openai', {})).toBeNull()
  })
})

describe('provider quota read: state, refresh and settings (ROUT-1369)', () => {
  const headers = { authorization: 'Bearer valid-jwt-token' }
  const TOKEN = 'sk-very-secret'
  const conn = (over: Record<string, unknown> = {}) => ({ id: 'c1', providerId: 'anthropic-oauth', label: 'Claude', credentials: { oauthToken: TOKEN }, enabled: true, quota: { provider: { enabled: true } }, ...over })
  const read = vi.fn(async () => [{ window: 'unified-7d', unit: 'percent' as const, limit: 100, used: 40 }])
  let unregister: () => void
  let connections: unknown[]
  const as = (roleId: string, perms?: string[]) => {
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [{ ...testUser, roleId }]
      if (type === 'roles') return perms ? [{ id: roleId, name: 'Custom', permissions: perms }] : []
      if (type === 'connections') return connections
      return []
    })
  }
  const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => {
    const app = await buildApp()
    const res = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) })
    await app.close()
    return res
  }
  const refresh = (id = 'c1') => call('POST', `/api/connections/${id}/quota/refresh`)
  beforeEach(() => {
    read.mockClear()
    connections = [conn()]
    unregister = registerQuotaReader({ supports: c => c.providerId === 'anthropic-oauth', read })
  })
  afterEach(() => {
    unregister()
    stopProviderPoller()
    clearProviderQuota()
  })

  it.each(['admin', 'operator'])('%s refreshes: 200 with the state and windows, a second one reads nothing', async role => {
    as(role)
    const first = await refresh()
    expect(first.statusCode).toBe(200)
    expect(first.json()).toMatchObject({
      read: true,
      providerRead: { state: 'ok', supported: true, errorCategory: null },
      windows: [expect.objectContaining({ window: 'unified-7d', origin: 'provider', used: 40 })],
    })
    const second = await refresh()
    expect(second.json()).toMatchObject({ read: false, providerRead: first.json().providerRead })
    expect(read).toHaveBeenCalledTimes(1)
    expect(first.body + second.body).not.toContain(TOKEN)
    expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({ action: 'connection:quota-refresh' }))
  })

  it('viewer and a role without connections:manage get 403 and nothing is read', async () => {
    for (const [role, perms] of [['viewer', undefined], ['custom', ['connections:read']]] as const) {
      as(role, perms ? [...perms] : undefined)
      expect((await refresh()).statusCode).toBe(403)
    }
    expect(read).not.toHaveBeenCalled()
  })

  it('404 unknown connection; 409 when the read is off, the connection disabled or no reader exists', async () => {
    as('admin')
    expect((await refresh('nope')).statusCode).toBe(404)
    for (const [over, error] of [
      [{ quota: undefined }, 'quota_provider_disabled'],
      [{ enabled: false }, 'quota_provider_disabled'],
      [{ providerId: 'openai' }, 'quota_provider_unsupported'],
    ] as const) {
      connections = [conn(over)]
      const res = await refresh()
      expect(res.statusCode).toBe(409)
      expect(res.json()).toMatchObject({ error, message: expect.any(String) })
    }
    expect(read).not.toHaveBeenCalled()
  })

  it('viewer reads the same providerRead on GET quota and on the list with quota=1', async () => {
    as('admin')
    await refresh()
    as('viewer')
    const one = await call('GET', '/api/connections/c1/quota')
    const list = await call('GET', '/api/connections?quota=1')
    expect(one.json().providerRead).toMatchObject({ state: 'ok', supported: true, lastReadAt: expect.any(String) })
    expect(list.json()[0].providerRead).toEqual(one.json().providerRead)
    expect((await call('GET', '/api/connections')).json()[0]).not.toHaveProperty('providerRead')
    expect(one.body + list.body).not.toContain(TOKEN)
  })

  it.each([
    [{ intervalSec: 10 }, 'quota.provider.intervalSec'],
    [{ intervalSec: 4000 }, 'quota.provider.intervalSec'],
    [{ every: 60 }, 'quota.provider'],
  ])('quota.provider %j is a 400 naming %s on PATCH and POST', async (provider, path) => {
    as('admin')
    for (const res of [
      await call('PATCH', '/api/connections/c1', { quota: { provider } }),
      await call('POST', '/api/connections', { providerId: 'anthropic-oauth', enabled: false, credentials: {}, quota: { provider } }),
    ]) {
      expect(res.statusCode).toBe(400)
      expect(res.json().fields.map((f: { path: string }) => f.path)).toContain(path)
    }
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })
})

describe('quota of a router: routerId on the quota reads (ROUT-1397)', () => {
  const declared = (window: string, used: number) => ({
    declared: [{ window, unit: 'percent', used, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), declaredAt: new Date().toISOString() }],
  })
  const conn = (id: string) => ({ id, providerId: 'openai', label: id, enabled: true, quota: declared('unified-7d', 50) })
  const row = (modelId: string) => ({ modelId })
  const throttle = (config?: object, enabled = true) => [{ type: 'quota-throttle', enabled, ...(config ? { config } : {}) }]
  const router = (id: string, extra: object = {}) => ({ id, name: id, tokens: [], members: [], models: [row('a'), row('b')], ...extra })

  let routers: object[]
  let profiles: object[]
  beforeEach(() => {
    clearProviderQuota()
    clearThrottle()
    profiles = []
    routers = [router('r1', { policies: throttle({ weeklyCap: 80 }) })]
  })

  function as(permissions: string[], { routerIds = [] as string[], roleId = 'test-role' } = {}) {
    mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [{ ...testUser, roleId, routerIds }]
      if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions }]
      if (type === 'connections') return [conn('c1'), conn('c2'), conn('c3')]
      if (type === 'instances') return [{ id: 'a', connectionId: 'c1' }, { id: 'b', connectionId: 'c2' }, { id: 'c', connectionId: 'c3' }]
      if (type === 'routers') return routers
      if (type === 'profiles') return profiles
      return []
    })
    return { authorization: 'Bearer valid-jwt-token' }
  }
  const reader = () => as(['connections:read', 'router:read'])

  async function get(url: string, headers: Record<string, string>) {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url, headers })
    await app.close()
    return { status: res.statusCode, body: res.json() }
  }
  type Row = { id: string; windows?: Array<{ throttle?: unknown }> }
  const ids = (body: Row[]) => body.map(c => c.id)
  const listed = async (routerId: string) => ids((await get(`/api/connections?quota=1&routerId=${routerId}`, reader())).body)

  it('lists only the connections of its models; the accessory models count while their rule is on', async () => {
    const accessory = (enabled: boolean) => ({ enabled, serveWith: 'models', modelIds: ['b'] })
    routers = [router('on', { models: [row('a')], auxiliaryRequests: accessory(true) }), router('off', { models: [row('a')], auxiliaryRequests: accessory(false) })]
    expect(await listed('on')).toEqual(['c1', 'c2'])
    expect(await listed('off')).toEqual(['c1'])
    // without quota=1 the filter applies too, and no window is read
    const plain = await get('/api/connections?routerId=off', reader())
    expect(ids(plain.body)).toEqual(['c1'])
    expect(plain.body[0]).not.toHaveProperty('windows')
  })

  it('an orchestrator lists the connections of its candidates, each once, a deleted one skipped, with no marks', async () => {
    routers = [
      router('o', { kind: 'orchestrator', models: [], candidates: [{ routerId: 'r1' }, { routerId: 'gone' }, { routerId: 'r2' }, { routerId: 'o' }] }),
      router('r1', { policies: throttle() }),
      router('r2', { models: [row('b'), row('a')] }),
    ]
    const res = await get('/api/connections?quota=1&routerId=o', reader())
    expect(ids(res.body)).toEqual(['c1', 'c2'])
    expect((res.body as Row[]).flatMap(c => c.windows!).every(w => w.throttle === undefined)).toBe(true)
  })

  it('a passthrough lists only its own target models, never the pass-through entry', async () => {
    routers = [router('bare', { kind: 'passthrough', models: [row('__passthrough__')] }), router('mixed', { kind: 'passthrough', models: [row('__passthrough__'), row('c')], policies: throttle() })]
    expect(await listed('bare')).toEqual([])
    const mixed = await get('/api/connections?quota=1&routerId=mixed', reader())
    expect(ids(mixed.body)).toEqual(['c3'])
    expect(mixed.body[0].windows[0]).not.toHaveProperty('throttle')
  })

  it('with quota-throttle on, list and detail say cap and grant; the read keeps no memory', async () => {
    const list = await get('/api/connections?quota=1&routerId=r1', reader())
    expect(list.body[0].windows[0].throttle).toEqual({ cap: 80, grant: 1 })
    const detail = await get('/api/connections/c1/quota?routerId=r1', reader())
    expect(detail.status).toBe(200)
    expect(detail.body.windows[0].throttle).toEqual({ cap: 80, grant: 1 })
    expect(allThrottle().size).toBe(0)
  })

  it('a router with one model skips every policy, so no window carries a throttle', async () => {
    routers = [router('r1', { models: [row('a')], policies: throttle({ weeklyCap: 80 }) })]
    const list = await get('/api/connections?quota=1&routerId=r1', reader())
    expect(ids(list.body)).toEqual(['c1'])
    expect(list.body[0].windows[0]).not.toHaveProperty('throttle')
    const detail = await get('/api/connections/c1/quota?routerId=r1', reader())
    expect(detail.status).toBe(200)
    expect(detail.body.windows[0]).not.toHaveProperty('throttle')
  })

  it('the pass-through entry is not a model the router chooses from: one model plus it, no throttle', async () => {
    routers = [router('r1', { models: [row('a'), row('__passthrough__')], policies: throttle({ weeklyCap: 80 }) })]
    const res = await get('/api/connections/c1/quota?routerId=r1', reader())
    expect(res.status).toBe(200)
    expect(res.body.windows[0]).not.toHaveProperty('throttle')
  })

  it('the bound routing profile wins over the policies saved on the router', async () => {
    profiles = [{ id: 'p1', kind: 'routing', label: 'P', version: 1, policies: throttle({ weeklyCap: 60 }) }]
    routers = [router('r1', { policies: throttle({ weeklyCap: 90 }), routingProfileId: 'p1' })]
    const res = await get('/api/connections/c1/quota?routerId=r1', reader())
    expect(res.body.windows[0].throttle).toMatchObject({ cap: 60 })
  })

  it('without the policy, or with it switched off, no window carries a throttle', async () => {
    for (const policies of [[], throttle({ weeklyCap: 60 }, false)]) {
      routers = [router('r1', { policies })]
      const res = await get('/api/connections/c1/quota?routerId=r1', reader())
      expect(res.status).toBe(200)
      expect(res.body.windows[0]).not.toHaveProperty('throttle')
    }
  })

  it('a connection outside the router answers on the detail, with no throttle', async () => {
    const res = await get('/api/connections/c3/quota?routerId=r1', reader())
    expect(res.status).toBe(200)
    expect(res.body.windows[0]).not.toHaveProperty('throttle')
  })

  for (const url of ['/api/connections?quota=1&routerId=', '/api/connections/c1/quota?routerId=']) {
    it(`${url}: 403 without router:read or for a router not assigned, 404 for an unknown one`, async () => {
      expect(await get(`${url}r1`, as(['connections:read']))).toMatchObject({ status: 403, body: { error: 'forbidden', message: 'Required permission: router:read', params: { permission: 'router:read' } } })
      expect(await get(`${url}r1`, as(['router:read']))).toMatchObject({ status: 403, body: { message: 'Required permission: connections:read' } })
      expect(await get(`${url}r1`, as(['connections:read', 'router:read'], { routerIds: ['other'] }))).toMatchObject({ status: 403, body: { error: 'router_not_assigned' } })
      expect(await get(`${url}nope`, reader())).toMatchObject({ status: 404, body: { error: 'router_not_found' } })
      expect((await get(url, reader())).status).toBe(404)
    })

    it(`${url}: the router can be named; a named router outside the assignment is 403, not 404`, async () => {
      routers = [router('r1', { name: 'Throttle router', policies: throttle({ weeklyCap: 80 }) })]
      expect((await get(`${url}${encodeURIComponent('Throttle router')}`, reader())).status).toBe(200)
      expect(await get(`${url}${encodeURIComponent('Throttle router')}`, as(['connections:read', 'router:read'], { routerIds: ['other'] }))).toMatchObject({ status: 403, body: { error: 'router_not_assigned' } })
      expect(await get(`${url}${encodeURIComponent('Nope')}`, reader())).toMatchObject({ status: 404, body: { error: 'router_not_found' } })
    })

    it(`${url}: 200 for the built-in viewer and operator roles`, async () => {
      for (const roleId of ['viewer', 'operator']) expect((await get(`${url}r1`, as([], { roleId }))).status, roleId).toBe(200)
    })
  }

  it('without routerId both reads answer as before: every connection, no throttle, no router:read needed', async () => {
    const list = await get('/api/connections?quota=1', as(['connections:read']))
    expect(ids(list.body)).toEqual(['c1', 'c2', 'c3'])
    const detail = await get('/api/connections/c1/quota', as(['connections:read']))
    expect(Object.keys(detail.body).sort()).toEqual(['alertAt', 'providerRead', 'weights', 'windows'])
    expect(JSON.stringify([list.body, detail.body])).not.toContain('throttle')
  })
})
