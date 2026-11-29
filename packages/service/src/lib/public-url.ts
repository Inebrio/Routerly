import { readConfig } from '../modules/config/loader.js'

// Redirect URIs that a third party sends the browser back to (SSO login, MCP server OAuth).

export async function publicRedirectUri(path: string): Promise<string> {
  const base = ((await readConfig('settings')).publicUrl ?? 'http://localhost:3000').replace(/\/+$/, '')
  return `${base}${path}`
}

const isLoopback = (ip: string) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'

/** The redirect URI points at localhost but the admin is not on this machine: the browser would come back to the wrong place. */
export const localhostWarning = (uri: string, ip: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(uri) && !isLoopback(ip)
