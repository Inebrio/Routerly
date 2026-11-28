import { readConfig, writeConfig } from './loader.js';
import { backupConfigFile } from './backup.js';

/** Permissions that no longer exist in the `Permission` union. */
const DEAD_PERMISSIONS = new Set<string>(['modules:manage']);

const alive = (list: string[]): string[] => list.filter((p) => !DEAD_PERMISSIONS.has(p));

/**
 * Strips removed permissions (`modules:manage`) from stored custom roles and from
 * notification channel `targets.permissions`, so no dead string stays on disk.
 * Backs up each file before rewriting. Idempotent. Built-in roles are code.
 * Returns the number of roles and channels rewritten.
 */
export async function migrateRolePermissions(): Promise<number> {
  let count = 0;

  const roles = await readConfig('roles');
  if (roles.some((r) => r.permissions.some((p) => DEAD_PERMISSIONS.has(p)))) {
    await backupConfigFile('roles', 'dead-permissions');
    const cleaned = roles.map((r) => {
      const permissions = alive(r.permissions);
      if (permissions.length === r.permissions.length) return r;
      count++;
      return { ...r, permissions } as typeof r;
    });
    await writeConfig('roles', cleaned);
  }

  const settings = await readConfig('settings');
  const channels = settings.notifications?.channels ?? [];
  const dirty = channels.filter((c) => c.targets?.permissions?.some((p) => DEAD_PERMISSIONS.has(p)));
  if (dirty.length > 0) {
    await backupConfigFile('settings', 'dead-permissions');
    for (const c of dirty) c.targets!.permissions = alive(c.targets!.permissions!) as never;
    await writeConfig('settings', settings);
    count += dirty.length;
  }
  return count;
}
