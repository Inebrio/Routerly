import { copyFile } from 'node:fs/promises';
import { CONFIG_PATHS, type ConfigFile } from '../../lib/paths.js';

/**
 * Copy a config file next to itself before a migration rewrites it
 * (`users.json` → `users.json.bak-<label>-<timestamp>`), so there is a way
 * back. Returns the backup path, or undefined when the file does not exist.
 * General: every migration that changes a stored shape should call it first.
 */
export async function backupConfigFile(file: ConfigFile, label: string): Promise<string | undefined> {
  const src = CONFIG_PATHS[file];
  const dest = `${src}.bak-${label}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    await copyFile(src, dest);
    return dest;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}
