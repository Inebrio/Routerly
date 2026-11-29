import { randomBytes, randomInt } from 'node:crypto'
import type { SsoDeviceRequest } from '@routerly/shared'

/**
 * Pending command line sign-ins (device flow, ROUT-827; shape of RFC 8628). The command line holds the secret
 * `deviceCode`; the person types the short `userCode` in the dashboard and signs in with the system bound to it.
 */
export interface DeviceLogin extends SsoDeviceRequest {
  deviceCode: string
  /** Set as a cookie in the browser where the code is typed: only that browser can approve. */
  browserKey: string
  /** `XXXX-XXXX`, consonants only (no words, nothing confused with digits). */
  userCode: string
  status: 'pending' | 'approved' | 'denied'
  /** Account of the approval. */
  userId?: string
  refusal?: { error: string; message: string }
  /** Seconds between polls; grows when the client is too fast. */
  interval: number
  nextPoll: number
  exp: number
}

export const DEVICE_TTL_S = 600
export const DEVICE_INTERVAL_S = 5
const ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ'

// ponytail: in memory like the browser login attempts (one service instance), lost on restart; a shared store if clustered.
export const devices = new Map<string, DeviceLogin>()

const letters = () => Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')

/** `abcd efgh`, `ABCDEFGH` and `ABCD-EFGH` are the same code. */
const plain = (code: unknown) => (typeof code === 'string' ? code.toUpperCase().replace(/[^A-Z]/g, '') : '')

export const findByUserCode = (code: unknown): DeviceLogin | undefined => {
  const c = plain(code)
  if (c.length !== 8) return undefined
  for (const d of devices.values()) if (d.userCode.replace('-', '') === c && d.exp >= Date.now()) return d
  return undefined
}

export function createDevice(input: Pick<DeviceLogin, 'providerId' | 'providerLabel' | 'requestIp' | 'client'>): DeviceLogin {
  let code = letters()
  while (findByUserCode(code)) code = letters()
  const d: DeviceLogin = {
    ...input, deviceCode: randomBytes(32).toString('base64url'), browserKey: randomBytes(24).toString('base64url'), userCode: `${code.slice(0, 4)}-${code.slice(4)}`,
    status: 'pending', requestedAt: new Date().toISOString(), interval: DEVICE_INTERVAL_S, nextPoll: 0, exp: Date.now() + DEVICE_TTL_S * 1000,
  }
  devices.set(d.deviceCode, d)
  return d
}

/** One poll of the command line: true = too early (the interval grows by 5 s). The limit is per code, not per address. */
export function polledTooFast(d: DeviceLogin, now = Date.now()): boolean {
  const early = now < d.nextPoll
  if (early) d.interval += DEVICE_INTERVAL_S
  d.nextPoll = now + d.interval * 1000
  return early
}

const cookieName = (d: DeviceLogin) => `rtr_device_${d.userCode.replace('-', '')}`

/**
 * Proof that the person typed the code in this browser. Without it a link to `start?device=` (or the identity
 * provider address it leads to) sent by whoever asked for the code would be approved without typing anything.
 * `Lax` because the return from the identity provider is a cross-site navigation.
 */
export const typedHereCookie = (d: DeviceLogin, secure: boolean): string =>
  `${cookieName(d)}=${d.browserKey}; Path=/api/auth/sso; Max-Age=${DEVICE_TTL_S}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`

export const typedHere = (d: DeviceLogin, cookieHeader: string | undefined): boolean =>
  (cookieHeader ?? '').split(';').some((c) => c.trim() === `${cookieName(d)}=${d.browserKey}`)
