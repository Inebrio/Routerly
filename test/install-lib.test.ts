/** ROUT-579 — install.mjs must never delete files it did not install, and must parse `--flag value`. */
import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
// @ts-expect-error plain ESM helper without types
import { readSettings, cliWrapper, argValue, isRouterlyInstall, listSourceFiles, staleFiles, uninstallPaths, installedDirs, MANIFEST, SANDBOX_MARKER, sandboxProblem, targetProblem, withTelemetryConsent, writeFileAtomic, pingTelemetry } from '../scripts/install-lib.mjs'

const dirs: string[] = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rout579-')); dirs.push(d); return d }
const write = (d: string, f: string, c = 'x') => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), c) }
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

describe('argValue', () => {
  it('reads --name=value and --name value alike', () => {
    expect(argValue(['--scope=user'], 'scope')).toBe('user')
    expect(argValue(['--yes', '--scope', 'user', '--port', '3942'], 'scope')).toBe('user')
    expect(argValue(['--yes', '--scope', 'user', '--port', '3942'], 'port')).toBe('3942')
  })
  it('returns null when absent or valueless', () => {
    expect(argValue(['--yes'], 'scope')).toBeNull()
    expect(argValue(['--scope', '--yes'], 'scope')).toBeNull()
    expect(argValue(['--scope-x=1'], 'scope')).toBeNull()
  })
})

describe('install detection', () => {
  it('an unrelated folder is not a Routerly install', () => {
    const d = tmp(); write(d, 'datiutente/file')
    expect(isRouterlyInstall(d)).toBe(false)
  })
  it('manifest or routerly package.json is', () => {
    const a = tmp(); write(a, MANIFEST, 'package.json\n')
    const b = tmp(); write(b, 'package.json', '{"name":"routerly"}')
    const c = tmp(); write(c, 'package.json', '{"name":"other"}')
    expect([isRouterlyInstall(a), isRouterlyInstall(b), isRouterlyInstall(c)]).toEqual([true, true, false])
  })
})

describe('stale and uninstall paths', () => {
  it('staleFiles lists only old manifest entries missing from the new source', () => {
    const d = tmp()
    write(d, MANIFEST, 'package.json\nold.txt\nsrc/a.ts\n'); write(d, 'datiutente/file')
    expect(staleFiles(d, ['package.json', 'src/a.ts'])).toEqual(['old.txt'])
  })
  it('staleFiles deletes nothing without a manifest', () => {
    const d = tmp(); write(d, 'package.json', '{"name":"routerly"}'); write(d, 'datiutente/file')
    expect(staleFiles(d, ['package.json'])).toEqual([])
  })
  it('uninstallPaths never includes foreign entries', () => {
    const d = tmp(); write(d, MANIFEST, 'package.json\npackages/cli/a.ts\n'); write(d, 'datiutente/file'); write(d, 'packages/cli/dist/x.js')
    const p = uninstallPaths(d, [])
    expect(p).toContain('packages/cli/a.ts'); expect(p).toContain('packages/cli/dist'); expect(p).toContain('packages/cli/tsconfig.tsbuildinfo'); expect(p).toContain('node_modules')
    expect(p.some((x: string) => x.startsWith('datiutente'))).toBe(false)
  })
  it('installedDirs lists only parents of installed paths, deepest first, never foreign empty folders', () => {
    const d = tmp(); write(d, MANIFEST, 'package.json\npackages/cli/src/a.ts\n'); fs.mkdirSync(path.join(d, 'vuota/sub'), { recursive: true })
    const dirs = installedDirs(uninstallPaths(d, []))
    expect(dirs).toEqual(['packages/cli/src', 'packages/cli', 'packages'])
  })
  it('listSourceFiles skips node_modules and .git', () => {
    const d = tmp(); write(d, 'a/b.ts'); write(d, 'node_modules/x/y.js'); write(d, '.git/HEAD')
    expect(listSourceFiles(d)).toEqual(['a/b.ts'])
  })
})

describe('sandbox and target guards (ROUT-603)', () => {
  const home = os.homedir()
  it('sandbox refuses real locations, their parents and relative paths', () => {
    for (const d of ['/', '/opt', '/opt/routerly', '/var/lib/routerly', home, 'rel']) expect(sandboxProblem(d, home)).not.toBeNull()
  })
  it('sandbox accepts a missing/empty or marked folder, refuses a foreign non-empty one', () => {
    const e = tmp(); const m = tmp(); write(m, SANDBOX_MARKER, ''); write(m, 'home/x'); const f = tmp(); write(f, 'datiutente/file')
    expect([sandboxProblem(e, home), sandboxProblem(path.join(e, 'new'), home), sandboxProblem(m, home)]).toEqual([null, null, null])
    expect(sandboxProblem(f, home)).toMatch(/not empty/)
  })
  it('install target must be missing, empty or a Routerly install', () => {
    const e = tmp(); const i = tmp(); write(i, MANIFEST, 'a\n'); const f = tmp(); write(f, 'datiutente/file'); const g = tmp(); write(g, '.git/HEAD')
    expect([targetProblem(path.join(e, 'x')), targetProblem(e), targetProblem(i)]).toEqual([null, null, null])
    expect(targetProblem(f)).toMatch(/not empty/); expect(targetProblem(g)).toMatch(/git work tree/)
  })
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync('node', [path.resolve(__dirname, '../scripts/install.mjs'), '--yes', ...args], { env: { ...process.env, ...env }, encoding: 'utf-8', input: '' })
  it('installer with ROUTERLY_INSTALL_TEST=1 and no sandbox exits 1 before touching anything', () => {
    const r = run(['--scope=system'], { ROUTERLY_INSTALL_TEST: '1' })
    expect(r.status).toBe(1); expect(r.stderr).toMatch(/requires --sandbox/)
  })
  it('installer under vitest/NODE_ENV=test without --sandbox exits 1 (no opt-in needed)', () => {
    for (const env of [{ NODE_ENV: 'test' }, { VITEST: 'true' }]) {
      const r = run(['--scope=system'], env)
      expect(r.status).toBe(1); expect(r.stderr).toMatch(/requires --sandbox/)
    }
  })
  it('installer refuses the real install folder as sandbox', () => {
    const r = run(['--sandbox', '/opt/routerly'])
    expect(r.status).toBe(1); expect(r.stderr).toMatch(/real location/)
  })
})

describe('backup and restore scripts (ROUT-603)', () => {
  const sh = (f: string, args: string[], env: Record<string, string> = {}) =>
    spawnSync('bash', [path.resolve(__dirname, '../scripts', f), ...args], { env: { ...process.env, ...env }, encoding: 'utf-8' })
  it('backs up code and the uncommitted files of worktrees without node_modules, keeps KEEP copies, restores into an empty folder only', () => {
    const root = tmp(); write(root, 'code/a.ts', 'A'); write(root, 'code/node_modules/x/y.js'); write(root, 'worktrees/ROUT-1/b.ts', 'B'); spawnSync('git', ['init', '-q', path.join(root, 'worktrees/ROUT-1')])
    const dest = path.join(tmp(), 'bk')
    let last = ''
    for (let i = 0; i < 3; i++) { last = sh('backup-code.sh', [dest], { CODE_ROOT: root, KEEP: '2' }).stdout.trim(); fs.writeFileSync(path.join(root, 'code/a.ts'), 'A' + i); spawnSync('sleep', ['1']) }
    expect(fs.readdirSync(dest).filter(f => f.endsWith('.tgz'))).toHaveLength(2)
    const out = path.join(tmp(), 'r')
    expect(sh('restore-code.sh', [last, out]).status).toBe(0)
    expect(fs.readFileSync(path.join(out, 'worktrees/ROUT-1/b.ts'), 'utf-8')).toBe('B')
    expect(fs.existsSync(path.join(out, 'code/node_modules'))).toBe(false)
    expect(sh('restore-code.sh', [last, out]).status).toBe(1)
  })
  it('covers repo2 and work/* worktrees, and --check flags a missing or old backup', () => {
    const root = tmp(); write(root, 'code/a.ts'); write(root, 'repo2/.git/HEAD', 'ref'); write(root, 'work/ROUT-2/.git', 'gitdir: x'); write(root, 'work/ROUT-2/new.ts', 'N')
    const dest = path.join(tmp(), 'bk')
    expect(sh('backup-code.sh', ['--check', dest], { CODE_ROOT: root }).status).toBe(1)
    const arc = sh('backup-code.sh', [dest], { CODE_ROOT: root }).stdout.trim()
    expect(sh('backup-code.sh', ['--check', dest], { CODE_ROOT: root }).status).toBe(0)
    const out = path.join(tmp(), 'r'); sh('restore-code.sh', [arc, out])
    expect(fs.readFileSync(path.join(out, 'repo2/.git/HEAD'), 'utf-8')).toBe('ref')
    expect(fs.existsSync(path.join(out, 'work/ROUT-2/.git'))).toBe(true)
  })
  it('restores a linked worktree whole: tracked files back, uncommitted edits kept, live repo untouched', () => {
    const root = tmp(); const g = (cwd: string, ...a: string[]) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf-8' })
    const repo = path.join(root, 'repo2'); fs.mkdirSync(repo); g(repo, 'init', '-q'); write(repo, 't.ts', 'T'); write(repo, 'm.ts', 'M'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'c')
    const wt = path.join(root, 'work/ROUT-3'); g(repo, 'worktree', 'add', '-q', wt); write(wt, 'm.ts', 'EDIT'); write(wt, 'new.ts', 'N')
    const comp = path.join(root, 'components/Providers'); fs.mkdirSync(comp, { recursive: true }); g(comp, 'init', '-q'); write(comp, 'p.ts', 'P'); g(comp, 'add', '.'); g(comp, 'commit', '-qm', 'c')
    g(comp, 'worktree', 'add', '-q', path.join(root, 'worktrees/ROUT-4'))
    const liveGitdir = fs.readFileSync(path.join(repo, '.git/worktrees/ROUT-3/gitdir'), 'utf-8')
    const arc = sh('backup-code.sh', [path.join(tmp(), 'bk')], { CODE_ROOT: root }).stdout.trim()
    const out = path.join(tmp(), 'r'); const r = sh('restore-code.sh', [arc, out])
    expect(r.status).toBe(0); expect(r.stdout).toContain('relinked 2 worktrees')
    expect(fs.readFileSync(path.join(out, 'worktrees/ROUT-4/p.ts'), 'utf-8')).toBe('P')
    expect(g(path.join(out, 'worktrees/ROUT-4'), 'status', '--porcelain').stdout).toBe('')
    const rwt = path.join(out, 'work/ROUT-3')
    expect(fs.readFileSync(path.join(rwt, 't.ts'), 'utf-8')).toBe('T')
    expect(fs.readFileSync(path.join(rwt, 'm.ts'), 'utf-8')).toBe('EDIT')
    expect(fs.readFileSync(path.join(rwt, 'new.ts'), 'utf-8')).toBe('N')
    expect(g(rwt, 'status', '--porcelain').stdout.trimEnd().split('\n').sort()).toEqual([' M m.ts', '?? new.ts'])
    expect(g(rwt, 'rev-parse', '--git-common-dir').stdout.trim()).toBe(path.join(out, 'repo2/.git'))
    expect(fs.readFileSync(path.join(repo, '.git/worktrees/ROUT-3/gitdir'), 'utf-8')).toBe(liveGitdir)
    // moved elsewhere: --relink points it at the new place
    const moved = path.join(tmp(), 'moved'); fs.renameSync(out, moved)
    expect(sh('restore-code.sh', ['--relink', moved]).status).toBe(0)
    expect(g(path.join(moved, 'work/ROUT-3'), 'status', '--porcelain').stdout.trimEnd().split('\n').sort()).toEqual([' M m.ts', '?? new.ts'])
  })
})

describe('cliWrapper (ROUT-412)', () => {
  it('keeps the caller ROUTERLY_HOME and falls back to the install default', () => {
    const d = tmp()
    const entry = path.join(d, 'index.js')
    fs.writeFileSync(entry, 'console.log(process.env.ROUTERLY_HOME)')
    const w = path.join(d, 'routerly')
    fs.writeFileSync(w, cliWrapper(false, '/default/home', entry), { mode: 0o755 })
    const run = (env: Record<string, string>) =>
      spawnSync('sh', [w], { env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8' }).stdout.trim()
    expect(run({ ROUTERLY_HOME: '/tmp/session-a' })).toBe('/tmp/session-a')
    expect(run({})).toBe('/default/home')
  })
  it('windows wrapper sets the default only when unset', () => {
    expect(cliWrapper(true, 'C:\\h', 'x.js')).toContain('if not defined ROUTERLY_HOME set ROUTERLY_HOME=C:\\h')
  })
})

describe('withTelemetryConsent (RLY-630)', () => {
  const rest = { port: 4111, host: '127.0.0.1', integrations: [{ type: 'prometheus' }], channels: ['x'] }
  it('turns it on, keeps every other field and records no ping: none has been sent', () => {
    expect(withTelemetryConsent({ ...rest }, 'id-1')).toStrictEqual({ ...rest, telemetry: { enabled: true, installId: 'id-1' } })
  })
  it('keeps the id and the last successful ping of an installation that had it off', () => {
    expect(withTelemetryConsent({ telemetry: { enabled: false, installId: 'old', lastPingedVersion: '0.5.0' } }, 'id-1').telemetry).toStrictEqual({ enabled: true, installId: 'old', lastPingedVersion: '0.5.0' })
    expect(withTelemetryConsent({ telemetry: { enabled: false, installId: '' } }, 'id-1').telemetry.installId).toBe('id-1')
  })
  it('already on: the same object, so nothing is written', () => {
    const s = { ...rest, telemetry: { enabled: true, installId: 'old', lastPingedVersion: '0.5.0' } }
    expect(withTelemetryConsent(s, 'id-1')).toBe(s)
  })
  it('on without an id: adds one', () => {
    expect(withTelemetryConsent({ telemetry: { enabled: true, installId: '', lastPingedVersion: '0.5.0' } }, 'id-1').telemetry).toStrictEqual({ enabled: true, installId: 'id-1', lastPingedVersion: '0.5.0' })
  })
})

describe('writeFileAtomic (RLY-630)', () => {
  const mode = (f: string) => fs.statSync(f).mode & 0o777
  it('writes with the asked mode, also over a more open file, and leaves no temporary file', () => {
    const d = tmp(); write(d, 's.json', 'old'); fs.chmodSync(path.join(d, 's.json'), 0o644)
    writeFileAtomic(path.join(d, 's.json'), 'new', 0o600)
    expect(fs.readFileSync(path.join(d, 's.json'), 'utf-8')).toBe('new')
    expect(mode(path.join(d, 's.json'))).toBe(0o600)
    expect(fs.readdirSync(d)).toEqual(['s.json'])
  })
  it('writes through a link', () => {
    const d = tmp(); write(d, 'real.json', 'old'); fs.symlinkSync(path.join(d, 'real.json'), path.join(d, 's.json'))
    writeFileAtomic(path.join(d, 's.json'), 'new', 0o600)
    expect(fs.lstatSync(path.join(d, 's.json')).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(path.join(d, 'real.json'), 'utf-8')).toBe('new')
  })
  it('throws and removes its temporary file when the target cannot be replaced', () => {
    const d = tmp(); write(d, 's.json/keep') // a folder: fails also for root
    expect(() => writeFileAtomic(path.join(d, 's.json'), 'new', 0o600)).toThrow()
    expect(fs.readdirSync(d)).toEqual(['s.json'])
  })
  it.skipIf(process.getuid?.() === 0)('throws in a folder that cannot be written and leaves the file as it was', () => {
    const d = tmp(); write(d, 's.json', 'old'); fs.chmodSync(d, 0o500)
    try {
      expect(() => writeFileAtomic(path.join(d, 's.json'), 'new', 0o600)).toThrow(/EACCES/)
      expect(fs.readFileSync(path.join(d, 's.json'), 'utf-8')).toBe('old')
    } finally { fs.chmodSync(d, 0o700) }
  })
})

describe('pingTelemetry (RLY-630)', () => {
  it('sends nothing in a sandbox', async () => {
    const send = vi.fn()
    await pingTelemetry('install', 'id', { sandbox: true, fetch: send })
    expect(send).not.toHaveBeenCalled()
  })
  it('sends the event outside a sandbox and never throws', async () => {
    const send = vi.fn().mockRejectedValue(new Error('offline'))
    await pingTelemetry('install', 'id', { version: 'v1', platform: 'linux', fetch: send })
    expect(JSON.parse(send.mock.calls[0]![1].body)).toEqual({ event: 'install', installId: 'id', version: 'v1', platform: 'linux' })
  })
})

describe('installer writes settings.json only with the service stopped (RLY-630)', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../scripts/install.mjs'), 'utf-8')
  const daemon = source.indexOf("step('7'")
  const helpers = source.indexOf('// Helpers', daemon)
  it('asks for the consent before the daemon step and writes no settings after it', () => {
    expect(daemon).toBeGreaterThan(0)
    expect(source.match(/Send anonymous install metrics\?/g)).toHaveLength(1)
    expect(source.indexOf('Send anonymous install metrics?')).toBeLessThan(daemon)
    expect(source.slice(daemon, helpers)).not.toMatch(/settingsPath|set-telemetry|withTelemetryConsent/)
  })
  it('leaves the install event to the service, which records it only when it goes through', () => {
    expect(source).not.toMatch(/sendPing\('install'/)
    expect(source).not.toMatch(/lastPingedVersion/)
  })
  it('passes the sandbox to every ping', () => {
    expect(source.match(/pingTelemetry\(/g)).toHaveLength(1)
    expect(source).toMatch(/pingTelemetry\([\s\S]{0,200}sandbox: !!SANDBOX/)
  })
})

describe('readSettings (ROUT-555)', () => {
  it('missing file => settings null, no problem', () => {
    expect(readSettings(path.join(tmp(), 'nope.json'))).toEqual({ settings: null, problem: null })
  })
  it('valid JSON is returned', () => {
    const d = tmp(); write(d, 's.json', '{"dashboardEnabled":true}')
    expect(readSettings(path.join(d, 's.json')).settings).toEqual({ dashboardEnabled: true })
  })
  it('corrupt JSON => problem, not {}', () => {
    const d = tmp(); write(d, 's.json', '{oops')
    const r = readSettings(path.join(d, 's.json'))
    expect(r.settings).toBeNull(); expect(r.problem).toMatch(/not valid JSON/)
  })
  it('unreadable file => problem mentioning sudo', () => {
    const d = tmp(); write(d, 's.json', '{}'); fs.chmodSync(path.join(d, 's.json'), 0)
    if (process.getuid?.() === 0) return // root reads anything
    expect(readSettings(path.join(d, 's.json')).problem).toMatch(/sudo/)
  })
})
