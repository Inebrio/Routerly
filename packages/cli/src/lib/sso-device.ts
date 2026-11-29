import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { apiWith, ApiError } from '../api.js';

/**
 * Single sign-on without a local browser (device flow, ROUT-827): the command line prints an address and a code,
 * the person signs in on any device, the command line polls until the session is ready.
 */
export interface DeviceStart { deviceCode: string; userCode: string; verificationUri: string; expiresIn: number; interval: number }

export const DEVICE_LOGIN_HINT = 'Turn it on in the dashboard (Settings › Access) or with: routerly sso set <id> --device-login on';

const version = (): string => (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')) as { version: string }).version;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function ssoDeviceLogin<T>(
  serverUrl: string,
  provider: string | undefined,
  onCode: (start: DeviceStart) => void,
  sleep: (ms: number) => Promise<void> = wait,
): Promise<T> {
  const account = { alias: '', serverUrl, email: '', token: '', expiresAt: 0 };
  const start = await apiWith<DeviceStart>(account, 'POST', '/api/auth/sso/device', { ...(provider ? { provider } : {}), client: { version: version(), host: hostname() } });
  onCode(start);
  const deadline = Date.now() + start.expiresIn * 1000;
  let interval = start.interval;
  let offline: Error | undefined;
  while (Date.now() < deadline) {
    await sleep(interval * 1000);
    try {
      return await apiWith<T>(account, 'POST', '/api/auth/sso/device/token', { deviceCode: start.deviceCode });
    } catch (err) {
      offline = undefined;
      if (!(err instanceof ApiError) || err.status >= 500) offline = err as Error; // network or server trouble: try again until the code expires
      else if (err.code === 'sso_device_slow_down') interval += 5;
      else if (err.code === 'rate_limited') await sleep((err.retryAfter ?? interval) * 1000);
      else if (err.code === 'sso_device_denied') throw new Error(`sign-in denied: ${err.message}`);
      else if (err.code !== 'sso_device_pending') throw err;
    }
  }
  throw new Error(offline ? `cannot reach the server: ${offline.message}` : 'the code expired before the sign-in was completed: run the command again');
}

/** The identity provider sends the browser back to the public URL: with localhost that only works on the server itself. */
export const isLocalAddress = (url: string): boolean => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(url);

/** A session where the browser-based `--sso` cannot work (SSH, no graphical display). */
export const looksHeadless = (env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean =>
  !!env['SSH_CONNECTION'] || (platform === 'linux' && !env['DISPLAY'] && !env['WAYLAND_DISPLAY']);
