import { mkdir } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { McpDiscoveredTool, McpServerConfig } from '@routerly/shared'
import { decryptCredential } from '../../../lib/crypto-cred.js'
import { CONFIG_PATHS } from '../../../lib/paths.js'
import { StdioProcessTransport } from './stdio-transport.js'
import { UpstreamError } from './errors.js'
import { accessToken, requireReauth } from './oauth.js'

export { UpstreamError }

/** Routerly cannot start the server here: nothing ran. */
export class UpstreamBlockedError extends UpstreamError {
  readonly code = 'mcp_stdio_unsupported_platform'
  constructor() { super('Local (stdio) MCP servers are not available on Windows.') }
}

/**
 * Every address is allowed, LAN, localhost and link-local included (Carlo, 25/11): the URL is fixed by
 * whoever holds `mcpgw:manage`, never by the client. Redirects are never followed, so the upstream
 * cannot send the call somewhere else.
 */
const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' })

const decrypted = (values: Record<string, string> = {}) =>
  Object.fromEntries(Object.entries(values).map(([k, v]) => [k, decryptCredential(v)]))

/**
 * The service's own PATH (systemd, launchd) often lacks the folder of `node`, `npm` and `npx`
 * (nvm installs): the one the service runs on goes first.
 */
const pathWithNode = (path = '') => [dirname(process.execPath), path].filter(Boolean).join(delimiter)

/** A local process: no shell, the SDK's minimal environment plus the server's own variables, its own cwd. */
async function stdioTransport(server: McpServerConfig): Promise<{ transport: StdioProcessTransport; secrets: string[] }> {
  // ponytail: Windows has no POSIX process groups, so a whole process tree could not be closed.
  if (process.platform === 'win32') throw new UpstreamBlockedError()
  const env = decrypted(server.stdio?.env)
  const base = getDefaultEnvironment()
  const cwd = join(CONFIG_PATHS.data, 'mcp-stdio', server.id)
  await mkdir(cwd, { recursive: true, mode: 0o700 })
  const transport = new StdioProcessTransport({
    command: server.stdio!.command,
    args: server.stdio!.args,
    env: { ...base, PATH: pathWithNode(base['PATH']), ...env },
    cwd,
    // Room for the JSON-RPC envelope and the tool list: the response cap is checked on the result.
    maxBufferSize: Math.max(server.maxResponseBytes * 2, 2_000_000),
  })
  return { transport, secrets: Object.values(env).filter((v) => v.length > 0) }
}

/** Connects, runs `fn`, always closes. One short-lived session (and process) per call. */
async function session<T>(server: McpServerConfig, fn: (c: Client) => Promise<T>, bearer: string | undefined, onStatus: (status: number) => void): Promise<T> {
  const local = server.transport === 'stdio' ? await stdioTransport(server) : undefined
  const headers = decrypted(server.headers)
  if (bearer) headers['Authorization'] = `Bearer ${bearer}`
  const watched: typeof fetch = async (input, init) => { const res = await noRedirectFetch(input, init); onStatus(res.status); return res }
  const transport = local?.transport
    ?? new StreamableHTTPClientTransport(new URL(server.url!), { requestInit: { headers }, fetch: watched })
  const client = new Client({ name: 'routerly-gateway', version: '0.6.1' })
  try {
    await client.connect(transport as Parameters<typeof client.connect>[0], { timeout: server.timeoutMs })
    return await fn(client)
  } catch (err) {
    const cause = local?.transport.failure ?? (err as Error)
    // An upstream may echo the request back in its error: the token must not travel with it.
    const message = bearer ? cause.message.replaceAll(bearer, '[redacted]') : cause.message
    const failed = new UpstreamError(`Upstream MCP server "${server.id}" failed: ${message.slice(0, 200)}`)
    if (local) {
      // Let the last stderr bytes arrive, then hide the values the process was given.
      await local.transport.close()
      const tail = local.secrets.reduce((text, secret) => text.split(secret).join('***'), local.transport.stderr).trim()
      if (tail) failed.stderr = tail
    }
    throw failed
  } finally {
    await client.close().catch(() => {})
    // The SDK forgets a transport that closed by itself: wait for the process group here too.
    await local?.transport.close()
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
