import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, existsSync, symlinkSync, mkdirSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { McpServerConfig, McpStdioCommand, McpGatewayConfig, ActivityRecord } from '@routerly/shared'

const { home } = vi.hoisted(() => {
  const home = `${process.env['TMPDIR'] ?? '/tmp'}/rtr-stdio-${process.pid}`
  process.env['ROUTERLY_HOME'] = home
  process.env['ROUTERLY_SECRET_PROBE'] = 'must-not-leak'
  return { home }
})

const store: { mcpServers: McpServerConfig[]; mcpStdioCommands: unknown; profiles: unknown[] } = { mcpServers: [], mcpStdioCommands: [], profiles: [] }
const activity: ActivityRecord[] = []
vi.mock('../../config/loader.js', () => ({
  readConfig: vi.fn(async (k: string) => {
    const v = (store as Record<string, unknown>)[k]
    if (v instanceof Error) throw v
    return v ?? []
  }),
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
import { commandWarnings, envNameDenied, listStdioCommands, readStdioCommands } from './stdio-commands.js'
import { activeStdioProcesses, installStdioExitHandlers } from './stdio-transport.js'

const ECHO = fileURLToPath(new URL('../../../../../../tools/mcp-echo-server/index.mjs', import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'rtr-stdio-scratch-'))
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }) })

const echoCommand: McpStdioCommand = { id: 'echo', label: 'Echo', command: process.execPath, args: [ECHO, '--stdio'], env: ['TOKEN', 'NODE_OPTIONS'] }
const sh = (id: string, script: string, env: string[] = []): McpStdioCommand => ({ id, label: id, command: 'sh', args: ['-c', script], env })
const schema = { type: 'object' }
function server(over: Partial<McpServerConfig> & { commandId?: string; env?: Record<string, string> } = {}): McpServerConfig {
  const { commandId = 'echo', env, ...rest } = over
  return {
    id: 'local', label: 'Local', transport: 'stdio', stdio: { commandId, ...(env ? { env } : {}) }, enabled: true,
    tools: { echo: { enabled: true, scope: 'read' }, sleep: { enabled: true, scope: 'read' } },
    discovered: { at: 'x', tools: [{ name: 'echo', inputSchema: schema }, { name: 'sleep', inputSchema: schema }] },
    timeoutMs: 8000, maxResponseBytes: 1_000_000, securityProfileId: null, createdAt: 'x', ...rest,
  }
}
const gw = (ids = ['local']): McpGatewayConfig => ({ id: 'main', label: 'Main', enabled: true, access: 'open', exposes: Object.fromEntries(ids.map((i) => [i, ['echo', 'sleep']])), secrets: [], createdAt: 'x' })
const call = (name: string, args: object, ids?: string[]) => callGatewayTool(gw(ids), { kind: 'anonymous' }, name, args)
const text = (r: { content?: unknown }) => (r.content as Array<{ text: string }>)[0]!.text
const alive = (pid: number) => { try { process.kill(pid, 0); return !readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ') } catch { return false } }
const until = async (ok: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 25)); return ok() }

beforeEach(() => { activity.length = 0; store.mcpStdioCommands = [echoCommand]; store.mcpServers = [server()] })

describe('stdio upstream', () => {
  it('AC1: discovers the tools and proxies a call, leaving no process behind', async () => {
    expect((await discoverTools(server())).map((t) => t.name)).toEqual(['echo', 'add', 'sleep'])
    const res = await call('local__echo', { text: 'ciao' })
    expect(text(res)).toBe('ciao')
    expect(activity[0]).toMatchObject({ outcome: 'success', serverId: 'local' })
    expect(activeStdioProcesses()).toBe(0)
    expect(statSync(join(home, 'data', 'mcp-stdio', 'local')).mode & 0o777).toBe(0o700)
  })

  it('AC3: the process gets only the default variables and the allowed ones, in its own cwd, with no shell', async () => {
    const out = join(scratch, 'env.txt')
    store.mcpStdioCommands = [sh('env', `env > ${out}; pwd >> ${out}; exec ${process.execPath} ${ECHO} --stdio`, ['TOKEN'])]
    await discoverTools(server({ commandId: 'env', env: { TOKEN: 'enc:tok-value' } }))
    const seen = readFileSync(out, 'utf8')
    expect(seen).toContain('TOKEN=tok-value')
    expect(seen).not.toContain('ROUTERLY_')
    expect(seen).toContain(join(home, 'data', 'mcp-stdio', 'local'))

    const marker = join(scratch, 'pwned')
    store.mcpStdioCommands = [{ id: 'lit', label: 'l', command: process.execPath, args: [ECHO, '--stdio', `; touch ${marker}`] }]
    await discoverTools(server({ commandId: 'lit' }))
    expect(existsSync(marker)).toBe(false)
  })

  it('AC2: a command removed from the file, or a name no longer allowed, blocks the call', async () => {
    store.mcpStdioCommands = []
    const res = await call('local__echo', { text: 'x' })
    expect(res.isError).toBe(true)
    expect(text(res)).toContain('not in the list of allowed commands')
    expect(activity[0]!.outcome).toBe('blocked')

    store.mcpStdioCommands = [{ ...echoCommand, env: [] }]
    store.mcpServers = [server({ env: { TOKEN: 'enc:x' } })]
    expect((await callGatewayTool(gw(), { kind: 'anonymous' }, 'local__echo', { text: 'x' })).isError).toBe(true)
    store.mcpStdioCommands = [echoCommand]
    store.mcpServers = [server({ env: { NODE_OPTIONS: 'enc:--inspect' } })]
    expect(text(await call('local__echo', { text: 'x' }))).toContain('NODE_OPTIONS')
    expect(activity.map((a) => a.outcome)).toEqual(['blocked', 'blocked', 'blocked'])
  })

  it('D6: Windows has no stdio transport', async () => {
    const real = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      expect(await listStdioCommands()).toMatchObject({ available: false, reason: 'unsupported_platform' })
      expect(text(await call('local__echo', { text: 'x' }))).toContain('not available on Windows')
      expect(activity[0]!.outcome).toBe('blocked')
    } finally {
      Object.defineProperty(process, 'platform', { value: real })
    }
  })

  it('AC4a: a timeout and a close both kill the grandchild, even one that ignores SIGTERM', async () => {
    const pidFile = join(scratch, 'grandchild.pid')
    store.mcpStdioCommands = [sh('wrap', `(trap '' TERM; exec sleep 60) >/dev/null 2>&1 & echo $! > ${pidFile}; ${process.execPath} ${ECHO} --stdio`)]
    store.mcpServers = [server({ commandId: 'wrap', timeoutMs: 1500 })]
    const res = await call('local__sleep', { ms: 30000 })
    expect(res.isError).toBe(true)
    const first = Number(readFileSync(pidFile, 'utf8'))
    expect(await until(() => !alive(first))).toBe(true)

    await discoverTools(server({ commandId: 'wrap' }))
    const second = Number(readFileSync(pidFile, 'utf8'))
    expect(second).not.toBe(first)
    expect(await until(() => !alive(second))).toBe(true)
    expect(activeStdioProcesses()).toBe(0)
  }, 30_000)

  it('AC4c: 11th call on one server is blocked, and the 21st process overall is blocked', async () => {
    const many = Array.from({ length: 11 }, () => call('local__sleep', { ms: 1500 }))
    const res = await Promise.all(many)
    expect(res.filter((r) => r.isError)).toHaveLength(1)
    expect(activity.filter((a) => a.outcome === 'blocked')).toHaveLength(1)

    activity.length = 0
    const ids = ['a', 'b', 'c']
    store.mcpServers = ids.map((id) => server({ id }))
    const calls = Array.from({ length: 21 }, (_, i) => call(`${ids[i % 3]}__sleep`, { ms: 4000 }, ids))
    const all = await Promise.all(calls)
    const refused = all.filter((r) => r.isError)
    expect(refused).toHaveLength(1)
    expect(text(refused[0]!)).toBe('Too many local MCP processes running (20); try again shortly.')
    expect(activity.filter((a) => a.outcome === 'blocked')).toHaveLength(1)
    expect(activeStdioProcesses()).toBe(0)
  }, 60_000)

  it('AC4e: a missing executable and junk on stdout end in a clear error; stderr only for discover, without env values', async () => {
    store.mcpStdioCommands = [{ id: 'nope', label: 'n', command: '/does/not/exist', args: [] }]
    await expect(discoverTools(server({ commandId: 'nope' }))).rejects.toThrow(/ENOENT/)

    store.mcpStdioCommands = [sh('bad', 'echo "boot failed with $TOKEN" >&2; echo not-json; exit 3', ['TOKEN'])]
    const err = await discoverTools(server({ commandId: 'bad', env: { TOKEN: 'enc:tok-value' } })).catch((e) => e)
    expect(err.stderr).toContain('boot failed with ***')
    store.mcpServers = [server({ commandId: 'bad', env: { TOKEN: 'enc:tok-value' } })]
    const res = await call('local__echo', { text: 'x' })
    expect(JSON.stringify([res, activity])).not.toContain('boot failed')
    expect(activity[0]!.outcome).toBe('error')
    expect(activeStdioProcesses()).toBe(0)
  })

  it('a line longer than the buffer cap ends the process with a clear error', async () => {
    store.mcpStdioCommands = [sh('flood', 'head -c 3000000 /dev/zero | tr "\\0" x; sleep 30')]
    await expect(discoverTools(server({ commandId: 'flood', maxResponseBytes: 1000 }))).rejects.toThrow(/maximum size/)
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

describe('command file', () => {
  it('a malformed or wrongly shaped file counts as empty', async () => {
    for (const bad of [new SyntaxError('Unexpected token'), { not: 'a list' }, [{ id: 'x' }]]) {
      store.mcpStdioCommands = bad
      expect(await readStdioCommands()).toEqual([])
    }
    expect(await listStdioCommands()).toEqual({ available: false, reason: 'no_commands', commands: [] })
  })

  it('AC3: dangerous names are refused even when the file lists them, with a warning', async () => {
    for (const n of ['PATH', 'HOME', 'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'NPM_CONFIG_PREFIX', 'npm_config_cache', 'PYTHONPATH', 'PERL5LIB', 'RUBYOPT', 'BASH_ENV', 'ENV', 'SHELL']) {
      expect(envNameDenied(n), n).toBe(true)
    }
    expect(envNameDenied('GITHUB_TOKEN')).toBe(false)
    const [view] = (await listStdioCommands()).commands
    expect(view!.env).toEqual(['TOKEN'])
    expect(view!.warnings).toEqual(['dangerous_env'])
  })

  it('AC3: flags arguments that reach the Routerly home, following relative paths and symlinks', () => {
    mkdirSync(join(home, 'data', 'mcp-stdio', 'local'), { recursive: true })
    writeFileSync(join(home, 'secret-file'), 'x')
    const link = join(scratch, 'link-home')
    symlinkSync(home, link)
    const flagged = (arg: string, cwd?: string) => commandWarnings({ id: 'c', label: 'c', command: 'x', args: [arg], ...(cwd ? { cwd } : {}) }, 'local').includes('exposes_routerly_home')
    for (const a of ['..', '../..', '../../..', '/', '--root=../..', home, join(home, 'config'), link, `${link}/config`, join(home, 'secret-file', 'missing')]) expect(flagged(a), a).toBe(true)
    for (const a of ['.', './sub', '/tmp/x', '--stdio', 'plain', scratch + '/other']) expect(flagged(a), a).toBe(false)
    expect(flagged('--stdio', home)).toBe(true)
    expect(flagged('--stdio', scratch)).toBe(false)
  })
})
