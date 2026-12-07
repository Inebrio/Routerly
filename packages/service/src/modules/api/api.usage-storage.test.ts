import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', async (orig) => ({ ...(await orig<object>()), readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
vi.mock('../config/usageNdjson.js', async (orig) => ({ ...(await orig<object>()), usageStats: vi.fn() }))
vi.mock('../usage/activity.js', () => ({ readActivity: vi.fn(async () => []), activityStats: vi.fn() }))
vi.mock('../usage/sweep-status.js', async (orig) => ({ ...(await orig<object>()), getSweepStatus: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'test-jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../trace/store.js', () => ({ getTrace: vi.fn(), getTraceRouterId: vi.fn(), listOpenTraces: vi.fn(() => []), isTraceOpen: vi.fn(() => false) }))
vi.mock('../update-checker/update-checker.js', () => ({
  updateChecker: { getLastResult: vi.fn(() => null), check: vi.fn(), getAvailableReleases: vi.fn(() => []), updateChannel: vi.fn() },
}))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(), compare: vi.fn() } }))

import { apiRoutes } from './api.js'
import { readConfig, updateConfig, writeConfig } from '../config/loader.js'
import { usageStats } from '../config/usageNdjson.js'
import { activityStats } from '../usage/activity.js'
import { getSweepStatus } from '../usage/sweep-status.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { verifyToken } from '../auth/jwt.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockUpdateConfig = vi.mocked(updateConfig as any)
const mockWriteConfig = vi.mocked(writeConfig as any)
afterEach(() => vi.clearAllMocks())

const roles = [
  { id: 'nosettings', name: 'nosettings', permissions: ['router:read'] },
  { id: 'settingswriter', name: 'settingswriter', permissions: ['settings:read', 'settings:write'] },
]
const users = ['admin', 'operator', 'viewer', 'nosettings', 'settingswriter'].map((id) => ({ id, email: `${id}@x`, roleId: id, routerIds: [] }))
let store: Record<string, any>

async function app(userId: string, settings: Record<string, unknown> = {}) {
  store = { users, roles, audit: [], routers: [], models: [], profiles: [], settings: { port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info', ...settings } }
  vi.mocked(verifyToken).mockReturnValue({ sub: userId } as never)
  mockReadConfig.mockImplementation(async (k: string) => store[k] ?? [])
  mockWriteConfig.mockImplementation(async (k: string, v: any) => { store[k] = v })
  mockUpdateConfig.mockImplementation(updateConfigVia(mockReadConfig, mockWriteConfig))
  vi.mocked(usageStats).mockResolvedValue({ bytes: 1000, records: 4, oldestAt: '2026-11-07T10:00:00.000Z' })
  vi.mocked(activityStats).mockResolvedValue({ bytes: 0, records: 0, oldestAt: null })
  vi.mocked(getSweepStatus).mockReturnValue(null)
  const a = Fastify({ logger: { level: 'error' } })
  await a.register(apiRoutes)
  await a.ready()
  return a
}
const h = { authorization: 'Bearer x' }
const get = (a: any) => a.inject({ method: 'GET', url: '/api/usage/storage', headers: h })
const put = (a: any, payload: object) => a.inject({ method: 'PUT', url: '/api/settings', headers: h, payload })
const writes = () => mockWriteConfig.mock.calls.filter((c: any[]) => c[0] === 'settings')

describe('GET /api/usage/storage (ROUT-1243)', () => {
  it('answers the sizes, the retention in force (effective hours) and a null sweep before the first round', async () => {
    const a = await app('admin')
    const r = await get(a)
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({
      usage: { bytes: 1000, records: 4, oldestAt: '2026-11-07T10:00:00.000Z' },
      activity: { bytes: 0, records: 0, oldestAt: null },
      retention: { usageRetention: null, traceContentRetentionHours: 24 },
      sweep: null,
    })
  })

  it('shows the configured retention and the sweep status', async () => {
    const sweep = { running: false, lastStartedAt: 'a', lastFinishedAt: 'b', lastSuccessAt: 'b', lastError: null, removed: { usage: 1, activity: 2, traceContent: 3 } }
    const a = await app('admin', { usageRetention: { maxAgeDays: 30 }, traceContentRetentionHours: 48 })
    vi.mocked(getSweepStatus).mockReturnValue(sweep)
    const body = (await get(a)).json()
    expect(body.retention).toEqual({ usageRetention: { maxAgeDays: 30 }, traceContentRetentionHours: 48 })
    expect(body.sweep).toEqual(sweep)
  })

  it.each(['admin', 'operator', 'viewer'])('%s may read it', async (role) => {
    expect((await get(await app(role))).statusCode).toBe(200)
  })

  it('a role without settings:read gets 403 forbidden', async () => {
    const r = await get(await app('nosettings'))
    expect(r.statusCode).toBe(403)
    expect(r.json().error).toMatch(/forbidden/i)
  })

  it('a read failure is a 500, not a file of zeros', async () => {
    const a = await app('admin')
    vi.mocked(usageStats).mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
    const r = await get(a)
    expect(r.statusCode).toBe(500)
    expect(r.json().error).toBe('usage_read_failed')
  })
})

describe('PUT /api/settings: stricter retention needs confirmDataLoss (ROUT-1243)', () => {
  it('refuses a stricter limit without confirmation: 422, the fields, nothing written, nothing audited', async () => {
    const a = await app('admin', { usageRetention: { maxAgeDays: 30 } })
    const r = await put(a, { usageRetention: { maxAgeDays: 10 } })
    expect(r.statusCode).toBe(422)
    expect(r.json()).toMatchObject({ error: 'data_loss_unconfirmed', fields: [{ path: 'usageRetention.maxAgeDays' }] })
    expect(writes()).toHaveLength(0)
    expect(store['settings'].usageRetention).toEqual({ maxAgeDays: 30 })
    expect(store['audit']).toEqual([])
  })

  it('names every field it narrows', async () => {
    const a = await app('admin', { usageRetention: { maxAgeDays: 30 }, traceContentRetentionHours: 48 })
    const r = await put(a, { usageRetention: { maxAgeDays: 7 }, traceContentRetentionHours: 12 })
    expect(r.statusCode).toBe(422)
    expect(r.json().fields.map((f: any) => f.path)).toEqual(['usageRetention.maxAgeDays', 'traceContentRetentionHours'])
  })

  it('a shorter captured-text time is refused without confirmation and leaves no audit entry', async () => {
    const a = await app('admin')
    const r = await put(a, { traceContentRetentionHours: 0 })
    expect(r.statusCode).toBe(422)
    expect(store['audit']).toEqual([])
    expect(writes()).toHaveLength(0)
  })

  it('with confirmDataLoss it writes, answers the changeId and never stores the confirmation', async () => {
    const a = await app('admin', { usageRetention: { maxAgeDays: 30 } })
    const r = await put(a, { usageRetention: { maxAgeDays: 10 }, confirmDataLoss: true })
    expect(r.statusCode).toBe(200)
    expect(r.json().changeId).toBeTruthy()
    expect(store['settings'].usageRetention).toEqual({ maxAgeDays: 10 })
    expect(store['settings']).not.toHaveProperty('confirmDataLoss')
    expect(JSON.stringify(store['audit'])).not.toContain('confirmDataLoss')
  })

  it.each([
    ['a wider limit', { maxAgeDays: 30 }, { usageRetention: { maxAgeDays: 60 } }],
    ['the limit removed (empty object)', { maxAgeDays: 30 }, { usageRetention: {} }],
    ['the limit removed (null)', { maxAgeDays: 30 }, { usageRetention: null }],
    ['the same value again', { maxAgeDays: 30 }, { usageRetention: { maxAgeDays: 30 } }],
    ['a body without retention', { maxAgeDays: 30 }, { logLevel: 'debug' }],
  ])('%s needs no confirmation', async (_n, current, payload) => {
    const a = await app('admin', { usageRetention: current })
    expect((await put(a, payload)).statusCode).toBe(200)
  })

  it('a null captured-text time from 48 h reads as 24: narrower, confirmation needed', async () => {
    const a = await app('admin', { traceContentRetentionHours: 48 })
    const r = await put(a, { traceContentRetentionHours: null })
    expect(r.statusCode).toBe(422)
    expect(r.json().fields[0].path).toBe('traceContentRetentionHours')
  })

  it('a confirmDataLoss that is not a boolean is a 400 validation_failed', async () => {
    const a = await app('admin')
    const r = await put(a, { logLevel: 'debug', confirmDataLoss: 'yes' })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ error: 'validation_failed', fields: [{ path: 'confirmDataLoss' }] })
  })

  it('operator and viewer get 403 before any confirmation question', async () => {
    for (const role of ['operator', 'viewer']) {
      const a = await app(role, { usageRetention: { maxAgeDays: 30 } })
      const r = await put(a, { usageRetention: { maxAgeDays: 10 } })
      expect(r.statusCode).toBe(403)
      expect(writes()).toHaveLength(0)
    }
  })

  it('captured-text time without trace:capture is 403 even with the confirmation', async () => {
    const a = await app('settingswriter')
    const r = await put(a, { traceContentRetentionHours: 1, confirmDataLoss: true })
    expect(r.statusCode).toBe(403)
    expect(writes()).toHaveLength(0)
  })

  it('audits the captured-text change only once it is written', async () => {
    const a = await app('admin')
    await put(a, { traceContentRetentionHours: 48 })
    expect(store['audit'].some((e: any) => e.action === 'trace:retention-update')).toBe(true)
  })
})
