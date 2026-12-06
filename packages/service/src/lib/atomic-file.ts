import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Temporary sibling of `path`: `<path>.<pid>.<random>.tmp`. */
const tmpOf = (path: string) => `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;

/** Writes a whole file through a temporary file and a rename, so a reader never sees half of it. */
export async function writeFileAtomic(path: string, data: string, mode: number): Promise<void> {
  const tmp = tmpOf(path);
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(tmp, data, { encoding: 'utf-8', mode });
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/** Same as `writeFileAtomic`, for the moment the process stops and nothing asynchronous will run. */
export function writeFileAtomicSync(path: string, data: string, mode: number): void {
  const tmp = tmpOf(path);
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(tmp, data, { encoding: 'utf-8', mode });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
