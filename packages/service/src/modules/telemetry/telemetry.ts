import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname, resolve } from 'node:path';
import { CONFIG_PATHS } from '../../lib/paths.js';

const _dir = dirname(fileURLToPath(import.meta.url));

// Never let a missing/malformed package.json crash the service at startup.
let pkgVersion = 'unknown';
try {
  const raw = JSON.parse(readFileSync(join(_dir, '../../../package.json'), 'utf-8')) as { version?: string };
  if (raw.version) pkgVersion = raw.version;
} catch { /* fallback to 'unknown' */ }

/** Service version read from package.json, shared so nothing hardcodes a stale literal. */
export const SERVICE_VERSION = pkgVersion;

export const TELEMETRY_ENDPOINT = 'https://telemetry.routerly.ai/ping';

export type TelemetryEvent = 'install' | 'upgrade' | 'uninstall';

/**
 * RLY-630 — true when `dir` is inside a `install.mjs --sandbox` folder, which the installer marks with
 * this file (SANDBOX_MARKER in scripts/install-lib.mjs). A consent given there is a try, not a real one.
 */
function inInstallerSandbox(dir: string): boolean {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, '.routerly-sandbox'))) return true;
    if (dirname(d) === d) return false;
  }
}

export async function pingTelemetry(installId: string, event: TelemetryEvent): Promise<boolean> {
  // ponytail: env guard prevents accidental real pings in test environments
  if (process.env['ROUTERLY_TELEMETRY_DISABLED'] || inInstallerSandbox(CONFIG_PATHS.base)) return false;
  try {
    const payload = {
      event,
      version: pkgVersion,
      platform: process.platform,
      installId,
    };

    const res = await fetch(TELEMETRY_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(3000),
    });
    console.log(`[telemetry] ${event} sent → ${res.status}`);
    return res.ok;
  } catch (err) {
    console.log(`[telemetry] ${event} failed → ${(err as Error).message}`);
    return false;
  }
}
