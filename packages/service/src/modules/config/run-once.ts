import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CONFIG_PATHS } from '../../lib/paths.js';

const registryPath = (): string => join(CONFIG_PATHS.config, 'migrations.json');

async function readRegistry(): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(registryPath(), 'utf8')) as Record<string, string>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

/**
 * One-time migrations: for changes whose "already done" state cannot be told from the data
 * (a removed field whose absence changes meaning). Runs `fn` only if `id` is not in
 * `config/migrations.json`, and records `id` with the date only when `fn` succeeds, so a
 * failed run is retried at next start. Returns true when `fn` ran.
 * A new install passes `fresh: true` through `fn`'s own empty-data path: nothing to migrate, still recorded.
 */
export async function runOnce(id: string, fn: () => Promise<void>): Promise<boolean> {
  const done = await readRegistry();
  if (done[id]) return false;
  await fn();
  await mkdir(CONFIG_PATHS.config, { recursive: true });
  await writeFile(registryPath(), JSON.stringify({ ...done, [id]: new Date().toISOString() }, null, 2) + '\n');
  return true;
}
