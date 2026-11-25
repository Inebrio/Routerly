import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { McpDiscoveredTool, McpServerConfig } from '@routerly/shared'
import { decryptCredential } from '../../../lib/crypto-cred.js'
import { checkUpstreamHost } from './ssrf.js'

export class UpstreamError extends Error {
  constructor(message: string, readonly blocked = false) { super(message) }
}

/** Never follows redirects: a redirect could point past the SSRF check. */
const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' })

/** Connects, runs `fn`, always closes. One short-lived session per call (stateless gateway). */
async function withUpstream<T>(server: McpServerConfig, fn: (c: Client) => Promise<T>): Promise<T> {
  const blocked = await checkUpstreamHost(server.url, server.allowPrivateNetwork)
  if (blocked) throw new UpstreamError(blocked, true)
  const headers = Object.fromEntries(Object.entries(server.headers ?? {}).map(([k, v]) => [k, decryptCredential(v)]))
  const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers }, fetch: noRedirectFetch })
  const client = new Client({ name: 'routerly-gateway', version: '0.6.1' })
  try {
    await client.connect(transport as Parameters<typeof client.connect>[0], { timeout: server.timeoutMs })
    return await fn(client)
  } catch (err) {
    if (err instanceof UpstreamError) throw err
    throw new UpstreamError(`Upstream MCP server "${server.id}" failed: ${(err as Error).message.slice(0, 200)}`)
  } finally {
    await client.close().catch(() => {})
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
