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
    ],
    roles: [
      { id: 'op', name: 'Operator', permissions: ['model:read', 'model:write', 'connections:read', 'connections:manage'] },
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

async function call(method: 'POST' | 'PUT' | 'PATCH', url: string, payload: unknown) {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  const res = await app.inject({ method, url, headers: { authorization: 'Bearer jwt' }, payload: payload as object })
  await app.close()
  return { status: res.statusCode, body: res.json() }
}

describe('reasoning defaults on model writes (ROUT-1322)', () => {
  it('PUT thinking:true on a model Ollama declares not reasoning -> 400 on capabilities.thinking', async () => {
    const r = await call('PUT', '/api/models/ollama%2Fllama3.2', { capabilities: { thinking: true, tools: true } })
    // stored thinking is already true: an unchanged value passes
    expect(r.status).toBe(200)
    data.instances[0].capabilities = {}
    const r2 = await call('PUT', '/api/models/ollama%2Fllama3.2', { capabilities: { thinking: true } })
    expect(r2.status).toBe(400)
    expect(r2.body).toMatchObject({ error: 'validation_failed', fields: [{ path: 'capabilities.thinking' }] })
  })

  it('PUT of a price with a stored thinking:true on a not-reasoning model passes and keeps the detection', async () => {
    const r = await call('PUT', '/api/models/ollama%2Fllama3.2', { inputPerMillion: 1, outputPerMillion: 2 })
    expect(r.status).toBe(200)
    expect(instance('ollama/llama3.2')).toMatchObject({ capabilities: { thinking: true }, detectedDefaults: NOT_REASONING, cost: { inputPerMillion: 1, outputPerMillion: 2 } })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('PUT thinkingLevel on a not-reasoning model -> 400; outside the detected levels -> 400', async () => {
    const r = await call('PUT', '/api/models/ollama%2Fllama3.2', { capabilities: { thinking: true, thinkingLevel: 'low' } })
    expect(r.status).toBe(400)
    expect(r.body.fields).toEqual([{ path: 'capabilities.thinkingLevel', message: expect.any(String) }])
    expect((await call('PUT', '/api/models/ollama%2Flow', { capabilities: { thinkingLevel: 'high' } })).status).toBe(400)
  })

  it('PUT thinkingLevel high on a reasoning model with unknown levels -> 200, pinned', async () => {
    const r = await call('PUT', '/api/models/ollama%2Fqwen3', { capabilities: { thinking: true, thinkingLevel: 'high' } })
    expect(r.status).toBe(200)
    expect(instance('ollama/qwen3')).toMatchObject({ capabilities: { thinking: true, thinkingLevel: 'high' }, fieldOverrides: { capabilities: true }, detectedDefaults: QWEN3 })
  })

  it('PUT that changes the upstream model drops the detection and probes again in background', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(SHOW_GPTOSS), { status: 200 }))
    const r = await call('PUT', '/api/models/ollama%2Fllama3.2', { upstreamModelId: 'gpt-oss:20b', capabilities: { thinking: true, thinkingLevel: 'medium' } })
    expect(r.status).toBe(200)
    await vi.waitFor(() => expect(instance('ollama/llama3.2').detectedDefaults).toMatchObject({ thinking: true, levels: ['low', 'medium', 'high'] }))
    expect(fetchMock.mock.calls[0]![0]).toBe('http://h:11434/api/show')
  })

  it('a role without model:write gets 403 and nothing changes', async () => {
    vi.mocked(verifyToken).mockReturnValue({ sub: 'ro' } as never)
    const r = await call('PUT', '/api/models/ollama%2Fqwen3', { capabilities: { thinkingLevel: 'high' } })
    expect(r.status).toBe(403)
    expect(instance('ollama/qwen3').capabilities).toBeUndefined()
  })

  it('POST an Ollama model with a level while Ollama is down -> 201, level saved, no detection', async () => {
    const r = await call('POST', '/api/models', { id: 'ollama/new', provider: 'ollama', connectionId: 'oc', upstreamModelId: 'gpt-oss:20b', capabilities: { thinking: true, thinkingLevel: 'low' } })
    expect(r.status).toBe(201)
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(instance('ollama/new')).toMatchObject({ capabilities: { thinking: true, thinkingLevel: 'low' } })
    expect(instance('ollama/new').detectedDefaults).toBeUndefined()
  })

  it('POST a non-Ollama model with a level -> 201 and no probe', async () => {
    const r = await call('POST', '/api/models', { id: 'openai/o3', provider: 'openai', connectionId: 'oa', upstreamModelId: 'o3', capabilities: { thinkingLevel: 'high' } })
    expect(r.status).toBe(201)
    await new Promise(res => setTimeout(res, 20))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(instance('openai/o3').capabilities).toEqual({ thinkingLevel: 'high' })
  })

  it('PATCH /api/instances applies the same rule and never accepts detectedDefaults from the body', async () => {
    data.instances[0].capabilities = {}
    const r = await call('PATCH', '/api/instances/ollama%2Fllama3.2', { capabilities: { thinking: true } })
    expect(r.status).toBe(400)
    expect(r.body.fields[0].path).toBe('capabilities.thinking')
    const ok = await call('PATCH', '/api/instances/ollama%2Fqwen3', { capabilities: { thinkingLevel: 'medium' }, detectedDefaults: { thinking: false } })
    expect(ok.status).toBe(200)
    expect(instance('ollama/qwen3')).toMatchObject({ capabilities: { thinkingLevel: 'medium' }, detectedDefaults: QWEN3 })
  })

  it('POST /api/connections/:id/sync with Ollama down -> 200 with the reasoning outcome, detection kept', async () => {
    const r = await call('POST', '/api/connections/oc/sync', {})
    expect(r.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(r.body.reasoning).toEqual({ detected: [], unchanged: [], failed: [
      { modelId: 'ollama/llama3.2', reason: 'offline' }, { modelId: 'ollama/qwen3', reason: 'offline' }, { modelId: 'ollama/low', reason: 'offline' },
    ] })
    expect(instance('ollama/qwen3').detectedDefaults).toEqual(QWEN3)
  })

  it('importing an ollama-cloud model probes it in background with the connection key', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(SHOW_GPTOSS), { status: 200 }))
    const r = await call('POST', '/api/connections/cl/models/import', { models: ['gpt-oss:20b'] })
    expect(r.status).toBe(200)
    expect(r.body.added).toEqual(['ollama-cloud/gpt-oss:20b'])
    await vi.waitFor(() => expect(instance('ollama-cloud/gpt-oss:20b').detectedDefaults).toMatchObject({ thinking: true, levels: ['low', 'medium', 'high'] }))
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://ollama.com/api/show')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer k')
  })
})
