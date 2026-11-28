import { copyFile, readFile, rename, stat, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { getHomeInfo } from '../store.js';

/**
 * Emergency recovery of "only SSO" (ROUT-626): switch the password login back on by editing the service's settings
 * file directly, with no API and no login. The authority is the filesystem (write access to ROUTERLY_HOME), as for the
 * initial setup. The service reads its settings on every request, so it takes effect at once and records the recovery in the audit log.
 */
export async function recoverLocalLogin(home = getHomeInfo().home): Promise<{ file: string; backup: string; was: string }> {
  const file = join(home, 'config', 'settings.json');
  let raw: string;
  try { raw = await readFile(file, 'utf-8'); } catch (e) { throw new Error(`Cannot read ${file}: run this on the machine where the service stores its configuration (ROUTERLY_HOME), as its user. ${(e as Error).message}`); }
  const settings = (raw.trim() ? JSON.parse(raw) : {}) as Record<string, unknown>;
  const was = settings['localLogin'] === 'disabled' ? 'disabled' : 'enabled';
  const backup = `${file}.bak-local-login-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  await copyFile(file, backup);
  const mode = (await stat(file)).mode & 0o777;
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify({ ...settings, localLogin: 'enabled', localLoginRecoveredAt: new Date().toISOString() }, null, 2), { encoding: 'utf-8', mode });
  await chmod(tmp, mode);
  await rename(tmp, file);
  return { file, backup, was };
}
