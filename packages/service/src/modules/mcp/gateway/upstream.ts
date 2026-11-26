import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { McpDiscoveredTool, McpServerConfig } from '@routerly/shared'
import { decryptCredential } from '../../../lib/crypto-cred.js'
import { UpstreamError } from './errors.js'
import { accessToken, requireReauth } from './oauth.js'

export { UpstreamError }

/**
 * Every address is allowed, LAN, localhost and link-local included (Carlo, 25/11): the URL is fixed by
 * whoever holds `mcpgw:manage`, never by the client. Redirects are never followed, so the upstream
 * cannot send the call somewhere else.
 */
const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' })

/** Connects, runs `fn`, always closes. One short-lived session per call (stateless gateway). */
async function session<T>(server: McpServerConfig, fn: (c: Client) => Promise<T>, bearer: string | undefined, onStatus: (status: number) => void): Promise<T> {
  const headers = Object.fromEntries(Object.entries(server.headers ?? {}).map(([k, v]) => [k, decryptCredential(v)]))
  if (bearer) headers['Authorization'] = `Bearer ${bearer}`
  const watched: typeof fetch = async (input, init) => { const res = await noRedirectFetch(input, init); onStatus(res.status); return res }
  const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers }, fetch: watched })
  const client = new Client({ name: 'routerly-gateway', version: '0.6.1' })
  try {
    await client.connect(transport as Parameters<typeof client.connect>[0], { timeout: server.timeoutMs })
    return await fn(client)
  } catch (err) {
    let message = (err as Error).message
    // An upstream may echo the request back in its error: the token must not travel with it.
    if (bearer) message = message.replaceAll(bearer, '[redacted]')
    throw new UpstreamError(`Upstream MCP server "${server.id}" failed: ${message.slice(0, 200)}`)
  } finally {
    await client.close().catch(() => {})
  }
}

/**
 * `session` with the server's OAuth token. A 401 means the upstream did not run the call: refresh and
 * try once more; a second 401 means the authorization is no longer good.
 */
async function withUpstream<T>(server: McpServerConfig, fn: (c: Client) => Promise<T>): Promise<T> {
  if (!server.auth) return session(server, fn, undefined, () => {})
  let auth = await accessToken(server)
  for (let attempt = 0; ; attempt++) {
    let rejected = false
    try {
      return await session(server, fn, auth.token, (status) => { if (status === 401) rejected = true })
    } catch (err) {
      if (!rejected) throw err
      if (attempt) { await requireReauth(server, auth.generation); throw err }
      auth = await accessToken(server, auth.token)
    }
  }
}

/** Lists the upstream's tools (all pages, capped). */
export function discoverTools(server: McpServerConfig): Promise<McpDiscoveredTool[]> {
  return withUpstream(server, async (client) => {
    const out: McpDiscoveredTool[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
      const res = await client.listTools(cursor ? { cursor } : {}, { timeout: server.timeoutMs })
      for (const t of res.tools) {
        out.push({ name: t.name, ...(t.description ? { description: t.description } : {}), inputSchema: t.inputSchema })
      }
      cursor = res.nextCursor
      if (!cursor) break
    }
    return out
  })
}

export function callUpstreamTool(server: McpServerConfig, tool: string, args: Record<string, unknown>) {
  return withUpstream(server, (client) => client.callTool({ name: tool, arguments: args }, undefined, { timeout: server.timeoutMs }))
}
