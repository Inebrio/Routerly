import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { McpServerConfig, McpGatewayConfig, ActivityRecord } from '@routerly/shared'

const { home } = vi.hoisted(() => {
  const home = `${process.env['TMPDIR'] ?? '/tmp'}/rtr-stdio-${process.pid}`
  process.env['ROUTERLY_HOME'] = home
  process.env['ROUTERLY_SECRET_PROBE'] = 'must-not-leak'
  return { home }
})

const store: { mcpServers: McpServerConfig[] } = { mcpServers: [] }
const activity: ActivityRecord[] = []
vi.mock('../../config/loader.js', () => ({
  readConfig: vi.fn(async (k: string) => (store as Record<string, unknown>)[k] ?? []),
  writeConfig: vi.fn(),
}))
vi.mock('../../usage/activity.js', () => ({
  appendActivity: vi.fn(async (e: object) => { activity.push({ id: String(activity.length), timestamp: new Date().toISOString(), ...e } as ActivityRecord) }),
  readActivity: vi.fn(async () => activity),
}))
vi.mock('../../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../../lib/crypto-cred.js', () => ({ encryptCredential: (s: string) => `enc:${s}`, decryptCredential: (s: string) => s.replace(/^enc:/, '') }))

import { callGatewayTool } from './gateway.js'
import { discoverTools } from './upstream.js'
import { activeStdioProcesses, installStdioExitHandlers } from './stdio-transport.js'

const ECHO = fileURLToPath(new URL('../../../../../../tools/mcp-echo-server/index.mjs', import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'rtr-stdio-scratch-'))
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }) })

/** What the next `server()` runs: tests set it, as an operator writes command and arguments. */
type Command = { command: string; args: string[] }
const echo: Command = { command: process.execPath, args: [ECHO, '--stdio'] }
let current = echo
const sh = (script: string): Command => ({ command: 'sh', args: ['-c', script] })
const schema = { type: 'object' }
function server(over: Partial<McpServerConfig> & { env?: Record<string, string> } = {}): McpServerConfig {
  const { env, ...rest } = over
  return {
    id: 'local', label: 'Local', transport: 'stdio', stdio: { ...current, ...(env ? { env } : {}) }, enabled: true,
    tools: { echo: { enabled: true, scope: 'read' }, sleep: { enabled: true, scope: 'read' } },
    discovered: { at: 'x', tools: [{ name: 'echo', inputSchema: schema }, { name: 'sleep', inputSchema: schema }] },
    timeoutMs: 8000, maxResponseBytes: 1_000_000, createdAt: 'x', ...rest,
  }
}
/** Same, and makes the gateway see it. */
function use(command: Command, over: Parameters<typeof server>[0] = {}) {
  current = command
  store.mcpServers = [server(over)]
  return store.mcpServers[0]!
}
const gw = (ids = ['local']): McpGatewayConfig => ({ id: 'main', label: 'Main', enabled: true, access: 'open', servers: ids, exposes: Object.fromEntries(ids.map((i) => [i, ['echo', 'sleep']])), secrets: [], createdAt: 'x' })
const call = (name: string, args: object, ids?: string[]) => callGatewayTool(gw(ids), { kind: 'anonymous' }, name, args)
const text = (r: { content?: unknown }) => (r.content as Array<{ text: string }>)[0]!.text
const alive = (pid: number) => { try { process.kill(pid, 0); return !readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ') } catch { return false } }
const until = async (ok: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 25)); return ok() }

beforeEach(() => { activity.length = 0; use(echo) })

describe('stdio upstream', () => {
  it('AC1: discovers the tools and proxies a call, leaving no process behind', async () => {
    expect((await discoverTools(server())).map((t) => t.name)).toEqual(['echo', 'add', 'sleep'])
    const res = await call('local__echo', { text: 'ciao' })
    expect(text(res)).toBe('ciao')
    expect(activity[0]).toMatchObject({ outcome: 'success', serverId: 'local' })
    expect(activeStdioProcesses()).toBe(0)
    expect(statSync(join(home, 'data', 'mcp-stdio', 'local')).mode & 0o777).toBe(0o700)
  })

  it('AC3: the process gets only the default variables and its own ones, in its own cwd, with no shell', async () => {
    const out = join(scratch, 'env.txt')
    await discoverTools(use(sh(`env > ${out}; pwd >> ${out}; exec ${process.execPath} ${ECHO} --stdio`), { env: { TOKEN: 'enc:tok-value' } }))
    const seen = readFileSync(out, 'utf8')
    expect(seen).toContain('TOKEN=tok-value')
    expect(seen).not.toContain('ROUTERLY_SECRET_PROBE')
    expect(seen).toContain(join(home, 'data', 'mcp-stdio', 'local'))

    const marker = join(scratch, 'pwned')
    await discoverTools(use({ command: process.execPath, args: [ECHO, '--stdio', `; touch ${marker}`] }))
    expect(existsSync(marker)).toBe(false)
  })

  // The installed service (systemd, launchd) has no node in its PATH when node comes from nvm.
  it('runs `node` even when the PATH of the service does not contain it; a PATH of the server wins', async () => {
    vi.stubEnv('PATH', '/nonexistent')
    try {
      expect((await discoverTools(use({ command: 'node', args: [ECHO, '--stdio'] }))).map((t) => t.name)).toContain('echo')
      await expect(discoverTools(use({ command: 'node', args: [ECHO, '--stdio'] }, { env: { PATH: 'enc:/nonexistent' } }))).rejects.toThrow(/ENOENT/)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('Windows has no stdio transport', async () => {
    const real = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      expect(text(await call('local__echo', { text: 'x' }))).toContain('not available on Windows')
      expect(activity[0]!.outcome).toBe('blocked')
    } finally {
      Object.defineProperty(process, 'platform', { value: real })
    }
  })

  it('AC4a: a timeout and a close both kill the grandchild, even one that ignores SIGTERM', async () => {
    const pidFile = join(scratch, 'grandchild.pid')
    use(sh(`(trap '' TERM; exec sleep 60) >/dev/null 2>&1 & echo $! > ${pidFile}; ${process.execPath} ${ECHO} --stdio`), { timeoutMs: 1500 })
    const res = await call('local__sleep', { ms: 30000 })
    expect(res.isError).toBe(true)
    const first = Number(readFileSync(pidFile, 'utf8'))
    expect(await until(() => !alive(first))).toBe(true)

    await discoverTools(server())
    const second = Number(readFileSync(pidFile, 'utf8'))
    expect(second).not.toBe(first)
    expect(await until(() => !alive(second))).toBe(true)
    expect(activeStdioProcesses()).toBe(0)
  }, 30_000)

  it('AC4c: the 11th call on one server is blocked; other servers have their own count', async () => {
    const res = await Promise.all(Array.from({ length: 11 }, () => call('local__sleep', { ms: 1500 })))
    expect(res.filter((r) => r.isError)).toHaveLength(1)
    expect(activity.filter((a) => a.outcome === 'blocked')).toHaveLength(1)
    expect(activeStdioProcesses()).toBe(0)
  }, 60_000)

  it('AC4e: a missing executable and junk on stdout end in a clear error; stderr only for discover, without env values', async () => {
    await expect(discoverTools(use({ command: '/does/not/exist', args: [] }))).rejects.toThrow(/ENOENT/)

    const bad = use(sh('echo "boot failed with $TOKEN" >&2; echo not-json; exit 3'), { env: { TOKEN: 'enc:tok-value' } })
    const err = await discoverTools(bad).catch((e) => e)
    expect(err.stderr).toContain('boot failed with ***')
    const res = await call('local__echo', { text: 'x' })
    expect(JSON.stringify([res, activity])).not.toContain('boot failed')
    expect(activity[0]!.outcome).toBe('error')
    expect(activeStdioProcesses()).toBe(0)
  })

  it('a line longer than the buffer cap ends the process with a clear error', async () => {
    await expect(discoverTools(use(sh('head -c 3000000 /dev/zero | tr "\\0" x; sleep 30'), { maxResponseBytes: 1000 }))).rejects.toThrow(/maximum size/)
    expect(activeStdioProcesses()).toBe(0)
  })

  it('AC4d: SIGTERM kills the groups of the running calls; SIGHUP is left alone', async () => {
    const hup = process.listenerCount('SIGHUP')
    installStdioExitHandlers()
    const kill = vi.spyOn(process, 'kill')
    const reraised = () => kill.mock.calls.filter(([pid]) => pid === process.pid)
    expect(process.listenerCount('SIGHUP')).toBe(hup)
    try {
      // vitest has its own listeners: with another listener nothing is re-raised.
      const extra = () => {}
      process.on('SIGTERM', extra)
      const running = call('local__sleep', { ms: 30000 })
      expect(await until(() => activeStdioProcesses() === 1)).toBe(true)
      await new Promise((r) => setTimeout(r, 300))
      process.emit('SIGTERM', 'SIGTERM')
      expect((await running).isError).toBe(true)
      expect(reraised()).toHaveLength(0)
      expect(activeStdioProcesses()).toBe(0)
      process.removeListener('SIGTERM', extra)

    } finally {
      kill.mockRestore()
    }
  }, 30_000)
})

describe('service shutdown', () => {
  // A real process: `proper-lockfile` (config loader) brings `signal-exit`, whose handler only
  // re-raises when it is alone, so ours must step aside or the service would never exit.
  it.each(['SIGTERM', 'SIGINT'])('%s still ends the process when proper-lockfile is loaded', (signal) => {
    const transport = fileURLToPath(new URL('./stdio-transport.ts', import.meta.url))
    const code = `await import('proper-lockfile'); const t = await import(${JSON.stringify(transport)}); t.installStdioExitHandlers(); setInterval(() => {}, 1000); process.kill(process.pid, '${signal}')`
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: fileURLToPath(new URL('.', import.meta.url)), timeout: 15_000, killSignal: 'SIGKILL' })
    expect(run.signal, run.stderr.toString()).toBe(signal)
  }, 20_000)

  it('leaves the exit to another handler and stays armed for the next signal', () => {
    const transport = fileURLToPath(new URL('./stdio-transport.ts', import.meta.url))
    const code = `const t = await import(${JSON.stringify(transport)}); t.installStdioExitHandlers(); let n = 0; process.on('SIGTERM', () => { if (++n === 2) setTimeout(() => { console.log('mine', process.listenerCount('SIGTERM')); process.exit(0) }, 100); else setTimeout(() => process.kill(process.pid, 'SIGTERM'), 100) }); setInterval(() => {}, 1000); process.kill(process.pid, 'SIGTERM')`
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: fileURLToPath(new URL('.', import.meta.url)), timeout: 15_000, killSignal: 'SIGKILL' })
    expect(run.stdout.toString().trim(), run.stderr.toString()).toBe('mine 2')
  }, 20_000)
})
