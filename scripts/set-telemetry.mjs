#!/usr/bin/env node
/**
 * Turns anonymous telemetry on in an existing service settings file: `node set-telemetry.mjs <settings.json> <installId>`.
 * Called by install.mjs (with sudo on a system install). A service may be running all the same, so it follows
 * the same rule as `updateConfig`: take the file lock, read again, change only `telemetry`, publish atomically.
 * The id is used only when the installation has none. The file becomes 0600 and keeps its owner and group.
 * Prints `enabled` once saved, or `unchanged` when it was already on and nothing was written.
 */
/* global process, console */
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import lockfile from 'proper-lockfile';
import { withTelemetryConsent, writeFileAtomic } from './install-lib.mjs';

const [file, installId] = process.argv.slice(2);
if (!file || !installId) {
  console.error('usage: set-telemetry.mjs <settings.json> <installId>');
  process.exit(2);
}

let release;
try {
  // Fails here, and not after the retries of the lock, when the folder cannot be written.
  accessSync(dirname(realpathSync(file)), constants.W_OK);
  release = await lockfile.lock(file, { retries: { retries: 20, minTimeout: 50, maxTimeout: 1000 } });
  const settings = JSON.parse(readFileSync(file, 'utf-8'));
  const next = withTelemetryConsent(settings, installId);
  if (next !== settings) writeFileAtomic(file, JSON.stringify(next, null, 2), 0o600);
  console.log(next === settings ? 'unchanged' : 'enabled');
} catch (err) {
  console.error(`Could not write ${file}: ${err.message}`);
  process.exitCode = 1;
} finally {
  await release?.();
}
