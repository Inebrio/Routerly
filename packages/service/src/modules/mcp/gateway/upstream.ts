import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { McpDiscoveredTool, McpServerConfig } from '@routerly/shared'
import { decryptCredential } from '../../../lib/crypto-cred.js'
import { allowedEnv, ensureCwd, readStdioCommands, stdioSupported } from './stdio-commands.js'
import { StdioBusyError, StdioProcessTransport } from './stdio-transport.js'

export class UpstreamError extends Error {
  /** Last output of a local process on stderr: only for whoever is testing the server, never logged. */
  stderr?: string
}

/** Routerly refused to start the server: nothing ran. */
export class UpstreamBlockedError extends UpstreamError {
  constructor(readonly code: 'mcp_stdio_command_not_allowed' | 'mcp_stdio_env_not_allowed' | 'mcp_stdio_unsupported_platform' | 'mcp_stdio_busy', message: string) {
    super(message)
  }
}

/**
 * Every address is allowed, LAN, localhost and link-local included (Carlo, 25/11): the URL is fixed by
 * whoever holds `mcpgw:manage`, never by the client. Redirects are never followed, so the upstream
 * cannot send the call somewhere else.
 */
const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' })

const decrypted = (values: Record<string, string> = {}) =>
  Object.fromEntries(Object.entries(values).map(([k, v]) => [k, decryptCredential(v)]))

/** A local process: command from the machine's file, minimal environment, no shell. */
async function stdioTransport(server: McpServerConfig): Promise<{ transport: StdioProcessTransport; secrets: string[] }> {
  if (!stdioSupported()) throw new UpstreamBlockedError('mcp_stdio_unsupported_platform', 'Local (stdio) MCP servers are not available on Windows.')
  const command = (await readStdioCommands()).find((c) => c.id === server.stdio?.commandId)
  if (!command) throw new UpstreamBlockedError('mcp_stdio_command_not_allowed', `Command "${server.stdio?.commandId}" of MCP server "${server.id}" is not in the list of allowed commands.`)
  const env = decrypted(server.stdio?.env)
  const allowed = allowedEnv(command)
  const refused = Object.keys(env).find((n) => !allowed.includes(n))
  if (refused) throw new UpstreamBlockedError('mcp_stdio_env_not_allowed', `Environment variable ${refused} is not allowed for command "${command.id}".`)
  const transport = new StdioProcessTransport({
    command: command.command,
    args: command.args,
    env: { ...getDefaultEnvironment(), ...env },
    cwd: await ensureCwd(command, server.id),
    // Room for the JSON-RPC envelope and the tool list: the response cap is checked on the result.
    maxBufferSize: Math.max(server.maxResponseBytes * 2, 2_000_000),
  })
  return { transport, secrets: Object.values(env).filter((v) => v.length > 0) }
}

/** Connects, runs `fn`, always closes. One short-lived session (and process) per call. */
async function withUpstream<T>(server: McpServerConfig, fn: (c: Client) => Promise<T>): Promise<T> {
  const local = server.transport === 'stdio' ? await stdioTransport(server) : undefined
  const transport = local?.transport
    ?? new StreamableHTTPClientTransport(new URL(server.url!), { requestInit: { headers: decrypted(server.headers) }, fetch: noRedirectFetch })
  const client = new Client({ name: 'routerly-gateway', version: '0.6.1' })
  try {
    await client.connect(transport as Parameters<typeof client.connect>[0], { timeout: server.timeoutMs })
    return await fn(client)
  } catch (err) {
    if (err instanceof StdioBusyError) throw new UpstreamBlockedError('mcp_stdio_busy', err.message)
    const cause = local?.transport.failure ?? (err as Error)
    const failed = new UpstreamError(`Upstream MCP server "${server.id}" failed: ${cause.message.slice(0, 200)}`)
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
