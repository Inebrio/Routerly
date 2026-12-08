import { resolveGatewayUrl, type GatewayUrl } from '@routerly/shared'
import type { FastifyRequest } from 'fastify'
import { readConfig } from '../modules/config/loader.js'

// Redirect URIs that a third party sends the browser back to (SSO login, MCP server OAuth).

export async function publicRedirectUri(path: string): Promise<string> {
  const base = ((await readConfig('settings')).publicUrl ?? 'http://localhost:3000').replace(/\/+$/, '')
  return `${base}${path}`
}

const header = (req: Pick<FastifyRequest, 'headers'>, name: string) => {
  const v = req.headers[name]
  return Array.isArray(v) ? v[0] : v
}

/** Address of the gateway origin for this request, without the configured publicUrl. */
export function detectedGatewayUrl(req: Pick<FastifyRequest, 'headers' | 'protocol'>, publicUrl?: string): GatewayUrl {
  return resolveGatewayUrl({
    publicUrl,
    proto: req.protocol,
    host: header(req, 'host'),
    forwardedProto: header(req, 'x-forwarded-proto'),
    forwardedHost: header(req, 'x-forwarded-host'),
  })
}

/** The gateway address clients must use: the configured publicUrl, else the request origin (ROUT-1282). */
export async function requestGatewayUrl(req: Pick<FastifyRequest, 'headers' | 'protocol'>): Promise<GatewayUrl> {
  return detectedGatewayUrl(req, (await readConfig('settings')).publicUrl)
}

const isLoopback = (ip: string) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'

/** The redirect URI points at localhost but the admin is not on this machine: the browser would come back to the wrong place. */
export const localhostWarning = (uri: string, ip: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(uri) && !isLoopback(ip)
