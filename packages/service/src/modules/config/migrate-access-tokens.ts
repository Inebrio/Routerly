import type { AccessToken, UserConfig } from '@routerly/shared';
import { readConfig, writeConfig } from './loader.js';
import { backupConfigFile } from './backup.js';

/** Pre-unification shapes: `user.mcpTokens` (no scope, optional expiry) and `user.apiTokens` (scoped, expiry mandatory). */
type Legacy = Omit<AccessToken, 'audience'>;
type LegacyUser = UserConfig & { mcpTokens?: Legacy[]; apiTokens?: Legacy[] };

/**
 * Fold `user.mcpTokens` and `user.apiTokens` into the single `user.accessTokens`
 * store. Hashes are kept as they are, so every token already in use keeps
 * working. Backs up users.json first. Idempotent: users without legacy fields
 * are untouched, and a second run changes nothing. Returns the number of tokens moved.
 */
export async function migrateAccessTokens(): Promise<number> {
  const users = (await readConfig('users')) as LegacyUser[];
  const moved = users.reduce((n, u) => n + (u.mcpTokens?.length ?? 0) + (u.apiTokens?.length ?? 0), 0);
  const dirty = users.some((u) => u.mcpTokens !== undefined || u.apiTokens !== undefined);
  if (!dirty) return 0;

  await backupConfigFile('users', 'access-tokens');
  const migrated = users.map(({ mcpTokens, apiTokens, ...rest }): UserConfig => {
    if (mcpTokens === undefined && apiTokens === undefined) return rest;
    const known = new Set((rest.accessTokens ?? []).map((t) => t.id));
    const fold = (list: Legacy[] | undefined, audience: AccessToken['audience']): AccessToken[] =>
      (list ?? []).filter((t) => !known.has(t.id)).map((t) => ({ ...t, audience }));
    return { ...rest, accessTokens: [...(rest.accessTokens ?? []), ...fold(mcpTokens, 'mcp'), ...fold(apiTokens, 'api')] };
  });
  await writeConfig('users', migrated);
  return moved;
}
