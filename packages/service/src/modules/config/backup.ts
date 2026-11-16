import { copyFile } from 'node:fs/promises';
import { CONFIG_PATHS } from '../../lib/paths.js';

/**
 * Copies a config file next to itself (`<file>.bak-<label>-<timestamp>`) before a
 * migration rewrites it, so the previous shape can be restored by hand. Returns the
 * backup path, or null when the file does not exist yet (nothing to protect).
 */
export async function backupConfigFile(key: 'routers' | 'models' | 'profiles' | 'connections' | 'instances' | 'settings', label: string): Promise<string | null> {
  const src = CONFIG_PATHS[key];
  const dest = `${src}.bak-${label}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    await copyFile(src, dest);
    return dest;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}
