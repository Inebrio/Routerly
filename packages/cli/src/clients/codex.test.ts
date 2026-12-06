import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

// ── Mock node:child_process (binary probe + launch) before importing ───────

const { mockExecFile, mockSpawn } = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
  mockSpawn: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: mockExecFile,
  spawn: mockSpawn,
}));

// ── Mock ../store.js (account lookups) before importing ────────────────────

const { mockGetCurrentAccount, mockRequireAccount } = vi.hoisted(() => ({
  mockGetCurrentAccount: vi.fn(),
  mockRequireAccount: vi.fn(),
}));

vi.mock('../store.js', () => ({
  getCurrentAccount: mockGetCurrentAccount,
  requireAccount: mockRequireAccount,
}));

import { codexIntegration, chatgptDesktopIntegration } from './codex.js';
import { listBackups } from '../lib/safe-file.js';

const ORIGINAL_HOME = process.env.HOME;
const ORIGINAL_CODEX_HOME = process.env.CODEX_HOME;
let fakeHome: string;

// By default, no `codex` binary on PATH; individual tests override this.
function binaryMissing(): void {
  mockExecFile.mockImplementation((_file: string, _args: string[], cb: (err: Error) => void) => {
    cb(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  });
}

function binaryFound(version = '1.2.3'): void {
  mockExecFile.mockImplementation(
    (_file: string, _args: string[], cb: (err: null, res: { stdout: string; stderr: string }) => void) => {
      cb(null, { stdout: version, stderr: '' });
    }
  );
}

beforeEach(async () => {
  fakeHome = await mkdtemp(join(tmpdir(), 'routerly-codex-test-'));
  process.env.HOME = fakeHome;
  delete process.env.CODEX_HOME;
  mockGetCurrentAccount.mockReset().mockResolvedValue(null);
  mockRequireAccount.mockReset();
  mockExecFile.mockReset();
  mockSpawn.mockReset();
  binaryMissing();
});

afterEach(async () => {
  process.env.HOME = ORIGINAL_HOME;
  if (ORIGINAL_CODEX_HOME === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = ORIGINAL_CODEX_HOME;
  await rm(fakeHome, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

function configPath(): string {
  return join(fakeHome, '.codex', 'config.toml');
}

// ── detect ───────────────────────────────────────────────────────────────

describe('detect', () => {
  it('reports not installed when neither config file nor binary are present', async () => {
    const result = await codexIntegration.detect();
    expect(result).toEqual({
      installed: false,
      configPath: configPath(),
      configExists: false,
      version: undefined,
    });
  });

  it('reports installed via presence of the config file alone', async () => {
    await mkdir(join(fakeHome, '.codex'), { recursive: true });
    await writeFile(configPath(), '', 'utf-8');

    const result = await codexIntegration.detect();
    expect(result.installed).toBe(true);
    expect(result.configExists).toBe(true);
    expect(result.version).toBeUndefined();
  });

  it('reports installed via presence of the binary alone, and captures version', async () => {
    binaryFound('1.2.3');

    const result = await codexIntegration.detect();
    expect(result.installed).toBe(true);
    expect(result.configExists).toBe(false);
    expect(result.version).toBe('1.2.3');
  });
});

// ── plan / apply / rollback ─────────────────────────────────────────────

describe('plan + apply', () => {
  it('plan produces a routerly provider block with base_url = <serverUrl>/v1 and the literal bearer token', async () => {
    const target = { baseUrl: 'https://routerly.example.com', token: 'sk-rt-test', wireFormat: 'openai' as const };
    const plan = await codexIntegration.plan(target);

    expect(plan.clientId).toBe('codex');
    expect(plan.filePath).toBe(configPath());
    expect(plan.before).toBe('');
    expect(plan.backupId).toBeTruthy();

    const lines = plan.after.split('\n');
    expect(lines).toContain('model_provider = "routerly"');
    expect(lines).toContain('[model_providers.routerly]');
    expect(lines).toContain('base_url = "https://routerly.example.com/v1"');
    expect(lines).toContain('wire_api = "responses"');
    expect(lines).toContain('experimental_bearer_token = "sk-rt-test"');
    // env_key must never be used: it would require a manual export step,
    // breaking the auto-configurable promise.
    expect(plan.after).not.toContain('env_key');
  });

  it('plan never clobbers unrelated tables/keys in an existing config.toml', async () => {
    await mkdir(join(fakeHome, '.codex'), { recursive: true });
    await writeFile(
      configPath(),
      '[other_section]\nfoo = "bar"\n',
      'utf-8'
    );

    const target = { baseUrl: 'https://routerly.example.com', token: 'sk-rt-test', wireFormat: 'openai' as const };
    const plan = await codexIntegration.plan(target);

    expect(plan.after).toContain('[other_section]');
    expect(plan.after).toContain('foo = "bar"');
    expect(plan.after).toContain('[model_providers.routerly]');
  });

  it('plan is idempotent: applying then re-planning with the same target yields identical after', async () => {
    const target = { baseUrl: 'https://routerly.example.com', token: 'sk-rt-test', wireFormat: 'openai' as const };
    const first = await codexIntegration.plan(target);
    await codexIntegration.apply(first);

    const second = await codexIntegration.plan(target);
    expect(second.after).toBe(first.after);
  });

  it('re-planning after apply with a different target replaces the block without duplicating it', async () => {
    const first = await codexIntegration.plan({
      baseUrl: 'https://old.example.com',
      token: 'sk-rt-old',
      wireFormat: 'openai' as const,
    });
    await codexIntegration.apply(first);

    const second = await codexIntegration.plan({
      baseUrl: 'https://new.example.com',
      token: 'sk-rt-new',
      wireFormat: 'openai' as const,
    });

    const occurrences = second.after.split('[model_providers.routerly]').length - 1;
    expect(occurrences).toBe(1);
    expect(second.after).toContain('base_url = "https://new.example.com/v1"');
    expect(second.after).not.toContain('old.example.com');
    expect(second.after).not.toContain('sk-rt-old');
  });

  it('apply writes via atomicWrite and returns a backupId restorable by rollback', async () => {
    await mkdir(join(fakeHome, '.codex'), { recursive: true });
    await writeFile(configPath(), '[other_section]\nfoo = "bar"\n', 'utf-8');
    const before = await readFile(configPath(), 'utf-8');

    const target = { baseUrl: 'https://routerly.example.com', token: 'sk-rt-test', wireFormat: 'openai' as const };
    const plan = await codexIntegration.plan(target);
    const result = await codexIntegration.apply(plan);

    expect(result.ok).toBe(true);
    expect(result.filePath).toBe(configPath());
    expect(result.backupId).toBe(plan.backupId);

    const applied = await readFile(configPath(), 'utf-8');
    expect(applied).toBe(plan.after);
    expect(applied).not.toBe(before);

    const backups = await listBackups();
    expect(backups.some((b) => b.backupId === plan.backupId)).toBe(true);

    await codexIntegration.rollback(plan.backupId);
    const restored = await readFile(configPath(), 'utf-8');
    expect(restored).toBe(before);
  });

  it('apply creates the ~/.codex directory when it does not exist yet', async () => {
    const target = { baseUrl: 'https://routerly.example.com', token: 'sk-rt-test', wireFormat: 'openai' as const };
    const plan = await codexIntegration.plan(target);
    const result = await codexIntegration.apply(plan);

    expect(result.ok).toBe(true);
    const applied = await readFile(configPath(), 'utf-8');
    expect(applied).toBe(plan.after);
  });
});

// ── inspect ──────────────────────────────────────────────────────────────

describe('inspect', () => {
  it('reports not configured when the config file does not exist', async () => {
    const result = await codexIntegration.inspect();
    expect(result).toEqual({
      configPath: configPath(),
      exists: false,
      routerlyConfigured: false,
      currentBaseUrl: undefined,
      stale: false,
    });
  });

  it('flags routerlyConfigured true after apply', async () => {
    const target = { baseUrl: 'https://routerly.example.com', token: 'sk-rt-test', wireFormat: 'openai' as const };
    const plan = await codexIntegration.plan(target);
    await codexIntegration.apply(plan);

    const result = await codexIntegration.inspect();
    expect(result.exists).toBe(true);
    expect(result.routerlyConfigured).toBe(true);
    expect(result.currentBaseUrl).toBe('https://routerly.example.com/v1');
  });

  it('flags stale when the configured base URL points elsewhere than the active account', async () => {
    const target = { baseUrl: 'https://old.example.com', token: 'sk-rt-test', wireFormat: 'openai' as const };
    const plan = await codexIntegration.plan(target);
    await codexIntegration.apply(plan);

    mockGetCurrentAccount.mockResolvedValue({
      alias: 'test',
      serverUrl: 'https://new.example.com',
      email: 'test@example.com',
      token: 'jwt-test',
      expiresAt: Date.now() + 3_600_000,
    });

    const result = await codexIntegration.inspect();
    expect(result.routerlyConfigured).toBe(true);
    expect(result.stale).toBe(true);
  });

  it('is not stale when the configured base URL matches the active account', async () => {
    const target = { baseUrl: 'https://match.example.com', token: 'sk-rt-test', wireFormat: 'openai' as const };
    const plan = await codexIntegration.plan(target);
    await codexIntegration.apply(plan);

    mockGetCurrentAccount.mockResolvedValue({
      alias: 'test',
      serverUrl: 'https://match.example.com',
      email: 'test@example.com',
      token: 'jwt-test',
      expiresAt: Date.now() + 3_600_000,
    });

    const result = await codexIntegration.inspect();
    expect(result.stale).toBe(false);
  });
});

// ── validate ─────────────────────────────────────────────────────────────

describe('validate', () => {
  it('reports reachable when the service responds ok', async () => {
    mockRequireAccount.mockResolvedValue({
      alias: 'test',
      serverUrl: 'http://localhost:3000',
      email: 'test@example.com',
      token: 'jwt-test',
      expiresAt: Date.now() + 3_600_000,
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));

    const result = await codexIntegration.validate();
    expect(result).toEqual({
      ok: true,
      reachable: true,
      message: 'Routerly service reachable at http://localhost:3000',
    });
  });

  it('reports unreachable when fetch throws', async () => {
    mockRequireAccount.mockResolvedValue({
      alias: 'test',
      serverUrl: 'http://localhost:3000',
      email: 'test@example.com',
      token: 'jwt-test',
      expiresAt: Date.now() + 3_600_000,
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    const result = await codexIntegration.validate();
    expect(result.ok).toBe(false);
    expect(result.reachable).toBe(false);
    expect(result.message).toContain('ECONNREFUSED');
  });

  it('reports not ok when the service responds with a non-2xx status', async () => {
    mockRequireAccount.mockResolvedValue({
      alias: 'test',
      serverUrl: 'http://localhost:3000',
      email: 'test@example.com',
      token: 'jwt-test',
      expiresAt: Date.now() + 3_600_000,
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }));

    const result = await codexIntegration.validate();
    expect(result.ok).toBe(false);
    expect(result.reachable).toBe(true);
    expect(result.message).toContain('503');
  });
});

// ── launch ───────────────────────────────────────────────────────────────

describe('launch', () => {
  it('throws when the codex binary is not installed', async () => {
    await expect(codexIntegration.launch!()).rejects.toThrow(/not installed/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('spawns the codex binary when installed', async () => {
    binaryFound();
    mockSpawn.mockImplementation(() => {
      const ee = new EventEmitter();
      queueMicrotask(() => ee.emit('exit', 0));
      return ee;
    });

    await codexIntegration.launch!();
    expect(mockSpawn).toHaveBeenCalledWith('codex', [], { stdio: 'inherit' });
  });
});

// ── merge edge cases: only the top-level selector changes ───────────────

const TARGET = { baseUrl: 'https://routerly.example.com', token: 'sk-rt-test', wireFormat: 'openai' as const };

describe('merge edge cases', () => {
  it('keeps model_provider keys inside [profiles.*] and replaces only the top-level one', async () => {
    await mkdir(join(fakeHome, '.codex'), { recursive: true });
    await writeFile(
      configPath(),
      'model_provider = "openai"\n\n[profiles.work]\nmodel_provider = "ollama"\nmodel = "x"\n',
      'utf-8'
    );

    const plan = await codexIntegration.plan(TARGET);

    const lines = plan.after.split('\n');
    expect(lines).toContain('model_provider = "routerly"');
    expect(lines).toContain('model_provider = "ollama"');
    expect(lines).not.toContain('model_provider = "openai"');
    expect(lines.filter((l) => l === 'model_provider = "routerly"')).toHaveLength(1);
  });

  it('keeps CRLF line endings in a CRLF file', async () => {
    await mkdir(join(fakeHome, '.codex'), { recursive: true });
    await writeFile(configPath(), 'model = "a"\r\n[other]\r\nfoo = "bar"\r\n', 'utf-8');

    const plan = await codexIntegration.plan(TARGET);

    expect(plan.after).toContain('[other]\r\nfoo = "bar"');
    expect(plan.after.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('honours CODEX_HOME when it is set', async () => {
    process.env.CODEX_HOME = join(fakeHome, 'custom-codex');

    const plan = await codexIntegration.plan(TARGET);

    expect(plan.filePath).toBe(join(fakeHome, 'custom-codex', 'config.toml'));
  });
});

// ── chatgpt-desktop: same writer, file-based detection, no launch ───────

describe('chatgpt-desktop', () => {
  it('is detected by its config file only and never probes the codex binary', async () => {
    const missing = await chatgptDesktopIntegration.detect();
    expect(missing.installed).toBe(false);

    await mkdir(join(fakeHome, '.codex'), { recursive: true });
    await writeFile(configPath(), '', 'utf-8');
    const present = await chatgptDesktopIntegration.detect();

    expect(present.installed).toBe(true);
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('writes the same provider block as codex, tagged with its own client id', async () => {
    const plan = await chatgptDesktopIntegration.plan(TARGET);
    const codexPlan = await codexIntegration.plan(TARGET);

    expect(plan.clientId).toBe('chatgpt-desktop');
    expect(plan.filePath).toBe(configPath());
    expect(plan.after).toBe(codexPlan.after);
  });

  it('apply then rollback restores the file byte for byte', async () => {
    await mkdir(join(fakeHome, '.codex'), { recursive: true });
    await writeFile(configPath(), 'model = "a"\n', 'utf-8');
    const plan = await chatgptDesktopIntegration.plan(TARGET);

    await chatgptDesktopIntegration.apply(plan);
    await chatgptDesktopIntegration.rollback(plan.backupId);

    expect(await readFile(configPath(), 'utf-8')).toBe('model = "a"\n');
  });

  it('has no launch: the app is opened from its own icon', () => {
    expect(chatgptDesktopIntegration.launch).toBeUndefined();
  });
});
