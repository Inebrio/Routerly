import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { access, chmod, constants, mkdir, readFile, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import lockfile from 'proper-lockfile';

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

/** The account file cannot be read or saved. The file is left as it was. */
export class CliConfigError extends Error {
  override name = 'CliConfigError';
}

const emptyConfig = (): CliConfig => ({ accounts: [], currentAlias: null });

async function ensureDir(): Promise<void> {
  await mkdir(CLI_DIR, { recursive: true });
}

/** The stored accounts. Missing or empty file = none; anything else that cannot be read throws. */
async function readStored(): Promise<CliConfig> {
  let raw: string;
  try {
    raw = await readFile(CLI_CONFIG_PATH, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyConfig();
    throw err;
  }
  if (!raw.trim()) return emptyConfig();
  let cfg: Partial<CliConfig> | null = null;
  // The parser's own message quotes the file, which holds tokens: it is never shown.
  try { cfg = JSON.parse(raw) as Partial<CliConfig> | null; } catch { /* reported below */ }
  if (!Array.isArray(cfg?.accounts)) {
    throw new CliConfigError(`${CLI_CONFIG_PATH} is not a valid account file. Fix or remove it. Nothing was changed.`);
  }
  return cfg as CliConfig;
}

/** For display and lookups: a file that cannot be read shows no accounts. Writers never start from here. */
async function readCliConfig(): Promise<CliConfig> {
  await ensureDir();
  try {
    return await readStored();
  } catch {
    return emptyConfig();
  }
}

/** Where «no account» would mislead: throws a CliConfigError naming the file that cannot be read. */
export async function assertAccountFile(): Promise<void> {
  await readStored();
}

/** Full content to a new 0600 file next to the target, then rename: never a half file. */
async function publish(config: CliConfig): Promise<void> {
  // A linked account file stays a link, also when the link points to a file not there yet.
  const dest = await realpath(CLI_CONFIG_PATH).catch(() =>
    readlink(CLI_CONFIG_PATH).then(target => resolve(dirname(CLI_CONFIG_PATH), target), () => CLI_CONFIG_PATH));
  const temp = `${dest}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(config, null, 2), { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, dest);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}

// The waits add up to more than `stale`, so the lock of a killed process is taken over instead of failing.
const LOCK = { realpath: false, stale: 10_000, retries: { retries: 60, minTimeout: 50, maxTimeout: 250 } };

/**
 * The one writer of the account file: reads it under the lock, applies `mutate` and publishes the result.
 * Returning the same object writes nothing.
 */
async function updateCliConfig(mutate: (current: CliConfig) => CliConfig): Promise<void> {
  let release: (() => Promise<void>) | undefined;
  try {
    await ensureDir();
    // proper-lockfile retries every error: a folder that cannot be written has to fail here, at once.
    await access(CLI_DIR, constants.W_OK);
    release = await lockfile.lock(CLI_CONFIG_PATH, LOCK);
    const current = await readStored();
    const next = mutate(current);
    if (next !== current) await publish(next);
  } catch (err) {
    if (err instanceof CliConfigError) throw err;
    throw new CliConfigError(`Cannot save ${CLI_CONFIG_PATH} (${(err as Error).message}). Nothing was changed.`);
  } finally {
    await release?.().catch(() => {});
  }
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

/**
 * Saves an account and returns the alias it was saved under. An entry with the same alias is replaced,
 * unless `keepExisting`: then another account keeps its alias and this one gets `-2`, `-3`, ...
 * The first account saved becomes the active one.
 */
export async function saveAccount(entry: AccountEntry, opts: { keepExisting?: boolean } = {}): Promise<string> {
  let alias = entry.alias;
  await updateCliConfig(cfg => {
    const isOther = (a: AccountEntry) => a.alias === alias && (a.email !== entry.email || a.serverUrl !== entry.serverUrl);
    if (opts.keepExisting) for (let n = 2; cfg.accounts.some(isOther); n++) alias = `${entry.alias}-${n}`;
    const saved = { ...entry, alias };
    const known = cfg.accounts.some(a => a.alias === alias);
    return {
      accounts: known ? cfg.accounts.map(a => (a.alias === alias ? saved : a)) : [...cfg.accounts, saved],
      currentAlias: cfg.currentAlias || alias,
    };
  });
  return alias;
}

/**
 * Writes the account file back as it is, so that a save which would fail (read-only folder, full disk)
 * fails here. A refresh token works once: it is spent only after this.
 */
export async function assertSavable(): Promise<void> {
  await updateCliConfig(cfg => ({ ...cfg }));
}

/**
 * Stores the session obtained with `usedRefreshToken` on the account that still holds it, whatever its alias.
 * Returns false, writing nothing, when that account was removed or signed in again meanwhile.
 */
export async function applyRefresh(
  usedRefreshToken: string,
  session: Pick<AccountEntry, 'token' | 'expiresAt' | 'refreshToken'>,
): Promise<boolean> {
  let saved = false;
  await updateCliConfig(cfg => {
    saved = cfg.accounts.some(a => a.refreshToken === usedRefreshToken);
    if (!saved) return cfg;
    return { ...cfg, accounts: cfg.accounts.map(a => (a.refreshToken === usedRefreshToken ? { ...a, ...session } : a)) };
  });
  return saved;
}

/**
 * After a refused refresh: the session another `routerly` process saved for this account, or null.
 * A refresh token works once, so of two commands refreshing together one is refused.
 */
export async function newerSession(account: AccountEntry): Promise<AccountEntry | null> {
  // The winner may not have saved yet: look twice.
  for (const wait of [0, 500]) {
    await sleep(wait);
    const found = (await listAccounts()).find(a =>
      a.alias === account.alias && a.email === account.email && a.serverUrl === account.serverUrl);
    if (!found) return null;
    if (found.token !== account.token) return found;
  }
  return null;
}

export async function removeAccount(alias: string): Promise<boolean> {
  let removed = false;
  await updateCliConfig(cfg => {
    const accounts = cfg.accounts.filter(a => a.alias !== alias);
    removed = accounts.length !== cfg.accounts.length;
    if (!removed) return cfg;
    return { accounts, currentAlias: cfg.currentAlias === alias ? accounts[0]?.alias ?? null : cfg.currentAlias };
  });
  return removed;
}

export async function renameAccount(oldAlias: string, newAlias: string): Promise<'not_found' | 'conflict' | 'ok'> {
  let result: 'not_found' | 'conflict' | 'ok' = 'ok';
  await updateCliConfig(cfg => {
    if (!cfg.accounts.some(a => a.alias === oldAlias)) result = 'not_found';
    else if (cfg.accounts.some(a => a.alias === newAlias)) result = 'conflict';
    if (result !== 'ok') return cfg;
    return {
      accounts: cfg.accounts.map(a => (a.alias === oldAlias ? { ...a, alias: newAlias } : a)),
      currentAlias: cfg.currentAlias === oldAlias ? newAlias : cfg.currentAlias,
    };
  });
  return result;
}

export async function switchAccount(alias: string): Promise<boolean> {
  let found = false;
  await updateCliConfig(cfg => {
    found = cfg.accounts.some(a => a.alias === alias);
    return found && cfg.currentAlias !== alias ? { ...cfg, currentAlias: alias } : cfg;
  });
  return found;
}

/** Returns the active account or exits with a helpful message. */
export async function requireAccount(): Promise<AccountEntry> {
  const account = await getCurrentAccount();
  if (!account) {
    await assertAccountFile();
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
