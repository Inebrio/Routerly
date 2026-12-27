import { describe, it, expect, vi } from 'vitest'

const config: Record<string, unknown> = {
  settings: { logLevel: 'silent', dashboardEnabled: false },
  users: [{ id: 'ann', email: 'a@x', roleId: 'admin', routerIds: [], passwordHash: 'h' }],
  routers: [{ id: 'r1', name: 'r1', tokens: [{ id: 't', token: 'sk-rt-key' }], models: [] }],
}

vi.mock('./modules/config/loader.js', () => ({
  initConfigDirs: vi.fn(),
  readConfig: vi.fn(async (key: string) => config[key] ?? []),
  writeConfig: vi.fn(),
  updateConfig: vi.fn(),
  effectivePort: (s: { port: number }) => s.port,
  appendUsageRecord: vi.fn(),
  getOrCreateSecret: vi.fn(),
}))
vi.mock('./modules/auth/jwt.js', () => ({
  loadSecret: vi.fn(),
  createSessionToken: vi.fn(() => 'token'),
  verifyToken: vi.fn((t: string) => (t === 'session' ? { sub: 'ann' } : null)),
  generateRawToken: vi.fn(() => 'raw'),
}))
vi.mock('./lib/crypto-cred.js', () => ({ loadCredentialKey: vi.fn() }))
vi.mock('./modules/telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn().mockResolvedValue(true) }))

import { buildServer } from './server.js'

/** Every letter of the path as %XX: the same route, written differently. */
const encoded = (path: string) => path.replace(/[a-z]/gi, (c) => `%${c.charCodeAt(0).toString(16)}`)

describe('the whole server authenticates by the matched route', () => {
  it('answers the same for a plain and an encoded path, on /api and on the gateway', async () => {
    const server = await buildServer()
    const status = async (method: 'GET' | 'POST', url: string, bearer?: string) =>
      (await server.inject({ method, url, ...(bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}) })).statusCode

    for (const form of [(p: string) => p, encoded]) {
      // Dashboard API: a session gets in, a router key and an anonymous caller do not.
      expect(await status('GET', form('/api/routers'), 'session')).toBe(200)
      expect(await status('GET', form('/api/routers'), 'sk-rt-key')).toBe(401)
      expect(await status('GET', form('/api/routers'))).toBe(401)
      expect(await status('GET', form('/api/me'), 'sk-rt-key')).toBe(401)
      expect(await status('POST', form('/api/resilience/reset'))).toBe(401)
      // Gateway: still asks for a router key, a session is not one.
      expect(await status('GET', form('/v1/models'))).toBe(401)
      expect(await status('GET', form('/v1/models'), 'session')).toBe(401)
      expect(await status('GET', form('/v1/models'), 'sk-rt-key')).toBe(200)
      expect(await status('GET', form('/api/auth/sso/config'))).toBe(200)
    }
    await server.close()
  })
})
