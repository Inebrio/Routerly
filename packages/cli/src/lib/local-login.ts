import { access, constants, copyFile, readFile, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import lockfile from 'proper-lockfile';
import { getHomeInfo } from '../store.js';
import { atomicWrite, keepOwner } from './safe-file.js';

/**
 * Emergency recovery of "only SSO" (ROUT-626): switch the password login back on by editing the service's settings
 * file directly, with no API and no login. The authority is the filesystem (write access to ROUTERLY_HOME), as for the
 * initial setup. The service reads its settings on every request, so it takes effect at once and records the recovery in the audit log.
 * The file and its backup stay whose they were, also when root runs this (RLY-687). No backup: nothing was written.
 */
export async function recoverLocalLogin(home = getHomeInfo().home): Promise<{ file: string; backup: string | undefined; was: string }> {
  const file = join(home, 'config', 'settings.json');
  try { await access(file, constants.R_OK); } catch (e) { throw new Error(`Cannot read ${file}: run this on the machine where the service stores its configuration (ROUTERLY_HOME), as its user. ${(e as Error).message}`); }
  let release: (() => Promise<void>) | undefined;
  try {
    // Fails here, and not after the retries of the lock, when the folder cannot be written.
    await access(dirname(file), constants.W_OK);
    // The same lock the running service takes to save its settings: neither write is lost.
    release = await lockfile.lock(file, { retries: { retries: 20, minTimeout: 50, maxTimeout: 1000 } });
    const raw = await readFile(file, 'utf-8');
    // The service reads an empty file as all the defaults, password login included: writing here would drop them.
    if (!raw.trim()) return { file, was: 'enabled', backup: undefined };
    const settings = parseSettings(raw);
    const was = settings['localLogin'] === 'disabled' ? 'disabled' : 'enabled';
    const backup = `${file}.bak-local-login-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    await copyFile(file, backup, constants.COPYFILE_EXCL);
    try {
      await keepOwner(backup, await stat(file));
      await atomicWrite(file, JSON.stringify({ ...settings, localLogin: 'enabled', localLoginRecoveredAt: new Date().toISOString() }, null, 2));
    } catch (e) {
      await unlink(backup).catch(() => {});
      throw e;
    }
    return { file, backup, was };
  } catch (e) {
    throw new Error(`Cannot change ${file} (${(e as Error).message}). Nothing was changed.`);
  } finally {
    await release?.().catch(() => {});
  }
}

/** The parser's own message quotes the file, which holds secrets: it is not passed on. */
function parseSettings(raw: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('it is not valid JSON'); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('it is not a JSON object');
  return value as Record<string, unknown>;
}
