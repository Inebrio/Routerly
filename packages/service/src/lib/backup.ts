import { copyFile } from 'node:fs/promises';
import { CONFIG_PATHS, type ConfigFile } from './paths.js';

/**
 * Copies a stored file next to itself as `<file>.bak-<timestamp>` before a
 * migration rewrites it (ARCHITECTURE 6: every data change keeps a way back).
 * Returns the backup path, or undefined when the file does not exist yet.
 */
export async function backupConfigFile(name: ConfigFile): Promise<string | undefined> {
  const source = CONFIG_PATHS[name];
  const target = `${source}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    await copyFile(source, target);
    return target;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}
