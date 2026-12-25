#!/usr/bin/env node
/**
 * Turns anonymous telemetry on in the service settings: `node set-telemetry.mjs <settings.json> <installId>`.
 * Called by install.mjs (with sudo on a system install). The service may be running, so it follows the same
 * rule as `updateConfig`: take the file lock, read again, change only `telemetry`, publish atomically.
 * The file stays 0600 and keeps its owner and group.
 */
/* global process, console */
import { chmod, chown, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import lockfile from 'proper-lockfile';

const [file, installId] = process.argv.slice(2);
if (!file || !installId) {
  console.error('usage: set-telemetry.mjs <settings.json> <installId>');
  process.exit(2);
}

const tmp = `${file}.tmp-${process.pid}-telemetry`;
let release;
try {
  release = await lockfile.lock(file, { retries: { retries: 20, minTimeout: 50, maxTimeout: 1000 } });
  const settings = JSON.parse(await readFile(file, 'utf-8'));
  const { uid, gid } = await stat(file);
  settings.telemetry = { enabled: true, installId };
  await writeFile(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 });
  await chmod(tmp, 0o600);
  if (process.getuid?.() === 0) await chown(tmp, uid, gid);
  await rename(tmp, file);
} catch (err) {
  await unlink(tmp).catch(() => {});
  console.error(`Could not write ${file}: ${err.message}`);
  process.exitCode = 1;
} finally {
  await release?.();
}
