import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

/** True for loopback, private, link-local (incl. cloud metadata), CGNAT and unspecified addresses. */
export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (mapped) return isPrivateAddress(mapped[1]!)
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number]
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
  }
  const v = ip.toLowerCase()
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || /^fe[89ab]/.test(v)
}

/**
 * Rejects an upstream whose host resolves to a non-public address, unless the server was
 * explicitly allowed (`allowPrivateNetwork`). Returns an error message, or null when fine.
 * ponytail: checked at connect time, not pinned to the socket; a DNS rebind between check
 * and connect is not covered. Pin via a custom agent if upstreams become untrusted.
 */
export async function checkUpstreamHost(url: string, allowPrivateNetwork: boolean): Promise<string | null> {
  let host: string
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Only http and https upstream URLs are allowed.'
    host = u.hostname.replace(/^\[|\]$/g, '')
  } catch {
    return 'The upstream URL is not valid.'
  }
  if (allowPrivateNetwork) return null
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address)
  if (addresses.some(isPrivateAddress)) {
    return 'The upstream resolves to a private or loopback address. Enable "allow private network" for this server if that is intended.'
  }
  return null
}
