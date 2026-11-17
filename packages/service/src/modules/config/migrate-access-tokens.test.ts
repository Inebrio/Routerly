import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('./loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./backup.js', () => ({ backupConfigFile: vi.fn().mockResolvedValue('/x.bak') }));

import { migrateAccessTokens } from './migrate-access-tokens.js';
import { readConfig, writeConfig } from './loader.js';
import { backupConfigFile } from './backup.js';

afterEach(() => vi.clearAllMocks());

const mcp = { id: 'm1', name: 'devbox', tokenHash: 'h-mcp', tokenSnippet: 'sk-rt-mcp-abc', createdAt: '2026-01-01T00:00:00.000Z' };
const api = { id: 'a1', name: 'ci', tokenHash: 'h-api', tokenSnippet: 'sk-rt-api-abc', createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z', permissions: ['model:read'] };

describe('migrateAccessTokens', () => {
  it('folds mcpTokens and apiTokens into accessTokens, hashes untouched, backup first', async () => {
    vi.mocked(readConfig).mockResolvedValue([
      { id: 'u1', email: 'a@a', roleId: 'admin', routerIds: [], mcpTokens: [mcp], apiTokens: [api] },
      { id: 'u2', email: 'b@b', roleId: 'viewer', routerIds: [] },
    ] as never);
    expect(await migrateAccessTokens()).toBe(2);
    expect(backupConfigFile).toHaveBeenCalledWith('users', 'access-tokens');
    const saved = vi.mocked(writeConfig).mock.calls[0]![1] as any[];
    expect(saved[0].mcpTokens).toBeUndefined();
    expect(saved[0].apiTokens).toBeUndefined();
    expect(saved[0].accessTokens).toEqual([{ ...mcp, audience: 'mcp' }, { ...api, audience: 'api' }]);
    expect(saved[1]).toEqual({ id: 'u2', email: 'b@b', roleId: 'viewer', routerIds: [] });
  });

  it('is idempotent: a second run on migrated data writes nothing', async () => {
    vi.mocked(readConfig).mockResolvedValue([{ id: 'u1', email: 'a@a', roleId: 'admin', routerIds: [], accessTokens: [{ ...mcp, audience: 'mcp' }] }] as never);
    expect(await migrateAccessTokens()).toBe(0);
    expect(writeConfig).not.toHaveBeenCalled();
    expect(backupConfigFile).not.toHaveBeenCalled();
  });

  it('does not duplicate a token already present in accessTokens', async () => {
    vi.mocked(readConfig).mockResolvedValue([{ id: 'u1', email: 'a@a', roleId: 'admin', routerIds: [], mcpTokens: [mcp], accessTokens: [{ ...mcp, audience: 'mcp' }] }] as never);
    await migrateAccessTokens();
    const saved = vi.mocked(writeConfig).mock.calls[0]![1] as any[];
    expect(saved[0].accessTokens).toHaveLength(1);
  });
});
