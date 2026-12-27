import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('./modules/config/loader.js', () => ({
  initConfigDirs: vi.fn(),
  readConfig: vi.fn(),
  writeConfig: vi.fn(),
  updateConfig: async (key: string, mutate: (current: unknown) => unknown) => {
    const { updateConfigVia } = await import('./test-support/update-config.js')
    return updateConfigVia(mockReadConfig, mockWriteConfig)(key, mutate)
  },
  effectivePort: (s: { port: number }) => s.port,
  appendUsageRecord: vi.fn(),
  getOrCreateSecret: vi.fn(),
}))
vi.mock('./modules/auth/jwt.js', () => ({
  loadSecret: vi.fn(),
  createSessionToken: vi.fn(() => 'token'),
  verifyToken: vi.fn(() => null),
  generateRawToken: vi.fn(() => 'raw'),
}))
vi.mock('./lib/crypto-cred.js', () => ({ loadCredentialKey: vi.fn() }))
vi.mock('./modules/auth/auth.js', () => ({
  default: vi.fn(async () => {}),
  extractRouterToken: vi.fn(() => null),
  resolveRouterByToken: vi.fn(async () => null),
}))
vi.mock('./modules/api-reverse-proxy/openai.js', () => ({ openaiRoutes: vi.fn(async () => {}) }))
vi.mock('./modules/api-reverse-proxy/anthropic.js', () => ({ anthropicRoutes: vi.fn(async () => {}) }))
vi.mock('./modules/api/api.js', () => ({ apiRoutes: vi.fn(async () => {}) }))
vi.mock('./modules/telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn().mockResolvedValue(true) }))
vi.mock('./modules/notifications/emitter.js', () => ({ emitEvent: vi.fn(async () => {}) }))
vi.mock('./modules/update-checker/update-checker.js', () => ({
  updateChecker: { start: vi.fn(), configure: vi.fn(), check: vi.fn(), getLastResult: vi.fn(() => null), getAvailableReleases: vi.fn(() => []), updateChannel: vi.fn() }
}))
vi.mock('./modules/config/migrate-role-permissions.js', () => ({ migrateRolePermissions: vi.fn(async () => 0) }))
vi.mock('./modules/config/migrate.js', () => ({
  migrateProjectConfigs: vi.fn(async () => 0),
  migrateSettings: vi.fn(async () => [] as string[]),
  migrateRouterStorage: vi.fn(async () => undefined as number | undefined),
  migrateRolePermissions: vi.fn(async () => 0),
  migrateMemberOrigin: vi.fn(async () => 0),
  migrateUsageRouterId: vi.fn(async () => 0),
  migrateNotificationChannelScope: vi.fn(async () => 0),
  migrateUsageToNdjson: vi.fn(async () => 0),
  reenableModules: vi.fn(async () => [] as string[]),
  migrateOrchestratorCandidateOrder: vi.fn(async () => 0),
  migratePassthroughPseudoModel: vi.fn(async () => 0),
  migrateUserRouterIds: vi.fn(async () => 0),
}))
vi.mock('./modules/config/permission-guard.js', () => ({ enforceStartupGuard: vi.fn() }))

import { buildServer, startServer } from './server.js'
import { extractRouterToken, resolveRouterByToken } from './modules/auth/auth.js'
import { readConfig, writeConfig } from './modules/config/loader.js'
import { pingTelemetry } from './modules/telemetry/telemetry.js'
import { migrateUsageToNdjson } from './modules/config/migrate.js'

const mockReadConfig = vi.mocked(readConfig)
const mockWriteConfig = vi.mocked(writeConfig)
const mockPingTelemetry = vi.mocked(pingTelemetry)
const mockMigrateUsage = vi.mocked(migrateUsageToNdjson)

// bootstrap() now reads the 'modules' config key too (module enable/disable
// registry) — keyed mock keeps that read returning [] (no disabled modules)
// while callers still control the 'settings' shape they care about.
function mockSettings(settings: unknown): void {
  mockReadConfig.mockImplementation(async (key: string) =>
    (key === 'settings' ? settings : []) as any,
  )
}

afterEach(() => vi.clearAllMocks())

describe('buildServer', () => {
  it('builds a Fastify instance with dashboard disabled', async () => {
    mockSettings({ logLevel: 'silent', dashboardEnabled: false } as any)

    const server = await buildServer()
    const res = await server.inject({ method: 'GET', url: '/health' })
    await server.close()

    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).status).toBe('ok')
  })

  it('does not add Vary: Origin on passthrough responses without an Origin header', async () => {
    mockSettings({ logLevel: 'silent', dashboardEnabled: false } as any)

    const server = await buildServer()
    const plain = await server.inject({ method: 'POST', url: '/passthrough/nope/v1/chat/completions', payload: {} })
    const browser = await server.inject({ method: 'POST', url: '/passthrough/nope/v1/chat/completions', payload: {}, headers: { origin: 'http://x.test' } })
    await server.close()

    expect(plain.headers.vary).toBeUndefined()
    expect(browser.headers.vary).toBe('Origin')
  })

  // Regression (ROUT-360): the catch-all must be wired in the real server; unmatched
  // /v1 paths reach passthroughHandler (401 without a token) instead of a Fastify 404.
  it('a DELETE with a JSON Content-Type and no body reaches the permission check, not a 400 empty-body error', async () => {
    mockSettings({ logLevel: 'silent', dashboardEnabled: false } as any)

    const server = await buildServer()
    const res = await server.inject({ method: 'DELETE', url: '/api/routers/r1', headers: { 'content-type': 'application/json' } })
    await server.close()

    expect(res.statusCode).not.toBe(400)
    expect(res.body).not.toContain('FST_ERR_CTP_EMPTY_JSON_BODY')
  })

  // RLY-636: only the catch-all has its own JSON parser.
  it('lets a broken JSON body of an unmatched path reach the pass-through, and only there', async () => {
    mockSettings({ logLevel: 'silent', dashboardEnabled: false } as any)
    const server = await buildServer()
    server.post('/probe', async () => 'ok')
    const headers = { 'content-type': 'application/json' }

    const unmatched = await server.inject({ method: 'POST', url: '/v1/completions', headers, payload: '{broken' })
    const route = await server.inject({ method: 'POST', url: '/probe', headers, payload: '{broken' })

    vi.mocked(extractRouterToken).mockReturnValueOnce('sk')
    vi.mocked(resolveRouterByToken).mockResolvedValueOnce({ router: { id: 'r', name: 'R', tokens: [], members: [], models: [] }, token: { id: 't' } } as any)
    const authenticated = await server.inject({ method: 'POST', url: '/v1/completions', headers, payload: '{broken' })
    await server.close()

    expect(unmatched.statusCode).toBe(401) // the handler ran: authentication comes first
    expect(route.statusCode).toBe(400)
    // No checks on this router: the same answer as any other broken body.
    expect(authenticated.statusCode).toBe(400)
    expect(authenticated.json().error.message).toBe(route.json().message)
  })

  it('routes unregistered /v1 paths to the catch-all (401, not 404)', async () => {
    mockSettings({ logLevel: 'silent', dashboardEnabled: false } as any)

    const server = await buildServer()
    const post = await server.inject({ method: 'POST', url: '/v1/embeddings', payload: { model: 'm', input: 'hi' } })
    const get = await server.inject({ method: 'GET', url: '/v1/files' })
    await server.close()

    expect(post.statusCode).toBe(401)
    expect(get.statusCode).toBe(401)
  })

  it('redirects GET / to /dashboard/', async () => {
    mockSettings({ logLevel: 'silent', dashboardEnabled: false } as any)

    const server = await buildServer()
    const res = await server.inject({ method: 'GET', url: '/' })
    await server.close()

    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toContain('/dashboard/')
  })

  it('builds with dashboardEnabled:true (dashboard dist not found — catches error gracefully)', async () => {
    mockSettings({ logLevel: 'silent', dashboardEnabled: true } as any)

    const server = await buildServer()
    await server.close()
  })

  // Regression (U6): metricsRoutes must be wired into the real server factory.
  // The isolated metrics.test.ts mounts the plugin directly and so missed this gap.
  it('serves GET /metrics (200, text/plain) — Prometheus endpoint is registered', async () => {
    mockSettings({ logLevel: 'silent', dashboardEnabled: false } as any)

    const server = await buildServer()
    const res = await server.inject({ method: 'GET', url: '/metrics' })
    await server.close()

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/plain')
    expect(res.body).toContain('# HELP routerly_requests_total')
  })
})

vi.mock('./modules/mcp/stdio.js', () => ({ startStdioServer: vi.fn(async () => {}) }))

import { startStdioServer } from './modules/mcp/stdio.js'

describe('startServer', () => {
  it('does not bind the port in MCP stdio mode (service already listening on it)', async () => {
    const { createServer } = await import('node:net')
    const busy = createServer()
    await new Promise<void>(r => busy.listen(3096, '127.0.0.1', r))
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    vi.stubEnv('ROUTERLY_MCP_STDIO', '1')
    mockSettings({ logLevel: 'silent', dashboardEnabled: false, port: 3096, host: '127.0.0.1' } as any)
    const log = console.log
    try {
      await startServer()
      expect(exit).not.toHaveBeenCalled()
      expect(startStdioServer).toHaveBeenCalledOnce()

      // A rejected token ends the process: timers started by modules would otherwise keep it alive.
      vi.mocked(startStdioServer).mockRejectedValueOnce(new Error('ROUTERLY_MCP_TOKEN rejected: Invalid MCP token.'))
      await startServer()
      expect(exit).toHaveBeenCalledWith(1)
    } finally {
      console.log = log
      vi.unstubAllEnvs()
      exit.mockRestore()
      await new Promise(r => busy.close(r))
    }
  })

  it('fires pingTelemetry install event on first start (no lastPingedVersion)', async () => {
    const settings: any = {
      logLevel: 'silent', dashboardEnabled: false,
      port: 3099, host: '127.0.0.1',
      telemetry: { enabled: true, installId: 'install-abc' },
    }
    mockSettings(settings)
    mockWriteConfig.mockResolvedValue(undefined)

    await startServer()

    expect(mockPingTelemetry).toHaveBeenCalledWith('install-abc', 'install')
    expect(mockWriteConfig).toHaveBeenCalled()
  })

  it('fires pingTelemetry upgrade event when version changed', async () => {
    const settings: any = {
      logLevel: 'silent', dashboardEnabled: false,
      port: 3098, host: '127.0.0.1',
      telemetry: { enabled: true, installId: 'install-xyz', lastPingedVersion: '0.0.0' },
    }
    mockSettings(settings)
    mockWriteConfig.mockResolvedValue(undefined)

    await startServer()

    expect(mockPingTelemetry).toHaveBeenCalledWith('install-xyz', 'upgrade')
  })

  it('does not fire pingTelemetry when version is unchanged', async () => {
    const pkgJson = await import('../package.json', { with: { type: 'json' } })
    const pkgVersion = (pkgJson as any).default?.version
    const settings: any = {
      logLevel: 'silent', dashboardEnabled: false,
      port: 3097, host: '127.0.0.1',
      telemetry: { enabled: true, installId: 'install-1', lastPingedVersion: pkgVersion },
    }
    mockSettings(settings)
    mockWriteConfig.mockResolvedValue(undefined)

    await startServer()

    expect(mockPingTelemetry).not.toHaveBeenCalled()
  })

  it('does not fire telemetry when disabled', async () => {
    const settings: any = {
      logLevel: 'silent', dashboardEnabled: false,
      port: 3096, host: '127.0.0.1',
      telemetry: { enabled: false },
    }
    mockSettings(settings)

    await startServer()

    expect(mockPingTelemetry).not.toHaveBeenCalled()
  })

  // Config migrations moved out of startServer() into configModule.migrate(),
  // which the kernel runs before any register(). Coverage lives in
  // modules/config/index.test.ts and core/lifecycle/kernel.test.ts.
  // Exception: migrateRouterStorage() and migrateUsageToNdjson() both run
  // directly in startServer(), before configModule.migrate(), so their
  // throws are fatal instead of swallowed by the kernel's best-effort catch
  // (RTR-01 finding B2, RTR-06 finding B1) — mocked above, coverage for the
  // real behaviour lives in server.migration-fatal.test.ts.

  it('migrates usage.json and logs the migrated record count on startup', async () => {
    mockMigrateUsage.mockResolvedValueOnce(42)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    mockSettings({ logLevel: 'silent', dashboardEnabled: false, port: 3094, host: '127.0.0.1', telemetry: { enabled: false } } as any)

    await startServer()

    expect(mockMigrateUsage).toHaveBeenCalled()
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('migrated 42 usage record'))
    logSpy.mockRestore()
  })

  it('propagates a fatal migrateUsageToNdjson() failure instead of starting the server (EC2)', async () => {
    mockMigrateUsage.mockRejectedValueOnce(new SyntaxError('Unexpected token in JSON'))
    mockSettings({ logLevel: 'silent', dashboardEnabled: false, port: 3093, host: '127.0.0.1', telemetry: { enabled: false } } as any)

    await expect(startServer()).rejects.toThrow('Unexpected token in JSON')

    expect(mockPingTelemetry).not.toHaveBeenCalled()
  })

  it('never rewrites usage history at startup (ROUT-552)', async () => {
    const { writeConfig } = await import('./modules/config/loader.js')
    mockSettings({ logLevel: 'silent', dashboardEnabled: false, port: 3095, host: '127.0.0.1', telemetry: { enabled: false } } as any)

    await startServer()

    expect(vi.mocked(writeConfig).mock.calls.some((c) => c[0] === 'usage')).toBe(false)
  })
})
