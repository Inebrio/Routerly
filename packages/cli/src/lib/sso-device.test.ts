import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../api.js', () => ({
  apiWith: vi.fn(),
  ApiError: class extends Error { constructor(public status: number, message: string, public code?: string, public retryAfter?: number) { super(message); } },
}));

import { apiWith, ApiError } from '../api.js';
import { ssoDeviceLogin, isLocalAddress, looksHeadless } from './sso-device.js';

const call = vi.mocked(apiWith);
const start = { deviceCode: 'secret', userCode: 'BCDF-GHJK', verificationUri: 'https://r/dashboard/login?device', expiresIn: 600, interval: 5 };
const err = (status: number, code: string, retryAfter?: number) => new (ApiError as any)(status, `message of ${code}`, code, retryAfter);
const run = () => {
  const waits: number[] = [];
  const shown: unknown[] = [];
  return { waits, shown, done: ssoDeviceLogin('https://r', 'kc', (d) => shown.push(d), async (ms) => { waits.push(ms / 1000); }) };
};

beforeEach(() => { call.mockReset(); call.mockResolvedValueOnce(start as never); });

describe('ssoDeviceLogin', () => {
  it('sends version and host, shows the code, then waits through pending, slow_down, 429, 502 and a network error', async () => {
    for (const e of [err(400, 'sso_device_pending'), err(429, 'sso_device_slow_down'), err(429, 'rate_limited', 30), err(502, 'bad_gateway'), new TypeError('fetch failed')]) call.mockRejectedValueOnce(e);
    call.mockResolvedValueOnce({ token: 't' } as never);
    const r = run();
    expect(await r.done).toEqual({ token: 't' });
    expect(call.mock.calls[0]!.slice(1)).toEqual(['POST', '/api/auth/sso/device', { provider: 'kc', client: { version: expect.stringMatching(/^\d/), host: expect.any(String) } }]);
    expect(r.shown).toEqual([start]);
    expect(r.waits).toEqual([5, 5, 10, 30, 10, 10, 10]);
  });

  it.each([
    ['sso_device_denied', /^sign-in denied: message of/],
    ['sso_device_expired', /message of sso_device_expired/],
    ['account_suspended', /message of account_suspended/],
  ])('%s ends the command', async (code, message) => {
    call.mockRejectedValueOnce(err(401, code));
    await expect(run().done).rejects.toThrow(message);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('stops when the code expires, and says so when the server was unreachable', async () => {
    call.mockReset();
    call.mockResolvedValueOnce({ ...start, expiresIn: 0 } as never);
    await expect(run().done).rejects.toThrow(/expired before/);
    call.mockReset();
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    call.mockResolvedValueOnce(start as never);
    call.mockImplementationOnce(async () => { now.mockReturnValue(601_000); throw new TypeError('fetch failed'); });
    await expect(run().done).rejects.toThrow(/cannot reach the server: fetch failed/);
    now.mockRestore();
  });
});

describe('where the browser cannot work', () => {
  it('localhost addresses and headless sessions are recognised', () => {
    expect(isLocalAddress('http://localhost:3000/dashboard/login?device')).toBe(true);
    expect(isLocalAddress('https://routerly.example.com/dashboard')).toBe(false);
    expect(looksHeadless({ SSH_CONNECTION: 'x', DISPLAY: ':0' }, 'linux')).toBe(true);
    expect(looksHeadless({}, 'linux')).toBe(true);
    expect(looksHeadless({ WAYLAND_DISPLAY: 'w' }, 'linux')).toBe(false);
    expect(looksHeadless({}, 'darwin')).toBe(false);
  });
});
