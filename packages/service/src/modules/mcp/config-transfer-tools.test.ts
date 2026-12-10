import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import type { AccessToken, McpManagementApi, Permission, UserConfig } from '@routerly/shared'

vi.mock('../config/loader.js', async (orig) => ({ ...(await orig<object>()), readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
vi.mock('../config/backup.js', () => ({ backupConfigFile: vi.fn(async () => undefined) }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../usage/activity.js', () => ({ appendActivity: vi.fn(async () => {}), readActivity: vi.fn(async () => []) }))
vi.mock('../catalog/sync.js', async (orig) => ({ ...(await orig<object>()), syncModelsFromCatalog: vi.fn(), syncConnectionsFromCatalog: vi.fn(async () => ({ added: [], unavailable: [], restored: [], skipped: [], catalogAvailable: false })) }))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))
vi.mock('../../lib/crypto-cred.js', () => ({
  encryptCredential: vi.fn((v: string) => `enc:${v}`),
  decryptCredential: vi.fn((v: string) => v.replace(/^enc:/, '')),
  loadCredentialKey: vi.fn(),
}))

import { readConfig, writeConfig, updateConfig } from '../config/loader.js'
import { logAudit } from '../audit/logger.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { ServiceContainer, type Token } from '../../core/index.js'
import { CATALOG, ROUTER, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE } from '../../core/tokens.js'
import { apiRoutes } from '../api/api.js'
import { apiModule } from '../api/index.js'
import { hashToken } from '../tokens/tokens.js'
import { mcpModule } from './index.js'
import { mcpHttpRoutes } from './http.js'
import { applyConfigImportTool, exportConfigTool, previewConfigImportTool } from './tools/config-transfer.js'

/** ROUT-1310: export_config, preview_config_import and apply_config_import through the real chain. */

const TOOLS = ['export_config', 'preview_config_import', 'apply_config_import']
const FULL: Permission[] = [
  'config:export', 'config:import', 'config:secrets', 'connections:read', 'connections:manage', 'model:read', 'model:write',
  'spend-groups:read', 'spend-groups:manage', 'profiles:read', 'profiles:manage', 'router:read', 'router:write',
  'token:write', 'experiments:read', 'experiments:manage',
]
const raw = (name: string) => `sk-rt-mcp-${name}`
const token = (name: string, permissions?: Permission[]): AccessToken => ({
  id: `tok-${name}`, name, audience: 'mcp', tokenHash: hashToken(raw(name)), tokenSnippet: name, createdAt: '2026-01-01T00:00:00.000Z',
  ...(permissions ? { permissions } : {}),
})
const user = (id: string, roleId: string, tokens: AccessToken[]) =>
  ({ id, email: `${id}@x`, passwordHash: 'x', roleId, routerIds: [], accessTokens: tokens }) as UserConfig

let store: Record<string, any>
let app: FastifyInstance
beforeEach(async () => {
  vi.clearAllMocks()
  store = {
    users: [
      user('admin', 'admin', [token('admin', FULL), token('admin-unscoped'), token('admin-importonly', ['config:import'])]),
      user('operator', 'operator', [token('operator', FULL)]),
      user('viewer', 'viewer', [token('viewer', FULL)]),
    ],
    roles: [], settings: {},
    connections: [{ id: 'c-oa', providerId: 'openai', label: 'OpenAI', enabled: true, catalogSync: false, credentials: { apiKey: 'sk-oa-SECRET' } }],
    instances: [{ id: 'oa/gpt', connectionId: 'c-oa', upstreamModelId: 'gpt-4o', contextWindow: 128000, enabled: true, cost: { inputPerMillion: 1, outputPerMillion: 2 } }],
    spendGroups: [], profiles: [], experiments: [],
    routers: [{ id: 'main', name: 'main', members: [], models: [{ modelId: 'oa/gpt' }], tokens: [{ id: 't1', token: 'sk-rt-ROUTER-SECRET-000001', createdAt: '2026-01-01T00:00:00.000Z' }] }],
  }
  const clone = (v: unknown) => (v === undefined ? v : JSON.parse(JSON.stringify(v)))
  vi.mocked(readConfig).mockImplementation((async (key: string) => clone(store[key] ?? [])) as never)
  vi.mocked(writeConfig).mockImplementation((async (key: string, value: unknown) => { store[key] = clone(value) }) as never)
  vi.mocked(updateConfig).mockImplementation(updateConfigVia(vi.mocked(readConfig) as never, vi.mocked(writeConfig) as never) as never)

  const rt = { container: new ServiceContainer(), events: { emit: () => {} } as never }
  await mcpModule.register(rt as never)
  for (const t of [CATALOG, ROUTER, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE] as Token<unknown>[]) rt.container.register(t, {} as never)
  await apiModule.register(rt as never)
  await mcpModule.start?.(rt as never)
  app = Fastify({ logger: false })
  app.decorate('kernel', { container: rt.container } as never)
  await app.register(apiRoutes)
  await app.register(mcpHttpRoutes)
  await app.ready()
})
afterEach(() => app.close())

async function rpc(name: string, method: string, params: object = {}) {
  const res = await app.inject({
    method: 'POST', url: '/mcp',
    headers: { authorization: `Bearer ${raw(name)}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method, params },
  })
  return res.json().result
}
const call = async (name: string, tool: string, args: object = {}) => {
  const r = await rpc(name, 'tools/call', { name: tool, arguments: args })
  return { isError: r.isError === true, text: r.content[0].text as string }
}
const listed = async (name: string): Promise<string[]> => (await rpc(name, 'tools/list')).tools.map((t: { name: string }) => t.name)
const exported = async () => JSON.parse((await call('admin', 'export_config')).text)
const wipe = () => { store.connections = []; store.instances = []; store.routers = [] }

describe('config transfer tools', () => {
  it('no tool takes a passphrase', () => {
    for (const t of [exportConfigTool, previewConfigImportTool, applyConfigImportTool]) {
      expect(JSON.stringify(t.inputSchema)).not.toContain('passphrase')
    }
  })

  it('export_config answers the document without secrets, whatever the arguments ask', async () => {
    const res = await call('admin', 'export_config', { includeTokens: true, includeCredentials: true, passphrase: 'a-long-passphrase-123' })
    expect(res.isError).toBe(false)
    const doc = JSON.parse(res.text)
    expect(doc.format).toBe('routerly-config')
    expect(doc.secrets).toBeUndefined()
    expect(res.text).not.toContain('SECRET')
    expect(JSON.stringify(vi.mocked(logAudit).mock.calls)).not.toContain('a-long-passphrase-123')
  })

  it('export_config passes the sections and shows the 400 of an unknown one', async () => {
    const one = JSON.parse((await call('admin', 'export_config', { sections: ['models'] })).text)
    expect(one.sections).toEqual(['models'])
    const bad = await call('admin', 'export_config', { sections: ['utenti'] })
    expect(bad.isError).toBe(true)
    expect(bad.text).toMatch(/^400 validation_failed/)
  })

  it('is listed by permission and scope: a viewer has none, an unscoped token only the read one', async () => {
    expect(await listed('admin')).toEqual(expect.arrayContaining(TOOLS))
    expect(await listed('operator')).toEqual(expect.arrayContaining(TOOLS))
    expect((await listed('viewer')).filter((n) => TOOLS.includes(n))).toEqual([])
    expect((await listed('admin-unscoped')).filter((n) => TOOLS.includes(n))).toEqual(['export_config'])
  })

  it.each(['viewer', 'admin-unscoped'])('refuses apply_config_import to %s and writes nothing', async (name) => {
    const document = await exported()
    wipe()
    const res = await call(name, 'apply_config_import', { document, baseRevision: 'x' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('Permission denied')
    expect(store.connections).toEqual([])
  })

  it('previews without writing, then applies with a scoped token; the audit keeps only counts', async () => {
    const document = await exported()
    wipe()
    const preview = await call('admin', 'preview_config_import', { document })
    expect(preview.isError).toBe(false)
    const plan = JSON.parse(preview.text)
    expect(plan.counts.create).toBe(3)
    expect(vi.mocked(writeConfig)).not.toHaveBeenCalledWith('connections', expect.anything())

    const applied = await call('admin', 'apply_config_import', { document, baseRevision: plan.baseRevision })
    expect(applied.isError).toBe(false)
    expect(JSON.parse(applied.text).outcome).toBe('success')
    expect(store.routers.map((r: { id: string }) => r.id)).toEqual(['main'])

    const results = vi.mocked(logAudit).mock.calls.map((c) => c[0])
      .filter((e) => e.action === 'mcp:apply_config_import' || e.action === 'mcp:preview_config_import')
      .map((e) => (e.details as any).result)
    expect(results).toHaveLength(2)
    expect(results[0]).toEqual({ counts: plan.counts })
    expect(Object.keys(results[1]).sort()).toEqual(['counts', 'outcome'])
  })

  it('shows the route 403 when the scope names only config:import', async () => {
    const document = await exported()
    const res = await call('admin-importonly', 'preview_config_import', { document })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/^403 forbidden: Required permission: /)
  })

  it('shows the 409 of a configuration changed after the preview', async () => {
    const document = await exported()
    wipe()
    const plan = JSON.parse((await call('admin', 'preview_config_import', { document })).text)
    store.connections = [{ id: 'other', providerId: 'openai', label: 'Other', enabled: true, credentials: {} }]
    const res = await call('admin', 'apply_config_import', { document, baseRevision: plan.baseRevision })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/^409 config_import_stale/)
  })

  it('a file with secrets needs ignoreSecrets, never set by the tool itself', async () => {
    const document = { ...(await exported()), secrets: { kdf: {}, tokens: true, credentials: false, iv: 'x', tag: 'x', data: 'x' } }
    wipe()
    const res = await call('admin', 'preview_config_import', { document })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/^(400|422) /)
    expect(res.text).not.toContain('ROUTER-SECRET')
  })

  it('keeps the whole body of a failed import', async () => {
    const body = { error: 'config_import_failed', message: 'A step failed', outcome: 'partial', notRolledBack: [{ section: 'models', id: 'm', reason: 'delete_failed' }], backups: ['/x'] }
    const api = { request: vi.fn(async () => ({ status: 422, body })) } as unknown as McpManagementApi
    const res = await applyConfigImportTool.handler({ document: {}, baseRevision: 'x' }, {} as never, api)
    expect(res.isError).toBe(true)
    const text = (res.content[0] as { text: string }).text
    expect(text).toContain('422 config_import_failed: A step failed')
    expect(text).toContain('"notRolledBack"')
    expect(text).toContain('delete_failed')
  })
})
