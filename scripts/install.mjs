#!/usr/bin/env node
// ────────────────────────────────────────────────────────────────────────────
// Routerly — Node.js installer (zero external dependencies)
// Called by install.sh / install.ps1 after extracting the source tarball.
// Requires Node.js >= 20.
// ────────────────────────────────────────────────────────────────────────────

import { createRequire }  from 'node:module';
import { createInterface } from 'node:readline';
import { ReadStream as TTYReadStream } from 'node:tty';
import { randomBytes }    from 'node:crypto';
import { promisify }      from 'node:util';
import { exec as execCb, spawnSync } from 'node:child_process';
import * as fs            from 'node:fs';
import * as fsp           from 'node:fs/promises';
import * as path          from 'node:path';
import * as os            from 'node:os';
import * as http          from 'node:http';
import { readSettings, cliWrapper, argValue, isTestRun, isRouterlyInstall, listSourceFiles, SKIP_DIRS, staleFiles, uninstallPaths, installedDirs, MANIFEST, SANDBOX_MARKER, sandboxProblem, targetProblem, withTelemetryConsent, writeFileAtomic, pingTelemetry } from './install-lib.mjs';

const exec = promisify(execCb);

// Already root (uid 0): no sudo needed, and minimal images may not ship it.
const SUDO = process.getuid?.() === 0 ? '' : 'sudo ';

// ─── Colors ───────────────────────────────────────────────────────────────────
const isTTY = process.stdout.isTTY;
const c = {
  bold:    s => isTTY ? `\x1b[1m${s}\x1b[0m`  : s,
  dim:     s => isTTY ? `\x1b[2m${s}\x1b[0m`  : s,
  green:   s => isTTY ? `\x1b[32m${s}\x1b[0m` : s,
  yellow:  s => isTTY ? `\x1b[33m${s}\x1b[0m` : s,
  red:     s => isTTY ? `\x1b[31m${s}\x1b[0m` : s,
  cyan:    s => isTTY ? `\x1b[36m${s}\x1b[0m` : s,
  magenta: s => isTTY ? `\x1b[35m${s}\x1b[0m` : s,
};

const info    = (...a) => console.log(c.cyan(c.bold('→')) + ' ' + a.join(' '));
const success = (...a) => console.log(c.green(c.bold('✓')) + ' ' + a.join(' '));
const warn    = (...a) => console.log(c.yellow(c.bold('!')) + ' ' + a.join(' '));
const step    = (n, t, ...a) => console.log(`\n${c.bold(c.cyan(`[${n}]`))} ${c.bold(t)}`, ...a);
const die     = (...a) => { console.error(c.red(c.bold('✗')) + ' ' + a.join(' ')); process.exit(1); };

// ─── Parse CLI args ────────────────────────────────────────────────────────────
const args   = process.argv.slice(2);
const getArg = (name) => argValue(args, name);
const hasFlag = (name) => args.includes(`--${name}`);

const SOURCE_DIR     = getArg('source-dir') ?? path.resolve(path.dirname(process.argv[1]), '..');
const YES            = hasFlag('yes') || process.env.ROUTERLY_YES === '1';
const FLAG_NO_SVC    = hasFlag('no-service');
const FLAG_NO_CLI    = hasFlag('no-cli');
const FLAG_NO_DASH   = hasFlag('no-dashboard');
// --sandbox <dir>: every path (home, app, data, bin) lives under <dir>; host services and the real folders are never touched.
const SANDBOX        = getArg('sandbox') ?? process.env.ROUTERLY_INSTALL_SANDBOX ?? '';
const FLAG_NO_DAEMON = hasFlag('no-daemon') || !!SANDBOX;
const FLAG_NO_LINGER = hasFlag('no-linger') || !!SANDBOX;
// true once systemd user lingering is on, so the user service survives logout and starts at boot
let lingerEnabled = false;
const FLAG_SCOPE     = getArg('scope')       ?? process.env.ROUTERLY_SCOPE       ?? '';
const FLAG_PORT      = getArg('port')        ?? process.env.ROUTERLY_PORT        ?? '';
const FLAG_HOST      = getArg('host')        ?? process.env.ROUTERLY_HOST        ?? '';
const FLAG_URL       = getArg('public-url')  ?? process.env.ROUTERLY_PUBLIC_URL  ?? '';
const INSTALL_VERSION = getArg('version') ?? ''; // set by install.sh/ps1 via --version=vX.Y.Z
const INSTALL_PINNED = hasFlag('pinned'); // install.sh/ps1 pass --pinned only when the user asked for an explicit --version
let INSTALL_CHANNEL = getArg('channel') ?? 'current'; // set by install.sh/ps1 via --channel= (latest | current | next | stable | develop)

if (!['latest', 'current', 'next', 'stable', 'develop'].includes(INSTALL_CHANNEL)) {
  die(`Unknown channel: '${INSTALL_CHANNEL}'. Valid values: latest, current, next, stable, develop`);
}
// A sandbox is still asked, so the consent path can be tried: it just never pings (see sendPing).
const FLAG_NO_TELEMETRY = hasFlag('no-telemetry') || process.env.CI === '1' || process.env.CI === 'true';

// From env vars (--yes mode)
const ENV_INSTALL_SVC  = process.env.ROUTERLY_INSTALL_SERVICE;
const ENV_INSTALL_CLI  = process.env.ROUTERLY_INSTALL_CLI;
const ENV_INSTALL_DASH = process.env.ROUTERLY_INSTALL_DASHBOARD;
const ENV_DAEMON       = process.env.ROUTERLY_DAEMON;

// ─── Platform ─────────────────────────────────────────────────────────────────
const PLATFORM = process.platform; // 'linux' | 'darwin' | 'win32'
const sendPing = (event, installId) => pingTelemetry(event, installId, { version: INSTALL_VERSION || 'unknown', platform: PLATFORM, sandbox: !!SANDBOX });
const REAL_HOME = os.homedir();
// Install and uninstall tests set ROUTERLY_INSTALL_TEST=1: they must run in a sandbox, never on the real machine.
// Test runners are recognised automatically (no opt-in needed): vitest and NODE_ENV=test count as tests too.
if (isTestRun(process.env) && !SANDBOX) die('install tests (ROUTERLY_INSTALL_TEST=1, VITEST or NODE_ENV=test) run only with --sandbox <dir> (requires --sandbox): they never run on the real folders.');
if (SANDBOX) {
  const bad = sandboxProblem(SANDBOX, REAL_HOME);
  if (bad) die(bad);
  fs.mkdirSync(path.join(SANDBOX, 'home'), { recursive: true });
  fs.writeFileSync(path.join(SANDBOX, SANDBOX_MARKER), '');
}
const HOME     = SANDBOX ? path.join(path.resolve(SANDBOX), 'home') : REAL_HOME;

// ─── Interactive readline ─────────────────────────────────────────────────────
// When launched via pipe (curl | bash) stdin is the pipe, not the terminal.
// Open /dev/tty directly so prompts block waiting for real keyboard input.
let _rlInput = process.stdin;
let _ttyStream = null;
if (!process.stdin.isTTY && process.platform !== 'win32') {
  try {
    const ttyFd  = fs.openSync('/dev/tty', 'r+');
    _ttyStream   = new TTYReadStream(ttyFd);
    _rlInput     = _ttyStream;
  } catch { /* no /dev/tty (CI/container) — fall back to stdin; use --yes */ }
}
const rl = createInterface({ input: _rlInput, output: process.stdout });
const question = (q) => new Promise(resolve => rl.question(q, resolve));

async function ask(prompt, defaultValue, { hint = '' } = {}) {
  if (YES) return defaultValue;
  const hintStr = hint  ? c.dim(` (${hint})`) : '';
  const defStr  = defaultValue !== ''
    ? ` ${c.dim('[' + defaultValue + ']')}`
    : '';
  const answer  = (await question(`  ${prompt}${hintStr}${defStr}: `)).trim();
  return answer === '' ? defaultValue : answer;
}

async function askSecret(prompt) {
  if (YES) return '';
  // Print prompt on its own line with clear indication that input is hidden
  console.log(`  ${c.bold(prompt)} ${c.yellow('(input hidden)')}`);
  return new Promise((resolve) => {
    process.stdout.write('  > ');
    const origWrite = rl._writeToOutput.bind(rl);
    rl._writeToOutput = () => {};
    rl.question('', (answer) => {
      rl._writeToOutput = origWrite;
      process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

async function confirm(prompt, defaultYes = true) {
  if (YES) return defaultYes;
  const choices = defaultYes ? c.dim('[Y/n]') : c.dim('[y/N]');

  while (true) {
    const answer = (await question(`  ${prompt} ${choices} `)).trim().toLowerCase();
    if (answer === '') return defaultYes;
    if (answer === 'y' || answer === 'yes') return true;
    if (answer === 'n' || answer === 'no') return false;
    console.log(c.red(`  ✖ Invalid input. Please enter 'y' or 'n'.`));
  }
}

// ─── Banner ───────────────────────────────────────────────────────────────────
const _versionLabel = INSTALL_VERSION ? c.dim(` (${INSTALL_VERSION})`) : '';
console.log('\n' + c.bold(c.cyan('  Routerly')) + c.dim('  Installer') + _versionLabel + '\n');
console.log(c.dim('  Self-hosted LLM gateway — https://github.com/Inebrio/Routerly\n'));
console.log(
  c.yellow('  ◆ Beta') + c.dim(' — Routerly is in active development. You may encounter bugs.') + '\n' +
  c.dim('  Your feedback helps the project grow — report issues or share ideas:') + '\n' +
  c.dim('  https://github.com/Inebrio/Routerly/issues') + '\n'
);

// ─── Data directories ────────────────────────────────────────────────────────
// cliHome  : always per-user — each user that runs the CLI gets their own
//            config/data here, regardless of install scope.
// serviceHome: computed after scope is chosen (Phase 1); may be system-wide.
const cliHome = path.join(HOME, '.routerly');

// ─── Detect existing install ──────────────────────────────────────────────────
// settings.json is written to serviceHome, which differs by scope:
//   user scope  → ~/.routerly/config/settings.json  (same as cliHome)
//   system scope (Windows) → C:\ProgramData\Routerly\config\settings.json
//   system scope (macOS)   → /Library/Application Support/Routerly/config/settings.json
//   system scope (Linux)   → /var/lib/routerly/config/settings.json
const _systemServiceHome = SANDBOX ? cliHome :
  PLATFORM === 'win32'   ? path.join('C:\\ProgramData', 'Routerly') :
  PLATFORM === 'darwin'  ? '/Library/Application Support/Routerly' :
                           '/var/lib/routerly';
const _candidateSettingsPaths = [
  path.join(cliHome, 'config', 'settings.json'),
  path.join(_systemServiceHome, 'config', 'settings.json'),
];
// Pick the first path that actually exists; fall back to the user-scope path
// so that isExistingInstall is false on a fresh machine.
// A file that exists but cannot be read (root 0600 seen by non-root) must NOT look
// like "no install" nor like empty settings: both would drop the dashboard on update.
const _probed = _candidateSettingsPaths.map(p => ({ p, ...readSettings(p) }));
const _found = _probed.find(r => r.problem || r.settings) ;
const existingSettingsPath = _found?.p ?? _candidateSettingsPaths[0];
const isExistingInstall = !!_found;
const existingSettings = _found?.settings ?? {};

// Read existing CLI remote URL config
const existingCliConfigPath = path.join(cliHome, 'config', 'cli.json');
let existingCliConfig = {};
if (fs.existsSync(existingCliConfigPath)) {
  try { existingCliConfig = JSON.parse(fs.readFileSync(existingCliConfigPath, 'utf-8')); } catch { /* ignore */ }
}

/** Remove a path recursively, using sudo on POSIX if needed */
async function removeDir(dir, needsSudo) {
  if (!fs.existsSync(dir)) return;
  if (needsSudo && PLATFORM !== 'win32') {
    await exec(`${SUDO}rm -rf "${dir}"`).catch(() => {});
  } else {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

/** Restart the Routerly system daemon (for updates) */
async function restartDaemon(scope) {
  if (SANDBOX) return;
  if (PLATFORM === 'linux') {
    const unit = 'routerly.service';
    const sudo = scope === 'system' ? SUDO : '';
    const ctl  = scope === 'system' ? 'systemctl' : 'systemctl --user';
    try {
      await exec(`${sudo}${ctl} restart ${unit}`);
      success('Service daemon restarted');
    } catch (err) {
      warn(`Could not restart daemon: ${err.message}`);
      console.log(`  Try manually: ${sudo}${ctl} restart ${unit}`);
    }
  } else if (PLATFORM === 'darwin') {
    const label = 'ai.routerly.service';
    const plistDir = scope === 'system' ? '/Library/LaunchDaemons' : path.join(HOME, 'Library/LaunchAgents');
    const plistPath = path.join(plistDir, `${label}.plist`);
    const sudo = scope === 'system' ? SUDO : '';
    try {
      // launchd: unload + load = restart
      await exec(`${sudo}launchctl unload "${plistPath}"`).catch(() => {});
      await exec(`${sudo}launchctl load -w "${plistPath}"`);
      success('Service daemon restarted');
    } catch (err) {
      warn(`Could not restart daemon: ${err.message}`);
      console.log(`  Try manually: ${sudo}launchctl unload + load ${plistPath}`);
    }
  } else if (PLATFORM === 'win32') {
    try {
      await exec(`sc stop routerly`);
      await exec(`sc start routerly`);
      success('Service daemon restarted');
    } catch (err) {
      warn(`Could not restart service: ${err.message}`);
      console.log(`  Try manually: sc stop routerly && sc start routerly`);
    }
  }
}

/** Stop the Routerly daemon without removing it (for update/reinstall) */
async function stopDaemon(scope) {
  if (SANDBOX) return;
  if (PLATFORM === 'linux') {
    const unit = 'routerly.service';
    const sudo = scope === 'system' ? SUDO : '';
    const ctl  = scope === 'system' ? 'systemctl' : 'systemctl --user';
    try {
      const { stdout } = await exec(`${sudo}${ctl} is-active ${unit} 2>/dev/null`).catch(() => ({ stdout: '' }));
      if (stdout.trim() === 'active') {
        await exec(`${sudo}${ctl} stop ${unit}`);
        success('Service daemon stopped');
      }
    } catch (err) {
      warn(`Could not stop daemon: ${err.message}`);
    }
  } else if (PLATFORM === 'darwin') {
    const label = 'ai.routerly.service';
    const plistDir = scope === 'system' ? '/Library/LaunchDaemons' : path.join(HOME, 'Library/LaunchAgents');
    const plistPath = path.join(plistDir, `${label}.plist`);
    const sudo = scope === 'system' ? SUDO : '';
    if (fs.existsSync(plistPath)) {
      try {
        await exec(`${sudo}launchctl unload "${plistPath}"`);
        success('Service daemon stopped');
      } catch {
        // already stopped, ignore
      }
    }
  } else if (PLATFORM === 'win32') {
    try {
      await exec(`sc query routerly 2>nul | findstr RUNNING`);
      await exec(`sc stop routerly`);
      success('Service daemon stopped');
    } catch {
      // not running, ignore
    }
  }
}

/** Stop and remove the Routerly system daemon */
async function removeDaemon(scope) {
  if (SANDBOX) return;
  if (PLATFORM === 'linux') {
    const unit = scope === 'system' ? 'routerly.service' : 'routerly.service';
    const sudo = scope === 'system' ? SUDO : '';
    const ctl  = scope === 'system' ? 'systemctl' : 'systemctl --user';
    await exec(`${sudo}${ctl} stop ${unit} 2>/dev/null`).catch(() => {});
    await exec(`${sudo}${ctl} disable ${unit} 2>/dev/null`).catch(() => {});
    const unitPath = scope === 'system'
      ? `/etc/systemd/system/${unit}`
      : path.join(HOME, `.config/systemd/user/${unit}`);
    await exec(`${sudo}rm -f "${unitPath}"`).catch(() => {});
    await exec(`${sudo}${ctl} daemon-reload 2>/dev/null`).catch(() => {});
  } else if (PLATFORM === 'darwin') {
    const label    = 'ai.routerly.service';
    const plistDir = scope === 'system' ? '/Library/LaunchDaemons' : path.join(HOME, 'Library/LaunchAgents');
    const plistPath = path.join(plistDir, `${label}.plist`);
    const sudo = scope === 'system' ? SUDO : '';
    await exec(`${sudo}launchctl unload -w "${plistPath}" 2>/dev/null`).catch(() => {});
    await exec(`${sudo}rm -f "${plistPath}"`).catch(() => {});
  } else if (PLATFORM === 'win32') {
    await exec(`sc stop routerly 2>nul`).catch(() => {});
    await exec(`sc delete routerly 2>nul`).catch(() => {});
  }
}

// Read existing install scope from APP_DIR symlink/path heuristic
function detectExistingScope() {
  // Check for system-level paths (app dirs + service home dirs)
  const systemPaths = SANDBOX ? [] : [
    '/opt/routerly', 'C:\\Routerly', '/usr/local/lib/routerly',
  ];
  // An existing folder is not enough: it must hold a Routerly install.
  for (const p of systemPaths) {
    if (isRouterlyInstall(p)) return 'system';
  }
  return 'user';
}

const SYSTEM_APP_DIRS = SANDBOX ? [] : ['/opt/routerly', 'C:\\Routerly', '/usr/local/lib/routerly'];

function detectExistingAppDir() {
  const systemPaths = SYSTEM_APP_DIRS;
  for (const p of systemPaths) {
    if (isRouterlyInstall(p)) return p;
  }
  return path.join(HOME, '.routerly', 'app');
}

let installMode = 'fresh'; // 'fresh' | 'update' | 'reinstall' | 'uninstall'

if (isExistingInstall && YES) {
  // Non-interactive upgrade: same as choosing "1 Update" (keeps settings, restarts daemon)
  installMode = 'update';
  info('Existing installation detected: updating (--yes)');
  info('Checking for running service daemon...');
  await stopDaemon(detectExistingScope());
} else if (isExistingInstall) {
  console.log('\n' + c.yellow(c.bold('  Existing installation detected')) + '\n');

  console.log(`  What would you like to do?\n`);
  console.log(`    ${c.bold('1')}  ${c.cyan('Update')}      — download & rebuild latest code, keep all settings`);
  console.log(`    ${c.bold('2')}  ${c.cyan('Reinstall')}   — change components or settings (user data preserved)`);
  console.log(`    ${c.bold('3')}  ${c.cyan('Uninstall')}   — remove Routerly from this machine`);
  console.log(`    ${c.bold('0')}  ${c.cyan('Cancel')}\n`);

  let choice;
  while (true) {
    choice = (await question('  Choose [1]: ')).trim();
    if (choice === '' || choice === '1' || choice === '2' || choice === '3' || choice === '0' || choice.toLowerCase() === 'c') {
      break;
    }
    console.log(c.red(`  ✖ Invalid choice. Please enter 0, 1, 2, or 3.`));
  }

  if (choice === '0' || choice.toLowerCase() === 'c') {
    rl.close(); process.exit(0);
  } else if (choice === '3') {
    installMode = 'uninstall';
  } else if (choice === '2') {
    installMode = 'reinstall';
    warn('User data (accounts, budgets, usage history) will NOT be modified.');
  } else {
    installMode = 'update';
  }

  // Stop running daemon before update/reinstall to avoid file conflicts
  if (installMode === 'update' || installMode === 'reinstall') {
    const detectedScope = detectExistingScope();
    info('Checking for running service daemon...');
    await stopDaemon(detectedScope);
  }

  if (installMode === 'uninstall') {
    const confirm_uninstall = await confirm(
      c.red('This will remove Routerly and all its files. Are you sure?'), false
    );
    if (!confirm_uninstall) { rl.close(); process.exit(0); }

    info('Stopping and removing daemon...');
    const detectedScope = detectExistingScope();
    await removeDaemon(detectedScope);

    const needsSudo = detectedScope === 'system' && PLATFORM !== 'win32';

    // Remove app dir
    const systemAppDirs = SYSTEM_APP_DIRS;
    // Only what the installer put there: foreign files in the folder stay.
    for (const d of systemAppDirs) {
      if (isRouterlyInstall(d)) { await removeInstalled(d, needsSudo); success(`Removed Routerly files from ${d}`); }
    }
    const userAppDir = path.join(HOME, '.routerly', 'app');
    if (fs.existsSync(userAppDir)) { await removeInstalled(userAppDir, false); success(`Removed Routerly files from ${userAppDir}`); }

    // Remove system-scope service home (config/settings written here on system installs)
    // Always use sudo for system paths on POSIX, even if detectExistingScope said 'user'
    if (_systemServiceHome !== cliHome && fs.existsSync(_systemServiceHome)) {
      // Holds accounts and settings the installer did not write as files: never removed without its own answer.
      if (await confirm(`  Also remove all service data at ${c.bold(_systemServiceHome)}? (accounts, settings, history)`, false)) {
        await removeDir(_systemServiceHome, PLATFORM !== 'win32');
        success(`Removed ${_systemServiceHome}`);
      } else info(`Kept ${_systemServiceHome}`);
    }

    // Remove CLI wrapper
    // System-scope bin paths (e.g. /usr/local/bin) require sudo on POSIX
    const binPaths = [
      '/usr/local/bin/routerly',
      path.join(HOME, '.local/bin/routerly'),
      path.join(HOME, 'bin/routerly'),
      // Windows system scope: wrapper installed in System32
      'C:\\Windows\\System32\\routerly.cmd',
      // Windows user scope: wrapper installed in WindowsApps or .routerly\bin
      path.join(HOME, 'AppData', 'Local', 'Microsoft', 'WindowsApps', 'routerly.cmd'),
      'C:\\Routerly\\bin\\routerly.cmd',
      path.join(HOME, '.routerly', 'bin', 'routerly'),
      path.join(HOME, '.routerly', 'bin', 'routerly.cmd'),
    ];
    for (const b of binPaths.filter(b => !SANDBOX || b.startsWith(HOME))) {
      if (fs.existsSync(b)) {
        try {
          fs.unlinkSync(b);
          success(`Removed ${b}`);
        } catch {
          // Likely a permission error — retry with sudo on POSIX
          if (PLATFORM !== 'win32') {
            await exec(`${SUDO}rm -f "${b}"`).catch(() => {});
            if (!fs.existsSync(b)) { success(`Removed ${b}`); }
            else { warn(`Could not remove ${b} — remove it manually with: sudo rm ${b}`); }
          }
        }
      }
    }

    // Remove data dir (ask)
    const removeData = await confirm(
      `  Also remove all user data at ${c.bold(cliHome)}? (accounts, settings, history)`, false
    );
    if (removeData) {
      await removeDir(cliHome, false);
      success(`Removed ${cliHome}`);
    } else {
      // Always remove the install marker (settings.json) even when keeping user
      // data, so a subsequent run of the installer does not detect a stale install.
      const settingsFile = path.join(cliHome, 'config', 'settings.json');
      if (fs.existsSync(settingsFile)) {
        try { fs.unlinkSync(settingsFile); } catch { /* ignore */ }
      }
      info(`User data kept at ${c.dim(cliHome)}`);
    }

    if (!FLAG_NO_TELEMETRY && existingSettings.telemetry?.enabled && existingSettings.telemetry?.installId) {
      await sendPing('uninstall', existingSettings.telemetry.installId);
    }
    console.log('\n' + c.green(c.bold('  Routerly uninstalled successfully.')) + '\n');
    rl.close(); process.exit(0);
  }
}

// For update mode we skip the config wizard and reuse existing settings
// Unreadable/corrupt settings: stop before touching files or services (uninstall is exempt).
if (_found?.problem) die(_found.problem);
const isUpdate = installMode === 'update';

// ════════════════════════════════════════════════════════════════════════════
// PHASE 1: Configuration
// ════════════════════════════════════════════════════════════════════════════
step('1', 'Configuration');

// ── Scope ─────────────────────────────────────────────────────────────────────
let scope;
if (FLAG_SCOPE) {
  if (FLAG_SCOPE !== 'user' && FLAG_SCOPE !== 'system') die(`Invalid --scope "${FLAG_SCOPE}": use "user" or "system"`);
  scope = FLAG_SCOPE;
} else if (YES || isUpdate) {
  scope = detectExistingScope();
} else {
  console.log();
  console.log('  Installation scope:');
  console.log(`    ${c.bold('1')}  ${c.cyan('User')}    — installs in your home directory (no sudo needed)`);
  console.log(`    ${c.bold('2')}  ${c.cyan('System')}  — installs system-wide (requires sudo / admin)`);
  console.log();

  while (true) {
    const choice = (await question('  Choose scope [1]: ')).trim();
    if (choice === '' || choice === '1') {
      scope = 'user';
      break;
    } else if (choice === '2') {
      scope = 'system';
      break;
    }
    console.log(c.red(`  ✖ Invalid choice. Please enter '1' for User or '2' for System.`));
  }
}
if (scope !== 'user' && scope !== 'system') {
  die(`Invalid scope "${scope}". Must be "user" or "system".`);
}
if (SANDBOX && scope !== 'user') die('--sandbox supports only --scope=user.');
success(`Scope: ${c.bold(scope)}`);

// ── Windows admin check ───────────────────────────────────────────────────────
// On Windows, system-scope installation requires elevated privileges but we
// can't use sudo. Check if running as Administrator and fail early if not.
if (scope === 'system' && PLATFORM === 'win32') {
  info('Checking for Administrator privileges...');
  try {
    // This command succeeds only when running as Administrator
    await exec('net session >nul 2>&1', { shell: 'cmd.exe' });
    success('Running with Administrator privileges');
  } catch {
    console.error('\n' + c.red(c.bold('✗ Administrator privileges required')));
    console.error('\n  System-scope installation on Windows requires Administrator rights.');
    console.error('  Please close this window and run PowerShell as Administrator, then try again:\n');
    console.error(c.dim('    1. Right-click PowerShell'));
    console.error(c.dim('    2. Select "Run as Administrator"'));
    console.error(c.dim('    3. Re-run the installation command\n'));
    console.error('  Or install in user scope instead (does not require admin).\n');
    rl.close();
    process.exit(1);
  }
}

// ── sudo prerequisite (POSIX system scope, non-root) ─────────────────────────
if (scope === 'system' && PLATFORM !== 'win32' && SUDO) {
  try { await exec('command -v sudo'); }
  catch {
    die('System-scope installation as a non-root user requires sudo, which was not found.',
        'Install sudo, run the installer as root, or use --scope=user.');
  }
}

// ── Service data directory ───────────────────────────────────────────────────
// The service reads/writes its config here. For system scope this is a shared
// system directory; for user scope it coincides with cliHome.
let serviceHome;
if (scope === 'system') {
  if (PLATFORM === 'win32') {
    serviceHome = path.join('C:\\ProgramData', 'Routerly');
  } else if (PLATFORM === 'darwin') {
    serviceHome = '/Library/Application Support/Routerly';
  } else {
    serviceHome = '/var/lib/routerly';
  }
} else {
  serviceHome = cliHome;
}

// ── Components ────────────────────────────────────────────────────────────────
let installService, installCli, installDashboard;

if (isUpdate) {
  // Reuse the same components as the existing install
  installService   = existingSettings.dashboardEnabled !== undefined || fs.existsSync(
    path.join(detectExistingAppDir(), 'packages', 'service', 'dist', 'index.js')
  );
  installCli       = fs.existsSync(detectExistingAppDir() + (PLATFORM === 'win32' ? '\\packages\\cli\\dist\\index.js' : '/packages/cli/dist/index.js'));
  installDashboard = existingSettings.dashboardEnabled === true;
  info(`Updating with existing config: service=${installService}, cli=${installCli}, dashboard=${installDashboard}`);
} else if (YES) {
  installService   = ENV_INSTALL_SVC  !== '0' && !FLAG_NO_SVC;
  installCli       = ENV_INSTALL_CLI  !== '0' && !FLAG_NO_CLI;
  installDashboard = ENV_INSTALL_DASH !== '0' && !FLAG_NO_DASH;
} else {
  console.log('\n  Which components do you want to install?\n');
  installService   = !FLAG_NO_SVC  && await confirm('  Install the Routerly service (API gateway)?', true);
  installCli       = !FLAG_NO_CLI  && await confirm('  Install the Routerly CLI?', true);
  installDashboard = !FLAG_NO_DASH && installService && await confirm('  Install the web dashboard?', true);
}

if (!installService && !installCli && !installDashboard) {
  die('Nothing to install. Select at least one component.');
}

// ── Remote service URL (when service not installed) ───────────────────────────
let remoteServiceUrl = '';
if (isUpdate) {
  remoteServiceUrl = existingCliConfig.serviceUrl ?? '';
} else if (!installService && installCli) {
  while (true) {
    remoteServiceUrl = await ask(
      'Remote Routerly service URL',
      'http://localhost:3000',
      { hint: 'used by the CLI to reach the service' }
    );
    // Basic URL validation
    try {
      new URL(remoteServiceUrl);
      break;
    } catch {
      warn(`Invalid URL: "${remoteServiceUrl}". Must be a valid URL (e.g., http://localhost:3000).`);
    }
  }
}

// ── Port & URL ────────────────────────────────────────────────────────────────
let port = 3000;
let host = '0.0.0.0';
if (installService) {
  if (isUpdate) {
    port = existingSettings.port ?? 3000;
    host = existingSettings.host ?? '0.0.0.0';
    info(`Keeping existing config: port=${port}, host=${host}`);
  } else {
    while (true) {
      const portStr = FLAG_PORT || await ask('Service port', '3000');
      // Must be a string containing only digits
      if (!/^\d+$/.test(portStr)) {
        warn(`Invalid port: "${portStr}". Must be a number between 1 and 65535.`);
        if (FLAG_PORT) die('Invalid --port flag value.');
        continue;
      }
      port = parseInt(portStr, 10);
      if (port >= 1 && port <= 65535) break;
      warn(`Invalid port: "${portStr}". Must be a number between 1 and 65535.`);
      if (FLAG_PORT) die('Invalid --port flag value.');
    }
    while (true) {
      const hostInput = FLAG_HOST || await ask('Service bind host', '0.0.0.0', { hint: 'use 0.0.0.0 for all interfaces, 127.0.0.1 for localhost only' });
      // Reject if it looks like host:port (contains : followed by digits at the end)
      if (/:\d+$/.test(hostInput)) {
        warn(`Invalid bind host: "${hostInput}". Do not include the port here (port is configured separately).`);
        if (FLAG_HOST) die('Invalid --host flag value.');
        continue;
      }

      // Common valid bind addresses (whitelist)
      const commonHosts = ['0.0.0.0', '127.0.0.1', 'localhost', '::', '::1'];
      if (commonHosts.includes(hostInput)) {
        host = hostInput;
        break;
      }

      // IPv4: 4 octets, each 0-255
      const ipv4Parts = hostInput.split('.');
      if (ipv4Parts.length === 4) {
        const allValid = ipv4Parts.every(part => {
          const num = parseInt(part, 10);
          return /^\d+$/.test(part) && num >= 0 && num <= 255;
        });
        if (allValid) {
          host = hostInput;
          break;
        }
      }

      // IPv6: contains at least 2 colons, only hex digits and colons
      if (hostInput.includes(':')) {
        const colonCount = (hostInput.match(/:/g) || []).length;
        if (colonCount >= 2 && /^[0-9a-f:]+$/i.test(hostInput)) {
          host = hostInput;
          break;
        }
      }

      // Hostname: contains dot, starts with alphanumeric, only alphanumeric/dots/hyphens
      if (hostInput.includes('.') && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(hostInput)) {
        host = hostInput;
        break;
      }

      warn(`Invalid bind host: "${hostInput}". Use an IP address (e.g., 0.0.0.0, 127.0.0.1) or hostname (e.g., localhost).`);
      if (FLAG_HOST) die('Invalid --host flag value.');
    }
  }
}
// Derived automatically from host+port — can be changed later in the dashboard settings
const displayHost = (host === '0.0.0.0' || host === '::') ? 'localhost' : host;
const publicUrl = FLAG_URL || (installService ? (existingSettings.publicUrl ?? `http://${displayHost}:${port}`) : '');

// Validate public URL if provided via flag
if (FLAG_URL) {
  try {
    new URL(FLAG_URL);
  } catch {
    die(`Invalid --public-url flag value: "${FLAG_URL}". Must be a valid URL (e.g., http://example.com:3000).`);
  }
}

// ── Daemon ────────────────────────────────────────────────────────────────────
let setupDaemon = false;
if (installService) {
  if (FLAG_NO_DAEMON) {
    setupDaemon = false;
  } else if (YES || isUpdate) {
    setupDaemon = ENV_DAEMON !== '0';
  } else {
    setupDaemon = await confirm(
      `  Configure Routerly to start automatically at boot?`,
      true
    );
  }
}

// ── Summary ───────────────────────────────────────────────────────────────────
console.log('\n' + c.bold('  Summary:'));
console.log(`    Scope:       ${c.cyan(scope)}`);
console.log(`    Service:     ${installService   ? c.green('yes') : c.dim('no')}`);
if (installService) {
  console.log(`    Port:        ${port}`);
  console.log(`    Public URL:  ${publicUrl}`);
  console.log(`    Dashboard:   ${installDashboard ? c.green('yes') : c.dim('no')}`);
  console.log(`    Auto-start:  ${setupDaemon      ? c.green('yes') : c.dim('no')}`);
}
console.log(`    CLI:         ${installCli ? c.green('yes') : c.dim('no')}`);
if (!installService && remoteServiceUrl) {
  console.log(`    Service URL: ${remoteServiceUrl}`);
}
console.log();

if (!YES && !isUpdate) {
  const go = await confirm('Proceed with installation?', true);
  if (!go) { rl.close(); process.exit(0); }
}

// ════════════════════════════════════════════════════════════════════════════
// PHASE 2: Directories
// ════════════════════════════════════════════════════════════════════════════
step('2', 'Preparing directories');

// Where the app files live
// On Windows, use C:\Routerly instead of C:\Program Files\Routerly to avoid
// permission issues with npm install/build (Program Files has strict ACLs).
const APP_DIR = scope === 'user'
  ? path.join(HOME, '.routerly', 'app')
  : (PLATFORM === 'win32' ? 'C:\\Routerly' : '/opt/routerly');

// Where the bin wrapper lives
const BIN_DIR = scope === 'user'
  ? (PLATFORM === 'win32'
      ? path.join(HOME, 'AppData', 'Local', 'Microsoft', 'WindowsApps')
      : path.join(HOME, '.local', 'bin'))
  : (PLATFORM === 'win32' ? 'C:\\Windows\\System32' : '/usr/local/bin');

// System directories require elevated privileges on Unix.
const needsSudo = scope === 'system' && PLATFORM !== 'win32';

await mkdirP(APP_DIR, needsSudo);
await mkdirP(BIN_DIR, needsSudo);
// Service data dir — may be a system path
await mkdirP(path.join(serviceHome, 'config'), needsSudo);
await mkdirP(path.join(serviceHome, 'data'),   needsSudo);
// CLI data dir — always per-user, no sudo needed
await fsp.mkdir(path.join(cliHome, 'config'), { recursive: true });
await fsp.mkdir(path.join(cliHome, 'data'),   { recursive: true });

success(`App directory:  ${c.dim(APP_DIR)}`);
success(`Bin directory:  ${c.dim(BIN_DIR)}`);
success(`Service data:   ${c.dim(serviceHome)}`);
if (scope === 'system') {
  success(`CLI data:       ${c.dim(cliHome)} ${c.dim('(per-user)')}`);
}

// ════════════════════════════════════════════════════════════════════════════
// PHASE 3: Copy source & install dependencies
// ════════════════════════════════════════════════════════════════════════════
step('3', 'Copying files & installing dependencies');

// Copy source tree to APP_DIR
info(`Copying source from ${c.dim(SOURCE_DIR)} to ${c.dim(APP_DIR)}...`);
// Drop files of the previous version that the new source no longer has
// (stale files can break the build, e.g. on downgrade). Only files listed in the
// previous install's manifest are removed, never anything else in APP_DIR.
const bad = targetProblem(APP_DIR);
if (bad) die(bad);
const sourceFiles = listSourceFiles(SOURCE_DIR);
for (const f of staleFiles(APP_DIR, sourceFiles)) await removeDir(path.join(APP_DIR, f), needsSudo);
await copyDir(SOURCE_DIR, APP_DIR, needsSudo);
success('Source files copied');

// For system installs the directory was created/populated with sudo.
// Transfer ownership to the current user so npm install and build commands
// can run without sudo (and avoid creating root-owned node_modules).
if (needsSudo) {
  const currentUser = os.userInfo().username;
  await runCmd(`${SUDO}chown -R ${currentUser} "${APP_DIR}"`, '/');
}
await fsp.writeFile(path.join(APP_DIR, MANIFEST), sourceFiles.join('\n') + '\n');

// npm install --ignore-scripts
// (skip lifecycle scripts to avoid "husky: not found" error)
// Note: We need devDependencies (TypeScript, etc.) to build packages
info('Installing dependencies...');
await runCmd('npm install --ignore-scripts', APP_DIR);
success('Dependencies installed');

// ── Build packages ─────────────────────────────────────────────────────────
step('4', 'Building packages');

// Always build shared (everything depends on it)
info('Building @routerly/shared...');
await runCmd('npm run build --workspace=packages/shared', APP_DIR);
success('@routerly/shared built');

if (installService) {
  info('Building @routerly/service...');
  await runCmd('npm run build --workspace=packages/service', APP_DIR);
  success('@routerly/service built');
}

if (installDashboard) {
  info('Building @routerly/dashboard...');
  await runCmd('npm run build --workspace=packages/dashboard', APP_DIR);
  success('@routerly/dashboard built');
}

if (installCli) {
  info('Building @routerly/cli...');
  await runCmd('npm run build --workspace=packages/cli', APP_DIR);
  success('@routerly/cli built');
}

// ── Restart service daemon after update (if exists) ─────────────────────────
if (isUpdate && installService) {
  // Check if daemon exists by looking for unit/plist file
  let daemonExists = false;
  if (PLATFORM === 'linux') {
    const systemUnit = '/etc/systemd/system/routerly.service';
    const userUnit = path.join(HOME, '.config/systemd/user/routerly.service');
    daemonExists = fs.existsSync(systemUnit) || fs.existsSync(userUnit);
  } else if (PLATFORM === 'darwin') {
    const systemPlist = '/Library/LaunchDaemons/ai.routerly.service.plist';
    const userPlist = path.join(HOME, 'Library/LaunchAgents/ai.routerly.service.plist');
    daemonExists = fs.existsSync(systemPlist) || fs.existsSync(userPlist);
  } else if (PLATFORM === 'win32') {
    // Just try to restart, Windows service might exist
    daemonExists = true;
  }

  if (daemonExists) {
    info('Restarting service daemon with updated code...');
    await restartDaemon(scope);
  }
}

// ════════════════════════════════════════════════════════════════════════════
// PHASE 5: Generate secret key & write settings
// ════════════════════════════════════════════════════════════════════════════
step('5', 'Writing configuration');

// Write settings.json only on fresh install (don't overwrite existing config)
// Service config lives in serviceHome (may be a system-wide path).
const settingsPath = path.join(serviceHome, 'config', 'settings.json');

// RLY-630: the consent to anonymous metrics is asked and saved here, before the service is started
// (not installed yet on a fresh machine, stopped above on a reinstall). An update never asks. The service
// sends the `install` ping itself at startup.
let wantsMetrics = false;
if (!isUpdate && installService && !FLAG_NO_TELEMETRY && !YES) {
  console.log(c.dim('\n  Help improve Routerly? (completely optional)\n'));
  console.log('  Sends only: event type, version, platform, and a random ID.');
  console.log('  No personal data. No IP stored. Opt out anytime:');
  console.log(c.dim('    routerly telemetry off\n'));
  wantsMetrics = await confirm('  Send anonymous install metrics?', false);
}
const newInstallId = randomBytes(16).toString('hex');
const metricsEnabled = () => success('Anonymous metrics enabled. Thank you!'); // only once saved

if (!fs.existsSync(settingsPath)) {
  let settings = {
    port,
    host,
    dashboardEnabled: installDashboard,
    logLevel: 'info',
    // Only an explicit --public-url / ROUTERLY_PUBLIC_URL is stored: without one, client addresses follow
    // the address used to reach Routerly (ROUT-1282). The derived URL above is only for the summary.
    ...(FLAG_URL ? { publicUrl: FLAG_URL } : {}),
    // pinned installs: 'custom' is not a valid channel (update check 404); follow 'latest' after the pinned install
    channel: INSTALL_PINNED ? 'latest' : INSTALL_CHANNEL,
    // Bounded usage history on a fresh install (ROUT-1005); 366 days keeps yearly spend limits whole.
    usageRetention: { maxAgeDays: 366, maxSizeMb: 500 },
  };
  if (wantsMetrics) settings = withTelemetryConsent(settings, newInstallId);
  try { await writeFileP(settingsPath, JSON.stringify(settings, null, 2), needsSudo, 0o600); }
  catch (e) { die(`Could not write ${settingsPath}: ${e.message}`); }
  success('settings.json written');
  if (wantsMetrics) metricsEnabled();
} else {
  info('Existing settings.json kept (upgrade mode)');
  if (wantsMetrics) {
    // The file is there: only `telemetry` changes, read again and saved under the lock the service takes
    // (one may be running outside the daemon stopped above).
    const cmd = [process.execPath, path.join(APP_DIR, 'scripts', 'set-telemetry.mjs'), settingsPath, newInstallId];
    if (needsSudo && SUDO) cmd.unshift('sudo');
    const saved = spawnSync(cmd[0], cmd.slice(1), { stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf-8' });
    if (saved.status !== 0) warn('Anonymous metrics were not enabled. You can enable them later with: routerly telemetry on');
    else if (saved.stdout.trim() === 'unchanged') info('Anonymous metrics already enabled');
    else metricsEnabled();
  }
}

// ── Persist ROUTERLY_HOME to shell profile (user scope only) ─────────────────
// For system scope the service daemon has ROUTERLY_HOME set in its own unit.
// The CLI resolves its per-user data dir dynamically via its wrapper script,
// so no global env var needs to be exported for system installations.
if (scope === 'user') {
  const envLine = `\n# Routerly\nexport ROUTERLY_HOME="${cliHome}"\n`;
  if (PLATFORM !== 'win32') {
    const profiles = [
      path.join(HOME, '.zshrc'),
      path.join(HOME, '.bashrc'),
      path.join(HOME, '.profile'),
    ];
    const profilePath = profiles.find(p => fs.existsSync(p)) ?? profiles[2];
    const existing = fs.existsSync(profilePath)
      ? await fsp.readFile(profilePath, 'utf-8')
      : '';
    if (!existing.includes('ROUTERLY_HOME')) {
      await fsp.appendFile(profilePath, envLine);
      success(`ROUTERLY_HOME added to ${c.dim(profilePath)}`);
    } else {
      info('ROUTERLY_HOME already in shell profile, skipping');
    }
  } else {
    try {
      await runCmd(`setx ROUTERLY_HOME "${cliHome}"`, APP_DIR);
      success('ROUTERLY_HOME set via setx');
    } catch {
      warn('Could not set ROUTERLY_HOME via setx. Set it manually.');
    }
  }
}

// ── Export serviceHome for the remainder of this process (wizard etc.) ────────
process.env.ROUTERLY_HOME = serviceHome;

// ════════════════════════════════════════════════════════════════════════════
// PHASE 6: Install CLI wrapper
// ════════════════════════════════════════════════════════════════════════════
if (installCli) {
  step('6', 'Installing CLI');

  const cliEntry = path.join(APP_DIR, 'packages', 'cli', 'dist', 'index.js');

  if (PLATFORM === 'win32') {
    // .cmd wrapper for Windows
    // System scope: use %USERPROFILE% so each user gets their own config dir.
    // User scope: hardcode the current user's cliHome.
    const cliHomeExpr = scope === 'system' ? '%USERPROFILE%\\.routerly' : cliHome;
    const binPath = path.join(BIN_DIR, 'routerly.cmd');
    const wrapper = cliWrapper(true, cliHomeExpr, cliEntry);
    await fsp.writeFile(binPath, wrapper);
    success(`CLI wrapper installed at ${c.dim(binPath)}`);
  } else {
    // Shell wrapper for Unix
    // System scope: resolve $HOME at runtime so each user gets their own config.
    // User scope: hardcode the current user's cliHome.
    const cliHomeExpr = scope === 'system' ? '$HOME/.routerly' : cliHome;
    const binPath = path.join(BIN_DIR, 'routerly');
    const wrapper = cliWrapper(false, cliHomeExpr, cliEntry);
    try { await writeFileP(binPath, wrapper, needsSudo, 0o755); }
    catch (e) { die(`Could not write ${binPath}: ${e.message}`); }
    success(`CLI wrapper installed at ${c.dim(binPath)}`);

    // Ensure BIN_DIR is on PATH (add to shell profile if not already there)
    if (!process.env.PATH?.split(':').includes(BIN_DIR)) {
      const pathLine = `\nexport PATH="${BIN_DIR}:$PATH"\n`;
      const profiles = [
        path.join(HOME, '.zshrc'),
        path.join(HOME, '.bashrc'),
        path.join(HOME, '.profile'),
      ];
      const profilePath = profiles.find(p => fs.existsSync(p)) ?? profiles[2];
      const existing    = fs.existsSync(profilePath)
        ? await fsp.readFile(profilePath, 'utf-8')
        : '';
      if (!existing.includes(BIN_DIR)) {
        await fsp.appendFile(profilePath, pathLine);
        info(`Added ${c.dim(BIN_DIR)} to PATH in ${c.dim(profilePath)}`);
      }
    }
  }

  // Remote URL config for CLI-only installs
  if (!installService && remoteServiceUrl) {
    const cliConfigPath = path.join(cliHome, 'config', 'cli.json');
    await fsp.writeFile(
      cliConfigPath,
      JSON.stringify({ serviceUrl: remoteServiceUrl }, null, 2)
    );
    success(`CLI remote URL saved to ${c.dim(cliConfigPath)}`);
  }
}

// ════════════════════════════════════════════════════════════════════════════
// PHASE 7: Daemon / auto-start
// ════════════════════════════════════════════════════════════════════════════
if (installService && setupDaemon) {
  step('7', 'Configuring auto-start daemon');

  const serviceEntry = path.join(APP_DIR, 'packages', 'service', 'dist', 'index.js');
  const nodeExe      = process.execPath;

  if (PLATFORM === 'linux') {
    await setupSystemdService({ scope, serviceEntry, nodeExe, routerlyHome: serviceHome, port });
  } else if (PLATFORM === 'darwin') {
    await setupLaunchdService({ scope, serviceEntry, nodeExe, routerlyHome: serviceHome, port });
  } else if (PLATFORM === 'win32') {
    await setupWindowsService({ serviceEntry, nodeExe, routerlyHome: serviceHome, port });
  } else {
    warn('Auto-start not supported on this platform. Start the service manually with:');
    console.log(`  node ${serviceEntry}`);
  }
}

// ════════════════════════════════════════════════════════════════════════════
// PHASE 8: Post-install setup wizard (optional)
// ════════════════════════════════════════════════════════════════════════════
// Only run the wizard on fresh installs (not reinstall or update)
if (installService && installMode === 'fresh') {
  console.log('\n' + '─'.repeat(60));
  console.log('\n' + c.bold('  Create the first admin user') + '\n');
  console.log(c.dim('  You can always do this later with the `routerly` CLI.\n'));

  const addUser = await confirm('  Create an admin user now?', !YES);
  if (addUser) {
    const baseUrl = `http://localhost:${port}`;
    info('Waiting for service to be ready...');
    const ready = await waitForService(baseUrl + '/health', 15, 1000);
    if (!ready) {
      warn('Service is not responding yet. Start it and run: routerly user add --role admin');
    } else {
      success('Service is up');
      let email = '';
      while (true) {
        email = await ask('  Email', 'admin@localhost');
        // Basic email validation: must contain @ with text before and after
        // Accepts both full domains (user@example.com) and local hostnames (admin@localhost)
        if (email && /^[^\s@]+@[^\s@]+$/.test(email)) break;
        warn('Please enter a valid email address (e.g., admin@localhost or user@example.com).');
      }
      let password = '';
      while (true) {
        password = await askSecret('Password (min 8 characters)');
        if (!password || password.length < 8) {
          warn('Password too short (minimum 8 characters), try again.');
          continue;
        }
        const confirm2 = await askSecret('Confirm password');
        if (password !== confirm2) {
          warn('Passwords do not match, try again.');
          continue;
        }
        break;
      }
      try {
        await createAdminUser({ baseUrl, email, password });
        // Verify the admin was actually created in the right config directory
        const verifyResp = await fetch(`${baseUrl}/api/setup/status`);
        const verifyData = await verifyResp.json();
        if (verifyData.needsSetup) {
          warn('Admin created but the service does not see it (wrong config directory?).');
          warn('The dashboard will prompt you to create an admin on first visit.');
        } else {
          success(`Admin user ${c.bold(email)} created`);
        }
      } catch (err) {
        warn(`Could not create user: ${err.message}`);
        if (err.stderr) {
          console.error(c.dim(err.stderr.trim()));
        }
        warn(`Start the service and run: routerly user add --email "${email}" --role admin`);
      }
    }
  }
}

// ════════════════════════════════════════════════════════════════════════════
// Done
// ════════════════════════════════════════════════════════════════════════════

// Send upgrade ping if the user had previously opted in
if (isUpdate && !FLAG_NO_TELEMETRY && existingSettings.telemetry?.enabled && existingSettings.telemetry?.installId) {
  await sendPing('upgrade', existingSettings.telemetry.installId);
}

console.log('\n' + '─'.repeat(60));
console.log(c.green(c.bold('\n  Routerly installed successfully!\n')));

if (installService) {
  if (setupDaemon && PLATFORM === 'linux' && scope === 'user' && !lingerEnabled) {
    console.log(`  The service runs while you are logged in. To keep it running after logout and start it at boot:`);
    console.log(`    loginctl enable-linger ${os.userInfo().username}`);
  } else if (setupDaemon) {
    console.log(`  The service will start automatically at boot.`);
  } else {
    console.log(c.bold('  To start the service manually:'));
    // In a sandbox this terminal did not read the sandbox profile: without ROUTERLY_HOME the service would use the real folder.
    const start = `node ${path.join(APP_DIR, 'packages', 'service', 'dist', 'index.js')}`;
    if (PLATFORM === 'win32') {
      if (SANDBOX) console.log(`    set ROUTERLY_HOME=${serviceHome}`);
      console.log(`    ${start}`);
    } else if (SANDBOX) {
      console.log(`    ROUTERLY_HOME="${serviceHome}" ${start}`);
    } else {
      console.log(`    source ~/.zshrc   ${c.dim('# or restart your terminal')}`);
      console.log(`    ${start}`);
    }
    console.log();
  }
  console.log(`  Service URL:   ${c.cyan(publicUrl)}`);
  if (installDashboard) {
    console.log(`  Dashboard:     ${c.cyan(publicUrl + '/dashboard/')}`);
  }
  console.log(`  Health check:  ${c.dim('curl ' + publicUrl + '/health')}`);
}

if (installCli) {
  console.log();
  console.log(`  CLI:           ${c.cyan('routerly --help')}  ${c.dim('(restart terminal to use)')}`);
}

console.log('\n' + c.dim('  Docs: https://github.com/Inebrio/Routerly/tree/main/docs') + '\n');

rl.close();
process.exit(0);

// ════════════════════════════════════════════════════════════════════════════
// Helpers
// ════════════════════════════════════════════════════════════════════════════

/** Create a directory, using sudo for system paths on non-Windows. */
async function mkdirP(dir, useSudo = false) {
  if (useSudo) {
    await runCmd(`${SUDO}mkdir -p "${dir}"`, '/');
  } else {
    await fsp.mkdir(dir, { recursive: true });
  }
}

/**
 * Replace a file in one step (temporary file in the same folder, then rename), using sudo for system
 * paths on non-Windows. Throws when it cannot: the target is then as it was.
 */
async function writeFileP(filePath, content, useSudo = false, mode = 0o644) {
  if (!useSudo) return writeFileAtomic(filePath, content, mode);
  let owner = null;
  try { owner = fs.statSync(filePath); } catch { /* new file */ }
  const tmp = path.join(os.tmpdir(), `routerly-${randomBytes(4).toString('hex')}`);
  const staged = `${filePath}.${randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, content, { mode: 0o600 });
  try {
    await exec(`${SUDO}mv "${tmp}" "${staged}"`);
    if (owner) await exec(`${SUDO}chown ${owner.uid}:${owner.gid} "${staged}"`);
    await exec(`${SUDO}chmod ${mode.toString(8)} "${staged}"`);
    await exec(`${SUDO}mv "${staged}" "${filePath}"`);
  } catch (e) {
    await fsp.rm(tmp, { force: true });
    await exec(`${SUDO}rm -f "${staged}"`).catch(() => {});
    throw e;
  }
}

/** Run a shell command, piping output to console. */
async function runCmd(cmd, cwd) {
  try {
    const { stdout, stderr } = await exec(cmd, { cwd });
    if (stdout) process.stdout.write(c.dim(stdout));
    if (stderr) process.stderr.write(c.dim(stderr));
  } catch (err) {
    // Show stdout/stderr from the failed command so the user can see the actual errors
    if (err.stdout) process.stdout.write(err.stdout);
    if (err.stderr) process.stderr.write(err.stderr);
    die(`Command failed: ${cmd}`);
  }
}

/** Remove what the installer put in dir (manifest files, node_modules, dist), then the folders it created if left empty. Foreign folders, even empty, stay. */
async function removeInstalled(dir, useSudo) {
  const paths = uninstallPaths(dir, listSourceFiles(SOURCE_DIR));
  for (const f of paths) {
    const p = path.join(dir, f);
    // The installer hands APP_DIR to the current user; sudo only if that fails.
    await fsp.rm(p, { recursive: true, force: true }).catch(() => removeDir(p, useSudo));
  }
  for (const d of [...installedDirs(paths).map(d => path.join(dir, d)), dir]) {
    const empty = await fsp.readdir(d).then(e => e.length === 0, () => false);
    if (empty) await removeDir(d, useSudo);
  }
}

/** Recursively copy a directory, optionally using sudo for system paths. */
async function copyDir(src, dest, useSudo = false) {
  await mkdirP(dest, useSudo);
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    // Skip heavy dirs that aren't needed in the install target
    if (entry.isDirectory() && SKIP_DIRS.includes(entry.name)) {
      continue;
    }
    const srcPath  = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDir(srcPath, destPath, useSudo);
    } else if (useSudo) {
      await runCmd(`${SUDO}cp "${srcPath}" "${destPath}"`, '/');
    } else {
      await fsp.copyFile(srcPath, destPath);
    }
  }
}

// ── systemd (Linux) ───────────────────────────────────────────────────────────
async function setupSystemdService({ scope, serviceEntry, nodeExe, routerlyHome, port }) {
  const isSystem = scope === 'system';
  const unitName = 'routerly.service';

  const unitContent = [
    '[Unit]',
    'Description=Routerly LLM API Gateway',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${nodeExe} ${serviceEntry}`,
    `Environment=ROUTERLY_HOME=${routerlyHome}`,
    `Environment=NODE_ENV=production`,
    `WorkingDirectory=${path.dirname(serviceEntry)}`,
    'Restart=on-failure',
    'RestartSec=5s',
    '',
    '[Install]',
    `WantedBy=${isSystem ? 'multi-user.target' : 'default.target'}`,
  ].join('\n');

  let unitPath;
  if (isSystem) {
    unitPath = path.join('/etc/systemd/system', unitName);
    // Write to temp file first, then move with sudo
    const tempFile = path.join('/tmp', unitName);
    await fsp.writeFile(tempFile, unitContent);
    info('Installing systemd service (requires sudo)...');
    await runCmd(`${SUDO}mv ${tempFile} ${unitPath}`, '/');
    await runCmd(`${SUDO}systemctl daemon-reload`, '/');
    await runCmd(`${SUDO}systemctl enable --now ${unitName}`, '/');
  } else {
    const systemdUserDir = path.join(HOME, '.config', 'systemd', 'user');
    await fsp.mkdir(systemdUserDir, { recursive: true });
    unitPath = path.join(systemdUserDir, unitName);
    await fsp.writeFile(unitPath, unitContent);
    info('Enabling and starting user systemd service...');
    try {
      await runCmd(`systemctl --user daemon-reload`, '/');
      await runCmd(`systemctl --user enable --now ${unitName}`, '/');
      await enableLinger();
    } catch {
      warn('Could not auto-start via systemctl. Run manually:');
      console.log(`  systemctl --user enable --now ${unitName}`);
    }
  }
  success(`systemd unit written to ${c.dim(unitPath)}`);
}

/** Keep the systemd user manager alive after logout and start it at boot. Failure is non-fatal. */
async function enableLinger() {
  const user = os.userInfo().username;
  if (FLAG_NO_LINGER) {
    warn(`Linger not enabled (--no-linger). The service stops at logout; to change: loginctl enable-linger ${user}`);
    return;
  }
  try {
    await runCmd(`loginctl enable-linger ${user}`, '/');
    lingerEnabled = true;
    success(`Linger enabled for ${user} (service survives logout and starts at boot)`);
  } catch {
    warn(`Could not enable linger. The service stops at logout; run: loginctl enable-linger ${user}`);
  }
}

// ── launchd (macOS) ───────────────────────────────────────────────────────────
async function setupLaunchdService({ scope, serviceEntry, nodeExe, routerlyHome, port }) {
  const isSystem = scope === 'system';
  const label    = 'ai.routerly.service';
  const plistContent = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeExe}</string>
    <string>${serviceEntry}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ROUTERLY_HOME</key>
    <string>${routerlyHome}</string>
    <key>NODE_ENV</key>
    <string>production</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${routerlyHome}/service.log</string>
  <key>StandardErrorPath</key>
  <string>${routerlyHome}/service-error.log</string>
</dict>
</plist>`;

  let plistDir, plistPath;
  if (isSystem) {
    plistDir  = '/Library/LaunchDaemons';
    plistPath = path.join(plistDir, `${label}.plist`);
    // Write to temp file first, then move with sudo
    const tempFile = path.join('/tmp', `${label}.plist`);
    await fsp.writeFile(tempFile, plistContent);
    info('Installing launchd daemon (requires sudo)...');
    await runCmd(`${SUDO}mv ${tempFile} ${plistPath}`, '/');
    await runCmd(`${SUDO}chmod 644 ${plistPath}`, '/');
    try {
      await runCmd(`${SUDO}launchctl load -w "${plistPath}"`, '/');
    } catch {
      warn('Could not load daemon automatically. Run: sudo launchctl load -w ' + plistPath);
    }
  } else {
    plistDir  = path.join(HOME, 'Library', 'LaunchAgents');
    plistPath = path.join(plistDir, `${label}.plist`);
    await fsp.mkdir(plistDir, { recursive: true });
    await fsp.writeFile(plistPath, plistContent);
    info('Loading launchd agent...');
    try {
      await runCmd(`launchctl load -w "${plistPath}"`, '/');
    } catch {
      warn('Could not load agent automatically. Run: launchctl load -w ' + plistPath);
    }
  }
  success(`launchd plist written to ${c.dim(plistPath)}`);
}

// ── Windows SCM ───────────────────────────────────────────────────────────────
async function setupWindowsService({ serviceEntry, nodeExe, routerlyHome, port }) {
  const svcName = 'routerly';
  const binPath = `"${nodeExe}" "${serviceEntry}"`;
  info('Registering Windows Service via sc.exe...');
  try {
    // Try to delete an existing service first (ignore error if not found)
    await exec(`sc.exe delete ${svcName}`).catch(() => {});
    await runCmd(
      `sc.exe create ${svcName} binPath= "${binPath}" start= auto DisplayName= "Routerly LLM Gateway"`,
      '/'
    );
    // Set environment variables via the registry
    const regPath = `HKLM\\SYSTEM\\CurrentControlSet\\Services\\${svcName}`;
    const envLine  = `ROUTERLY_HOME=${routerlyHome}\0NODE_ENV=production\0`;
    await runCmd(`reg add "${regPath}" /v Environment /t REG_MULTI_SZ /d "${envLine}" /f`, '/');
    await runCmd(`sc.exe start ${svcName}`, '/');
    success(`Windows Service "${svcName}" created and started`);
  } catch {
    warn('Could not create Windows Service automatically (may need admin privileges).');
    warn('To start manually, run in an elevated prompt:');
    console.log(`  set ROUTERLY_HOME=${routerlyHome}`);
    console.log(`  node "${serviceEntry}"`);
  }
}

/** Create admin user using the public setup endpoint (no auth required). */
async function createAdminUser({ baseUrl, email, password }) {
  // Use the public /api/setup/first-admin endpoint instead of CLI
  // This endpoint is specifically for initial setup and doesn't require authentication
  const response = await fetch(`${baseUrl}/api/setup/first-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });

  if (!response.ok) {
    const data = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error(data.message || data.error || `HTTP ${response.status}: ${response.statusText}`);
  }
}

/** Poll a URL until it responds 200 or timeout. */
async function waitForService(url, maxAttempts, delayMs) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      await new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.get({
          hostname: parsed.hostname,
          port:     parseInt(parsed.port) || 3000,
          path:     parsed.pathname || '/health',
        }, res => {
          if (res.statusCode === 200) resolve(true);
          else reject(new Error(`Status ${res.statusCode}`));
        });
        req.on('error', reject);
        req.end();
      });
      return true;
    } catch {
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
  return false;
}
