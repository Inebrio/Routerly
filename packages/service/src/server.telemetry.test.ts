import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const _dir = dirname(fileURLToPath(import.meta.url));
const { version: CURRENT_VERSION } = JSON.parse(
  readFileSync(join(_dir, '../package.json'), 'utf-8'),
) as { version: string };

// ── Hoist mock factories before any import ───────────────────────────────────

const { mockPing, mockReadConfig, mockWriteConfig, mockInitConfigDirs, mockLoadSecret, mockGetOrCreateSecret, mockLoadCredentialKey } =
  vi.hoisted(() => ({
    mockPing: vi.fn().mockResolvedValue(true),
    mockReadConfig: vi.fn(),
    mockWriteConfig: vi.fn().mockResolvedValue(undefined),
    mockInitConfigDirs: vi.fn().mockResolvedValue(undefined),
    mockLoadSecret: vi.fn().mockResolvedValue(undefined),
    mockGetOrCreateSecret: vi.fn(),
    mockLoadCredentialKey: vi.fn().mockResolvedValue(undefined),
  }));

vi.mock('./modules/telemetry/telemetry.js', () => ({ pingTelemetry: mockPing }));
vi.mock('./modules/config/loader.js', () => ({
  initConfigDirs: mockInitConfigDirs,
  readConfig: mockReadConfig,
  writeConfig: mockWriteConfig,
  updateConfig: async (key: string, mutate: (current: unknown) => unknown) => {
    const { updateConfigVia } = await import('./test-support/update-config.js');
    return updateConfigVia(mockReadConfig, mockWriteConfig)(key, mutate);
  },
  effectivePort: (s: { port: number }) => s.port,
  appendUsageRecord: vi.fn(),
  getOrCreateSecret: mockGetOrCreateSecret,
}));
vi.mock('./modules/auth/jwt.js', () => ({ loadSecret: mockLoadSecret }));
vi.mock('./lib/crypto-cred.js', () => ({ loadCredentialKey: mockLoadCredentialKey }));
vi.mock('./modules/update-checker/update-checker.js', () => ({ updateChecker: { start: vi.fn(), configure: vi.fn() } }));

vi.mock('fastify', () => ({
  default: vi.fn(() => ({
    register: vi.fn().mockResolvedValue(undefined),
    get: vi.fn(),
    listen: vi.fn().mockResolvedValue(undefined),
    log: { warn: vi.fn(), error: vi.fn() },
    setNotFoundHandler: vi.fn(),
    addContentTypeParser: vi.fn(),
    decorate: vi.fn(),
    addHook: vi.fn(),
    setErrorHandler: vi.fn(),
  })),
}));
vi.mock('@fastify/cors', () => ({ default: vi.fn() }));
vi.mock('@fastify/static', () => ({ default: vi.fn() }));
vi.mock('./modules/auth/auth.js', () => ({ default: vi.fn() }));
vi.mock('./modules/api/api.js', () => ({ apiRoutes: vi.fn() }));
vi.mock('./modules/api-reverse-proxy/openai.js', () => ({ openaiRoutes: vi.fn() }));
vi.mock('./modules/api-reverse-proxy/anthropic.js', () => ({ anthropicRoutes: vi.fn() }));
vi.mock('./modules/config/migrate-role-permissions.js', () => ({ migrateRolePermissions: vi.fn(async () => 0) }))
vi.mock('./modules/config/migrate.js', () => ({
  migrateMemberOrigin: vi.fn(async () => 0),
  migrateRouterStorage: vi.fn(async () => undefined as number | undefined),
  migrateUsageToNdjson: vi.fn(async () => 0),
  reenableModules: vi.fn(async () => [] as string[]),
  migrateRolePermissions: vi.fn(async () => 0),
  migrateUsageRouterId: vi.fn(async () => 0),
  migrateNotificationChannelScope: vi.fn(async () => 0),
  migrateOrchestratorCandidateOrder: vi.fn(async () => 0),
  migratePassthroughPseudoModel: vi.fn(async () => 0),
  migrateSettings: vi.fn(async () => [] as string[]),
  migrateUserRouterIds: vi.fn(async () => 0),
}));
vi.mock('./modules/config/permission-guard.js', () => ({ enforceStartupGuard: vi.fn() }));

import { startServer } from './server.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeSettings(telemetry?: { enabled: boolean; installId: string; lastPingedVersion?: string }) {
  return {
    port: 3000,
    host: '0.0.0.0',
    dashboardEnabled: false,
    logLevel: 'info' as const,
    channel: 'latest',
    ...(telemetry !== undefined ? { telemetry } : {}),
  };
}

afterEach(() => vi.clearAllMocks());

// bootstrap() also reads the 'modules' config key (module enable/disable
// registry) — keyed mock keeps that read returning [] (no disabled modules)
// while callers still control the 'settings' shape they care about.
function mockSettings(settings: ReturnType<typeof makeSettings>): void {
  mockReadConfig.mockImplementation(async (key: string) =>
    (key === 'settings' ? settings : []) as unknown,
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('startServer() startup telemetry', () => {
  it('does not ping when telemetry is absent (user not yet asked)', async () => {
    mockSettings(makeSettings());

    await startServer();

    expect(mockPing).not.toHaveBeenCalled();
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('does not ping when telemetry is disabled', async () => {
    mockSettings(makeSettings({ enabled: false, installId: 'id-1' }));

    await startServer();

    expect(mockPing).not.toHaveBeenCalled();
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('fires "install" when lastPingedVersion is absent', async () => {
    mockSettings(makeSettings({ enabled: true, installId: 'uuid-abc' }));

    await startServer();

    expect(mockPing).toHaveBeenCalledWith('uuid-abc', 'install');
    expect(mockWriteConfig).toHaveBeenCalledWith(
      'settings',
      expect.objectContaining({
        telemetry: expect.objectContaining({ lastPingedVersion: CURRENT_VERSION }),
      }),
    );
  });

  it('fires "upgrade" when lastPingedVersion differs from current version', async () => {
    mockSettings(
      makeSettings({ enabled: true, installId: 'uuid-def', lastPingedVersion: '0.0.1' }),
    );

    await startServer();

    expect(mockPing).toHaveBeenCalledWith('uuid-def', 'upgrade');
    expect(mockWriteConfig).toHaveBeenCalledWith(
      'settings',
      expect.objectContaining({
        telemetry: expect.objectContaining({ lastPingedVersion: CURRENT_VERSION }),
      }),
    );
  });

  it('does not ping when lastPingedVersion already matches current version', async () => {
    mockSettings(
      makeSettings({ enabled: true, installId: 'uuid-ghi', lastPingedVersion: CURRENT_VERSION }),
    );

    await startServer();

    expect(mockPing).not.toHaveBeenCalled();
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('does not update lastPingedVersion when ping fails', async () => {
    mockPing.mockResolvedValueOnce(false);
    mockSettings(makeSettings({ enabled: true, installId: 'uuid-fail' }));

    await startServer();

    expect(mockPing).toHaveBeenCalledWith('uuid-fail', 'install');
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  // RLY-629: the ping is slow; whatever is saved meanwhile must survive.
  it('keeps a setting saved while the ping was in flight', async () => {
    const before = makeSettings({ enabled: true, installId: 'uuid-slow' });
    mockSettings(before);
    mockPing.mockImplementationOnce(async () => {
      mockSettings({ ...before, channel: 'beta' });
      return true;
    });

    await startServer();

    expect(mockWriteConfig).toHaveBeenCalledWith('settings', expect.objectContaining({
      channel: 'beta',
      telemetry: expect.objectContaining({ lastPingedVersion: CURRENT_VERSION }),
    }));
  });

  it('leaves telemetry off when it was switched off while the ping was in flight', async () => {
    mockSettings(makeSettings({ enabled: true, installId: 'uuid-off' }));
    mockPing.mockImplementationOnce(async () => {
      mockSettings(makeSettings({ enabled: false, installId: 'uuid-off' }));
      return true;
    });

    await startServer();

    expect(mockWriteConfig).not.toHaveBeenCalled();
  });
});
