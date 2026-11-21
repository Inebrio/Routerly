import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

// ─── CLI config lives in the user's home dir, independent of the service ─────
// Multiple users on the same machine each have their own config.
// The service config lives elsewhere (e.g. /etc/routerly or ~/.routerly).
// Base honors ROUTERLY_HOME so the CLI and service share the same configurable
// home; when ROUTERLY_HOME is unset it falls back to ~/.routerly (unchanged).

const HOME = process.env.ROUTERLY_HOME ?? join(homedir(), '.routerly');
/** Effective CLI home and whether it comes from the ROUTERLY_HOME override (ROUT-761). */
export function getHomeInfo(): { home: string; overridden: boolean } {
  return { home: HOME, overridden: process.env.ROUTERLY_HOME !== undefined };
}
const CLI_DIR = join(HOME, 'cli');
const CLI_CONFIG_PATH = join(CLI_DIR, 'config.json');
const CLI_INSTALL_CONFIG_PATH = join(HOME, 'config', 'cli.json');

export interface AccountEntry {
  /** Friendly alias chosen at login, e.g. "home", "work" */
  alias: string;
  /** Base URL of the Routerly service, e.g. http://localhost:3000 */
  serverUrl: string;
  /** Email used to log in */
  email: string;
  /** Short-lived access token (JWT, ~1h) returned by POST /api/auth/login */
  token: string;
  /** Token expiry timestamp (ms since epoch) */
  expiresAt: number;
  /** Role of the user at login time */
  role?: string;
  /** Permanent refresh token — used to obtain new access tokens silently */
  refreshToken?: string;
}

export interface CliConfig {
  accounts: AccountEntry[];
  /** Alias of the currently active account */
  currentAlias: string | null;
}

async function ensureDir(): Promise<void> {
  await mkdir(CLI_DIR, { recursive: true });
}

async function readCliConfig(): Promise<CliConfig> {
  await ensureDir();
  try {
    const raw = await readFile(CLI_CONFIG_PATH, 'utf-8');
    return JSON.parse(raw) as CliConfig;
  } catch {
    return { accounts: [], currentAlias: null };
  }
}

async function writeCliConfig(config: CliConfig): Promise<void> {
  await ensureDir();
  await writeFile(CLI_CONFIG_PATH, JSON.stringify(config, null, 2), { encoding: 'utf-8', mode: 0o600 });
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Returns the service URL written by the installer, or null if not set. */
export async function getDefaultServiceUrl(): Promise<string | null> {
  try {
    const raw = await readFile(CLI_INSTALL_CONFIG_PATH, 'utf-8');
    const cfg = JSON.parse(raw) as { serviceUrl?: string };
    return cfg.serviceUrl ?? null;
  } catch {
    return null;
  }
}

export async function listAccounts(): Promise<AccountEntry[]> {
  const cfg = await readCliConfig();
  return cfg.accounts;
}

export async function getCurrentAccount(): Promise<AccountEntry | null> {
  const cfg = await readCliConfig();
  if (!cfg.currentAlias) return null;
  return cfg.accounts.find(a => a.alias === cfg.currentAlias) ?? null;
}

export async function getAccount(alias: string): Promise<AccountEntry | null> {
  const cfg = await readCliConfig();
  return cfg.accounts.find(a => a.alias === alias) ?? null;
}

export async function saveAccount(entry: AccountEntry): Promise<void> {
  const cfg = await readCliConfig();
  const idx = cfg.accounts.findIndex(a => a.alias === entry.alias);
  if (idx >= 0) {
    cfg.accounts[idx] = entry;
  } else {
    cfg.accounts.push(entry);
  }
  // Automatically activate if it's the first account, or replace current alias's entry
  if (!cfg.currentAlias || cfg.currentAlias === entry.alias) {
    cfg.currentAlias = entry.alias;
  }
  await writeCliConfig(cfg);
}

export async function removeAccount(alias: string): Promise<boolean> {
  const cfg = await readCliConfig();
  const before = cfg.accounts.length;
  cfg.accounts = cfg.accounts.filter(a => a.alias !== alias);
  if (cfg.accounts.length === before) return false;
  if (cfg.currentAlias === alias) {
    cfg.currentAlias = cfg.accounts[0]?.alias ?? null;
  }
  await writeCliConfig(cfg);
  return true;
}

export async function renameAccount(oldAlias: string, newAlias: string): Promise<'not_found' | 'conflict' | 'ok'> {
  const cfg = await readCliConfig();
  if (!cfg.accounts.find(a => a.alias === oldAlias)) return 'not_found';
  if (cfg.accounts.find(a => a.alias === newAlias)) return 'conflict';
  for (const acc of cfg.accounts) {
    if (acc.alias === oldAlias) acc.alias = newAlias;
  }
  if (cfg.currentAlias === oldAlias) cfg.currentAlias = newAlias;
  await writeCliConfig(cfg);
  return 'ok';
}

export async function switchAccount(alias: string): Promise<boolean> {
  const cfg = await readCliConfig();
  if (!cfg.accounts.find(a => a.alias === alias)) return false;
  cfg.currentAlias = alias;
  await writeCliConfig(cfg);
  return true;
}

/** Returns the active account or exits with a helpful message. */
export async function requireAccount(): Promise<AccountEntry> {
  const account = await getCurrentAccount();
  if (!account) {
    console.error('Not logged in. Run: routerly auth login');
    process.exit(1);
  }
  // If token is expired and there is no refresh token, fail immediately
  if (account.expiresAt < Date.now() && !account.refreshToken) {
    console.error(`Session for "${account.alias}" has expired. Run: routerly auth login`);
    process.exit(1);
  }
  return account;
}
