import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import type { AccessToken, Permission, UserConfig } from '@routerly/shared'

vi.mock('../config/loader.js', async (orig) => ({ ...(await orig<object>()), readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
vi.mock('../usage/activity.js', () => ({ appendActivity: vi.fn(async () => {}), readActivity: vi.fn(async () => []), activityStats: vi.fn() }))
vi.mock('../config/usageNdjson.js', async (orig) => ({ ...(await orig<object>()), usageStats: vi.fn() }))
vi.mock('../usage/sweep-status.js', async (orig) => ({ ...(await orig<object>()), getSweepStatus: vi.fn() }))

import { readConfig, writeConfig, updateConfig } from '../config/loader.js'
import { activityStats } from '../usage/activity.js'
import { usageStats } from '../config/usageNdjson.js'
import { getSweepStatus } from '../usage/sweep-status.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { mcpAuthContext } from '../../test-support/mcp-auth.js'
import { ServiceContainer, type Token } from '../../core/index.js'
import { CATALOG, ROUTER, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE } from '../../core/tokens.js'
import { apiRoutes } from '../api/api.js'
import { hashToken } from '../tokens/tokens.js'
import { mcpModule } from './index.js'
import { mcpHttpRoutes } from './http.js'
import { getSettingsTool, updateSettingsTool } from './tools/config.js'

/** ROUT-1244: get_settings, update_settings and revert_config_change with confirmDataLoss, through the real chain. */

const raw = (name: string) => `sk-rt-mcp-${name}`
const token = (name: string, permissions?: Permission[]): AccessToken => ({
  id: `tok-${name}`, name, audience: 'mcp', tokenHash: hashToken(raw(name)), tokenSnippet: name, createdAt: '2026-01-01T00:00:00.000Z',
  ...(permissions ? { permissions } : {}),
})
const user = (id: string, roleId: string, tokens: AccessToken[]) =>
  ({ id, email: `${id}@x`, passwordHash: 'x', roleId, routerIds: [], accessTokens: tokens }) as UserConfig
const SCOPE: Permission[] = ['settings:read', 'settings:write', 'trace:capture', 'audit:read']
const SWEEP = { lastRunAt: '2026-12-07T10:00:00.000Z', lastError: null, removed: { usage: 3, activity: 0, traceContent: 1 } }

let store: Record<string, any>
let app: FastifyInstance
beforeEach(async () => {
  store = {
    users: [
      user('admin', 'admin', [token('admin', SCOPE), token('admin-unscoped'), token('admin-noscope-settings', ['audit:read'])]),
      user('operator', 'operator', [token('operator', SCOPE)]),
      user('viewer', 'viewer', [token('viewer', SCOPE)]),
      user('nosettings', 'nosettings', [token('nosettings', SCOPE)]),
    ],
    roles: [{ id: 'nosettings', name: 'nosettings', permissions: ['router:read'] }],
    audit: [],
    settings: { port: 3000, usageRetention: { maxAgeDays: 30 }, traceContentRetentionHours: 48 },
    routers: [], connections: [], instances: [],
  }
  vi.mocked(readConfig).mockImplementation((async (key: string) => store[key] ?? []) as never)
  vi.mocked(writeConfig).mockImplementation((async (key: string, value: unknown) => { store[key] = value }) as never)
  vi.mocked(updateConfig).mockImplementation(updateConfigVia(vi.mocked(readConfig) as never, vi.mocked(writeConfig) as never) as never)
  vi.mocked(usageStats).mockResolvedValue({ bytes: 1000, records: 4, oldestAt: '2026-11-07T10:00:00.000Z' })
  vi.mocked(activityStats).mockResolvedValue({ bytes: 10, records: 1, oldestAt: null })
  vi.mocked(getSweepStatus).mockReturnValue(SWEEP as never)

  const rt = { container: new ServiceContainer(), events: { emit: () => {} } as never }
  await mcpModule.register(rt as never)
  for (const t of [CATALOG, ROUTER, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE] as Token<unknown>[]) rt.container.register(t, {} as never)
  await mcpModule.start?.(rt as never)
  app = Fastify({ logger: false })
  app.decorate('kernel', { container: rt.container } as never)
  await app.register(apiRoutes)
  await app.register(mcpHttpRoutes)
  await app.ready()
})
afterEach(() => app.close())

async function rpc(name: string, method: string, params: object = {}, origin: Record<string, string> = {}) {
  const res = await app.inject({
    method: 'POST', url: '/mcp',
    headers: { ...origin, authorization: `Bearer ${raw(name)}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method, params },
  })
  return res.json().result
}
const call = async (name: string, tool: string, args: object = {}) => {
  const r = await rpc(name, 'tools/call', { name: tool, arguments: args })
  return { isError: r.isError === true, text: r.content[0].text as string }
}
const listed = async (name: string): Promise<string[]> => (await rpc(name, 'tools/list')).tools.map((t: { name: string }) => t.name)
const settle = () => new Promise((r) => setTimeout(r, 20))

describe('get_settings', () => {
  it('is a read tool on settings:read', () => {
    expect(getSettingsTool).toMatchObject({ name: 'get_settings', scope: 'read', permission: 'settings:read' })
  })

  it.each(['viewer', 'operator', 'admin-unscoped'])('%s reads the retention in force and the storage', async (who) => {
    const res = await call(who, 'get_settings')
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toEqual({
      publicUrl: null,
      detectedUrl: 'http://localhost:80',
      usageRetention: { maxAgeDays: 30 },
      traceContentRetentionHours: 48,
      storage: { usage: { bytes: 1000, records: 4, oldestAt: '2026-11-07T10:00:00.000Z' }, activity: { bytes: 10, records: 1, oldestAt: null }, sweep: SWEEP },
    })
  })

  it('reads publicUrl and detectedUrl, the address the MCP client used (proxy headers honoured) (ROUT-1282)', async () => {
    store['settings'] = { ...store['settings'], publicUrl: 'https://gw.example.test' }
    const r = await rpc('viewer', 'tools/call', { name: 'get_settings', arguments: {} }, { host: '192.168.1.37:3000' })
    expect(JSON.parse(r.content[0].text)).toMatchObject({ publicUrl: 'https://gw.example.test', detectedUrl: 'http://192.168.1.37:3000' })
    const p = await rpc('viewer', 'tools/call', { name: 'get_settings', arguments: {} }, { host: 'internal:3000', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'routerly.example.com' })
    expect(JSON.parse(p.content[0].text).detectedUrl).toBe('https://routerly.example.com')
  })

  it('a role without settings:read is refused and the tool is not listed', async () => {
    expect(await listed('nosettings')).not.toContain('get_settings')
    const res = await call('nosettings', 'get_settings')
    expect(res.isError).toBe(true)
    expect(res.text).toContain('Permission denied: settings:read')
  })

  it('a token whose scope lacks settings:read is refused', async () => {
    const res = await call('admin-noscope-settings', 'get_settings')
    expect(res.isError).toBe(true)
    expect(res.text).toContain('Permission denied')
  })

  it('reads the effective defaults when nothing is set (no usage limit, 24 h of captured text)', async () => {
    store['settings'] = { port: 3000 }
    const body = JSON.parse((await call('admin', 'get_settings')).text)
    expect(body.usageRetention).toBeNull()
    expect(body.traceContentRetentionHours).toBe(24)
  })

  it('on stdio the sweep is declared unavailable with its reason, the file sizes stay', async () => {
    const api = { request: vi.fn(async () => ({ status: 200, body: { usage: { bytes: 5 }, activity: { bytes: 1 }, retention: { usageRetention: null, traceContentRetentionHours: 24 }, sweep: null } })) }
    const res = await getSettingsTool.handler({}, mcpAuthContext({ transport: 'stdio', permissions: ['settings:read'] as Permission[] }), api)
    const body = JSON.parse((res.content[0] as { text: string }).text)
    expect(body.storage.usage).toEqual({ bytes: 5 })
    expect(body.storage.sweep).toEqual({ status: 'unavailable', reason: expect.stringContaining('stdio') })
    expect(body.detectedUrl).toBeNull()
  })
})

describe('update_settings', () => {
  it('is a write tool on settings:write', () => {
    expect(updateSettingsTool).toMatchObject({ name: 'update_settings', scope: 'write', permission: 'settings:write' })
  })

  it('widening the retention succeeds and answers the changeId and the new values', async () => {
    const res = await call('admin', 'update_settings', { usageRetention: { maxAgeDays: 90 } })
    expect(res.isError).toBe(false)
    const body = JSON.parse(res.text)
    expect(body).toEqual({ usageRetention: { maxAgeDays: 90 }, traceContentRetentionHours: 48, changeId: expect.any(String) })
    expect(store['settings'].usageRetention).toEqual({ maxAgeDays: 90 })
    await settle()
    const entry = (store['audit'] as any[]).find((e) => e.id === body.changeId)
    expect(entry).toMatchObject({ action: 'settings:update', details: { via: 'mcp' } })
  })

  it('narrowing without confirmDataLoss is data_loss_unconfirmed and nothing changes; with it, it succeeds', async () => {
    const refused = await call('admin', 'update_settings', { usageRetention: { maxAgeDays: 7 }, traceContentRetentionHours: 12 })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('422 data_loss_unconfirmed')
    expect(refused.text).toContain('usageRetention.maxAgeDays')
    expect(store['settings']).toMatchObject({ usageRetention: { maxAgeDays: 30 }, traceContentRetentionHours: 48 })

    const ok = await call('admin', 'update_settings', { usageRetention: { maxAgeDays: 7 }, traceContentRetentionHours: 12, confirmDataLoss: true })
    expect(ok.isError).toBe(false)
    expect(JSON.parse(ok.text)).toMatchObject({ usageRetention: { maxAgeDays: 7 }, traceContentRetentionHours: 12 })
    expect(store['settings'].confirmDataLoss).toBeUndefined()
  })

  it.each(['operator', 'viewer'])('%s is refused and nothing changes', async (who) => {
    expect(await listed(who)).not.toContain('update_settings')
    const res = await call(who, 'update_settings', { usageRetention: { maxAgeDays: 90 } })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('Permission denied: settings:write')
    expect(store['settings'].usageRetention).toEqual({ maxAgeDays: 30 })
  })

  it('an admin token without explicit scope does not get the tool', async () => {
    expect(await listed('admin-unscoped')).not.toContain('update_settings')
    const res = await call('admin-unscoped', 'update_settings', { usageRetention: { maxAgeDays: 90 } })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('no explicit permission scope')
  })

  it.each([
    [{ port: 4000 }, 'Unknown field: port'],
    [{ usageRetention: { maxAgeDays: 90 }, publicUrl: 'https://x' }, 'Unknown field: publicUrl'],
    [{}, 'Give at least one of'],
    [{ confirmDataLoss: 'yes', usageRetention: {} }, 'confirmDataLoss must be a boolean'],
  ])('refuses %j without sending anything', async (args, msg) => {
    const res = await call('admin', 'update_settings', args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(msg)
    expect(res.text).toContain('Nothing was changed')
    expect(store['settings']).toMatchObject({ port: 3000, usageRetention: { maxAgeDays: 30 } })
    expect((store['audit'] as any[]).filter((e) => e.action === 'settings:update')).toHaveLength(0)
  })

  it('an invalid value is the API 400 naming the field', async () => {
    const res = await call('admin', 'update_settings', { traceContentRetentionHours: 9000 })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('400 validation_failed')
    expect(res.text).toContain('traceContentRetentionHours')
  })

  it('captured-text time without trace:capture in the token is the API 403, nothing written', async () => {
    store['users'][0].accessTokens.push(token('admin-nocapture', ['settings:read', 'settings:write']))
    const res = await call('admin-nocapture', 'update_settings', { traceContentRetentionHours: 72 })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('403')
    expect(store['settings'].traceContentRetentionHours).toBe(48)
  })

  it('null clears a setting (back to no usage limit / 24 h)', async () => {
    const res = await call('admin', 'update_settings', { usageRetention: null })
    expect(JSON.parse(res.text)).toMatchObject({ usageRetention: null })
    expect(store['settings'].usageRetention).toBeUndefined()
  })
})

describe('revert_config_change with confirmDataLoss', () => {
  it('undoing a widening narrows: refused without confirmDataLoss, restored with it', async () => {
    const changed = JSON.parse((await call('admin', 'update_settings', { usageRetention: { maxAgeDays: 90 } })).text)
    await settle()
    const refused = await call('admin', 'revert_config_change', { id: changed.changeId })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('422 data_loss_unconfirmed')
    expect(store['settings'].usageRetention).toEqual({ maxAgeDays: 90 })

    const ok = await call('admin', 'revert_config_change', { id: changed.changeId, confirmDataLoss: true })
    expect(ok.isError).toBe(false)
    expect(store['settings'].usageRetention).toEqual({ maxAgeDays: 30 })
  })

  it('undoing a narrowing (widens) needs no confirmation', async () => {
    const changed = JSON.parse((await call('admin', 'update_settings', { usageRetention: { maxAgeDays: 7 }, confirmDataLoss: true })).text)
    await settle()
    const ok = await call('admin', 'revert_config_change', { id: changed.changeId })
    expect(ok.isError).toBe(false)
    expect(store['settings'].usageRetention).toEqual({ maxAgeDays: 30 })
  })

  it('a confirmDataLoss that is not a boolean is refused', async () => {
    const res = await call('admin', 'revert_config_change', { id: 'x', confirmDataLoss: 'yes' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('confirmDataLoss must be a boolean')
  })
})
