import { existsSync, realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { McpStdioCommand, McpStdioCommandView, McpStdioCommands, McpStdioWarning } from '@routerly/shared'
import { readConfig } from '../../config/loader.js'
import { CONFIG_PATHS } from '../../../lib/paths.js'

// The command file of local (stdio) MCP servers: what may run is decided by whoever administers
// the machine, never through an API (ROUT-829).

/** ponytail: Windows has no POSIX process groups, so a whole process tree could not be closed. */
export const stdioSupported = () => process.platform !== 'win32'

const fileSchema = z.array(z.object({
  id: z.string().regex(/^[A-Za-z0-9._-]{1,60}$/),
  label: z.string().min(1).max(100),
  command: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().min(1).optional(),
  env: z.array(z.string()).optional(),
}))

let reported = false

/** Read at every use (no cache). A file that cannot be read as a list of commands counts as empty. */
export async function readStdioCommands(): Promise<McpStdioCommand[]> {
  try {
    const parsed = fileSchema.parse(await readConfig('mcpStdioCommands'))
    reported = false
    return parsed as McpStdioCommand[]
  } catch {
    // The path only: the content may hold something the operator considers private.
    if (!reported) console.warn(`[mcp] ignoring malformed command file ${CONFIG_PATHS.mcpStdioCommands}`)
    reported = true
    return []
  }
}

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/

/** Names that change WHICH code runs. Refused even when the command file lists them. */
const DENIED = /^(PATH|HOME|NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*|NPM_CONFIG_.*|PYTHON.*|PERL5.*|RUBYOPT|BASH_ENV|ENV|SHELL)$/i
export const envNameDenied = (name: string) => DENIED.test(name)

export const allowedEnv = (c: McpStdioCommand) => (c.env ?? []).filter((n) => ENV_NAME.test(n) && !envNameDenied(n))

/** Working directory of a server whose command declares none: dedicated and private to it. */
export const dedicatedCwd = (serverId: string) => join(CONFIG_PATHS.data, 'mcp-stdio', serverId)

export async function ensureCwd(c: McpStdioCommand, serverId: string): Promise<string> {
  if (c.cwd) return c.cwd
  const dir = dedicatedCwd(serverId)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** Real path, symlinks followed; for a path that does not exist, from its first existing ancestor. */
function real(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  const parent = dirname(path)
  return parent === path ? path : join(real(parent), basename(path))
}
const inside = (child: string, parent: string) => {
  const r = relative(parent, child)
  return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !r.startsWith('/'))
}

/**
 * Does the command name a path that reaches Routerly's own files? Only what is written in the
 * command is checked (arguments and cwd): it is a warning for the operator, not a sandbox.
 */
function reachesHome(c: McpStdioCommand, serverId: string): boolean {
  const own = dedicatedCwd(serverId)
  const cwd = c.cwd ?? own
  const userHome = getDefaultEnvironment()['HOME'] ?? homedir()
  const values = c.args
    .map((a) => /^-[^=]*=(.*)$/s.exec(a)?.[1] ?? a)
    .filter((v) => /^[/.~]/.test(v))
    .map((v) => resolve(cwd, v.replace(/^~(?=$|\/)/, userHome)))
  if (c.cwd) values.push(resolve(c.cwd))
  const base = real(CONFIG_PATHS.base)
  const mine = real(own)
  return values.map(real).some((p) => !inside(p, mine) && (inside(base, p) || inside(p, base)))
}

export function commandWarnings(c: McpStdioCommand, serverId = '_'): McpStdioWarning[] {
  return [
    ...(reachesHome(c, serverId) ? ['exposes_routerly_home' as const] : []),
    ...((c.env ?? []).some(envNameDenied) ? ['dangerous_env' as const] : []),
  ]
}

export const commandView = (c: McpStdioCommand, serverId?: string): McpStdioCommandView =>
  ({ ...c, env: allowedEnv(c), warnings: commandWarnings(c, serverId) })

export async function listStdioCommands(): Promise<McpStdioCommands> {
  if (!stdioSupported()) return { available: false, reason: 'unsupported_platform', commands: [] }
  const commands = (await readStdioCommands()).map((c) => commandView(c))
  return commands.length ? { available: true, commands } : { available: false, reason: 'no_commands', commands }
}
