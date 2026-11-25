import { lookup as dnsLookup } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

/** Why a gateway upstream address is refused. Shown to the operator. */
export const LINK_LOCAL_MESSAGE = 'Indirizzo link-local/metadata non consentito'

const METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata.goog'])

/**
 * LAN and localhost are always allowed (Carlo, 24/11): only link-local and cloud-metadata
 * addresses are refused: 169.254.0.0/16 (incl. 169.254.169.254), fe80::/10, fd00:ec2::254.
 */
export function isBlockedAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (mapped) return isBlockedAddress(mapped[1]!)
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number]
    return a === 169 && b === 254
  }
  const v = ip.toLowerCase()
  return /^fe[89ab]/.test(v) || v === 'fd00:ec2::254'
}

/**
 * `lookup` for the upstream socket: resolves and refuses when ANY answer is blocked. It runs at
 * connect time on the address that is then used, so a DNS rebind between a check and the
 * connection cannot reach a blocked address.
 */
export const guardedLookup: typeof dnsLookup = ((hostname: string, options: unknown, callback: (...a: unknown[]) => void) => {
  const cb = typeof options === 'function' ? (options as typeof callback) : callback
  const opts = typeof options === 'object' && options ? (options as Record<string, unknown>) : {}
  dnsLookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return cb(err)
    const list = addresses as unknown as Array<{ address: string; family: number }>
    if (list.some((a) => isBlockedAddress(a.address))) return cb(Object.assign(new Error(LINK_LOCAL_MESSAGE), { code: 'ROUTERLY_BLOCKED_ADDRESS' }))
    if (opts['all']) return cb(null, list)
    return cb(null, list[0]!.address, list[0]!.family)
  })
}) as typeof dnsLookup

/**
 * Early check for the API (a clear 422 at save time). The real guard is `guardedLookup` on the
 * socket; this one only fixes the scheme and the obvious cases. Returns a message, or null.
 */
export async function checkUpstreamHost(url: string): Promise<string | null> {
  let host: string
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Only http and https upstream URLs are allowed.'
    host = u.hostname.replace(/^\[|\]$/g, '')
  } catch {
    return 'The upstream URL is not valid.'
  }
  if (METADATA_HOSTS.has(host.toLowerCase())) return LINK_LOCAL_MESSAGE
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address)
  return addresses.some(isBlockedAddress) ? LINK_LOCAL_MESSAGE : null
}
