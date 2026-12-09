import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => {
  class ConfigUpdateAbort extends Error {
    constructor(public readonly status: number, public readonly body: unknown) { super(`aborted ${status}`) }
  }
  const readConfig = vi.fn()
  const writeConfig = vi.fn()
  const updateConfig = vi.fn(async (key: string, mutate: (current: unknown) => unknown | Promise<unknown>) => {
    const current = await readConfig(key)
    const next = await mutate(current)
    if (next !== current) await writeConfig(key, next)
    return next
  })
  return { readConfig, writeConfig, updateConfig, ConfigUpdateAbort, getOrCreateSecret: vi.fn(), effectivePort: (s: { port: number }) => s.port }
})
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'test-jwt'),
  verifyToken: vi.fn(() => ({ sub: 'u' })),
  generateRawToken: vi.fn(() => 'raw'),
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../config/permission-guard.js', () => ({
  checkPermissions: vi.fn().mockResolvedValue({ blocked: false, bypassActive: false, unsafe: [] }),
  fixPermissions: vi.fn().mockResolvedValue([]),
  isBypassActive: vi.fn().mockReturnValue(false),
}))
vi.mock('../catalog/sync.js', async (orig) => ({
  ...(await orig<typeof import('../catalog/sync.js')>()),
  syncConnectionsFromCatalog: vi.fn(async () => ({ added: [], unavailable: [], restored: [], skipped: [], catalogAvailable: true })),
}))
vi.mock('../catalog/fetcher.js', async (orig) => ({
  ...(await orig<typeof import('../catalog/fetcher.js')>()),
  catalogFetcher: { get: vi.fn(async () => ({ 'ollama-cloud': { models: [{ id: 'gpt-oss:20b', input: 0, output: 0, capabilities: { tools: true } }] } })), getStatus: vi.fn(() => []) },
}))

import { apiRoutes } from './api.js'
import { readConfig, writeConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'
import { logAudit } from '../audit/logger.js'

const at = '2026-12-09T00:00:00.000Z'
const NOT_REASONING = { thinking: false, source: 'ollama', at }
const QWEN3 = { thinking: true, source: 'ollama', at }
const SHOW_GPTOSS = { capabilities: ['completion', 'thinking'], model_info: { 'general.architecture': 'gptoss' } }

let data: Record<string, any>
const instance = (id: string) => (data.instances as any[]).find(i => i.id === id)
const fetchMock = vi.fn()

beforeEach(() => {
  data = {
    users: [
      { id: 'u', email: 'u@x', roleId: 'op', routerIds: [] },
      { id: 'ro', email: 'ro@x', roleId: 'viewer', routerIds: [] },
      { id: 'nw', email: 'nw@x', roleId: 'none', routerIds: [] },
    ],
    roles: [
      { id: 'op', name: 'Operator', permissions: ['model:read', 'model:write', 'connections:read', 'connections:manage'] },
      { id: 'none', name: 'None', permissions: ['connections:read'] },
      { id: 'viewer', name: 'Read only', permissions: ['model:read', 'connections:read'] },
    ],
    connections: [
      { id: 'oc', label: 'ollama', providerId: 'ollama', endpoint: 'http://h:11434/v1', credentials: {}, enabled: true, catalogSync: true },
      { id: 'cl', label: 'ollama-cloud', providerId: 'ollama-cloud', credentials: { apiKey: 'k' }, enabled: true },
      { id: 'oa', label: 'openai', providerId: 'openai', credentials: { apiKey: 'sk' }, enabled: true },
    ],
    instances: [
      { id: 'ollama/llama3.2', connectionId: 'oc', upstreamModelId: 'llama3.2', contextWindow: 0, capabilities: { thinking: true }, detectedDefaults: NOT_REASONING },
      { id: 'ollama/qwen3', connectionId: 'oc', upstreamModelId: 'qwen3:4b', contextWindow: 0, detectedDefaults: QWEN3 },
      { id: 'ollama/low', connectionId: 'oc', upstreamModelId: 'low', contextWindow: 0, detectedDefaults: { ...QWEN3, levels: ['low'] } },
    ],
    routers: [], settings: {},
  }
  vi.mocked(readConfig as (k: string) => Promise<any>).mockImplementation(async (k: string) => structuredClone(data[k] ?? []))
  vi.mocked(writeConfig as (k: string, v: any) => Promise<void>).mockImplementation(async (k: string, v: any) => { data[k] = structuredClone(v) })
  fetchMock.mockReset().mockRejectedValue(new TypeError('fetch failed'))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); vi.mocked(verifyToken).mockReturnValue({ sub: 'u' } as never) })

async function call(method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  const res = await app.inject({ method, url, headers: { authorization: 'Bearer jwt' }, ...(payload !== undefined ? { payload: payload as object } : {}) })
  await app.close()
  return { status: res.statusCode, body: res.json() }
}
const as = (sub: string) => vi.mocked(verifyToken).mockReturnValue({ sub } as never)
const ID = (s: string) => encodeURIComponent(s)

describe('reasoning exposed by the models API (ROUT-1324)', () => {
  it('GET list and GET :id show detected and effective, same shape', async () => {
    const list = await call('GET', '/api/models')
    expect(list.status).toBe(200)
    const low = list.body.find((m: any) => m.id === 'ollama/low')
    expect(low.detected).toEqual({ ...QWEN3, levels: ['low'] })
    expect(low.detectedDefaults).toBeUndefined()
    expect(low.effective).toMatchObject({ supported: true, levels: ['low'], origin: 'detected', default: false })
    const one = await call('GET', `/api/models/${ID('ollama/low')}`)
    expect(one.status).toBe(200)
    expect(one.body).toEqual(low)
  })

  it('a not-reasoning model: supported false, stored thinking ignored, no setting offered (400)', async () => {
    const r = (await call('GET', `/api/models/${ID('ollama/llama3.2')}`)).body
    expect(r.effective).toMatchObject({ supported: false, levels: null, default: true, storedIgnored: true })
    data.instances[0].capabilities = {}
    const put = await call('PUT', `/api/models/${ID('ollama/llama3.2')}`, { capabilities: { thinking: true } })
    expect(put.status).toBe(400)
    expect(put.body).toMatchObject({ error: 'validation_failed', fields: [{ path: 'capabilities.thinking' }] })
  })

  it('a never-probed model is unknown, not refused; PUT with a pin keeps detectedDefaults', async () => {
    data.instances.push({ id: 'ollama/new', connectionId: 'oc', upstreamModelId: 'new', contextWindow: 0 })
    expect((await call('GET', `/api/models/${ID('ollama/new')}`)).body.effective).toMatchObject({ supported: null, origin: 'unset', defaultOrigin: 'unset' })
    expect((await call('PUT', `/api/models/${ID('ollama/new')}`, { capabilities: { thinking: true } })).status).toBe(200)
    const put = await call('PUT', `/api/models/${ID('ollama/qwen3')}`, { capabilities: { thinking: true, thinkingLevel: 'high' } })
    expect(put.status).toBe(200)
    expect(put.body.effective).toMatchObject({ supported: true, default: true, defaultLevel: 'high', defaultOrigin: 'manual' })
    expect(instance('ollama/qwen3').detectedDefaults).toEqual(QWEN3)
  })

  it('GET :id of an unknown id is 404, of an orphan is shown', async () => {
    expect((await call('GET', '/api/models/nope')).status).toBe(404)
    data.instances.push({ id: 'ollama/orph', connectionId: 'gone', upstreamModelId: 'o', contextWindow: 0 })
    expect((await call('GET', `/api/models/${ID('ollama/orph')}`)).status).toBe(200)
  })
});

describe('POST /api/models/:id/detect (ROUT-1324)', () => {
  it('writes detectedDefaults only and answers detected + effective', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(SHOW_GPTOSS), { status: 200 }))
    const r = await call('POST', `/api/models/${ID('ollama/qwen3')}/detect`)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ changed: true, detected: { thinking: true, levels: ['low', 'medium', 'high'] }, effective: { supported: true, levels: ['low', 'medium', 'high'], default: false } })
    expect(instance('ollama/qwen3').capabilities).toBeUndefined()
    expect(instance('ollama/qwen3').fieldOverrides).toBeUndefined()
  })

  it('Ollama offline: 502 with the reason, previous value kept, nothing written', async () => {
    const r = await call('POST', `/api/models/${ID('ollama/qwen3')}/detect`)
    expect(r.status).toBe(502)
    expect(r.body).toMatchObject({ error: 'detect_failed', reason: 'offline' })
    expect(instance('ollama/qwen3').detectedDefaults).toEqual(QWEN3)
  })

  it('401 and malformed answers give their reason', async () => {
    fetchMock.mockResolvedValue(new Response('no', { status: 401 }))
    expect((await call('POST', `/api/models/${ID('ollama/qwen3')}/detect`)).body.reason).toBe('unauthorized')
    fetchMock.mockResolvedValue(new Response('{"x":1}', { status: 200 }))
    expect((await call('POST', `/api/models/${ID('ollama/qwen3')}/detect`)).body.reason).toBe('bad_response')
  })

  it('unknown 404, orphan 409, not Ollama 400, disabled connection 409 (no probe)', async () => {
    data.instances.push(
      { id: 'o', connectionId: 'gone', upstreamModelId: 'o', contextWindow: 0 },
      { id: 'gpt', connectionId: 'oa', upstreamModelId: 'gpt', contextWindow: 0 },
    )
    expect((await call('POST', '/api/models/nope/detect')).status).toBe(404)
    expect((await call('POST', '/api/models/o/detect')).status).toBe(409)
    expect((await call('POST', '/api/models/gpt/detect')).status).toBe(400)
    data.connections[0].enabled = false
    expect((await call('POST', `/api/models/${ID('ollama/qwen3')}/detect`)).status).toBe(409)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('writes an audit entry', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(SHOW_GPTOSS), { status: 200 }))
    await call('POST', `/api/models/${ID('ollama/qwen3')}/detect`)
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'model:detect', result: 'success' }))
  })
});

describe('permissions and roles (ROUT-1324)', () => {
  it('read-only role: GET allowed, PUT and detect 403, nothing probed or written', async () => {
    as('ro')
    expect((await call('GET', '/api/models')).status).toBe(200)
    expect((await call('GET', `/api/models/${ID('ollama/qwen3')}`)).status).toBe(200)
    expect((await call('PUT', `/api/models/${ID('ollama/qwen3')}`, { capabilities: { thinking: true } })).status).toBe(403)
    expect((await call('POST', `/api/models/${ID('ollama/qwen3')}/detect`)).status).toBe(403)
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('a role with neither permission cannot even read', async () => {
    as('nw')
    expect((await call('GET', `/api/models/${ID('ollama/qwen3')}`)).status).toBe(403)
  })
  it('operator (model:write) is allowed', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(SHOW_GPTOSS), { status: 200 }))
    expect((await call('POST', `/api/models/${ID('ollama/qwen3')}/detect`)).status).toBe(200)
  })
})

describe('manual default across a new detection (ROUT-1044 integration)', () => {
  it('pin thinking on, Ollama then reports levels: the pin survives, the new levels are offered', async () => {
    expect((await call('PUT', `/api/models/${ID('ollama/qwen3')}`, { capabilities: { thinking: true } })).status).toBe(200)
    expect(instance('ollama/qwen3').fieldOverrides).toMatchObject({ capabilities: true })
    fetchMock.mockResolvedValue(new Response(JSON.stringify(SHOW_GPTOSS), { status: 200 }))
    const r = await call('POST', `/api/models/${ID('ollama/qwen3')}/detect`)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ changed: true, effective: { supported: true, levels: ['low', 'medium', 'high'], default: true, defaultOrigin: 'manual' } })
    expect(instance('ollama/qwen3').capabilities).toEqual({ thinking: true })
    expect(instance('ollama/qwen3').fieldOverrides).toMatchObject({ capabilities: true })
    // the new level is now accepted as default; one outside the offer would not be
    expect((await call('PUT', `/api/models/${ID('ollama/qwen3')}`, { capabilities: { thinking: true, thinkingLevel: 'medium' } })).status).toBe(200)
    expect(instance('ollama/qwen3').capabilities).toMatchObject({ thinkingLevel: 'medium' })
  })
})
