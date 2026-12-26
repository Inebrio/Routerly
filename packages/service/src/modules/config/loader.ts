import { mkdir, readFile, writeFile, rename, unlink, chmod, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import lockfile from 'proper-lockfile';
import type { ModelConfig, RouterConfig, UserConfig, RoleConfig, Settings, UsageRecord, NotificationInboxItem, ModuleRecord, ProviderConnection, ModelInstance, Profile, ExperimentConfig, SpendGroupConfig, SpendLimitConfig, McpServerConfig, McpGatewayConfig, McpOAuthState, SsoProvider } from '@routerly/shared';
import { CONFIG_PATHS } from '../../lib/paths.js';
import { notifyWrite } from './write-hooks.js';
import { readUsageNdjson, appendUsageRecordsNdjson } from './usageNdjson.js';
import { SECRET_KEYS } from './permission-guard.js';

/** Mirrors audit/logger.ts AuditEntry — defined here to avoid circular import */
export interface AuditEntry {
  id: string;
  timestamp: string;
  userId: string;
  email: string;
  endpoint: string;
  action: string;
  result: 'success' | 'forbidden' | 'error';
  details?: Record<string, unknown>;
}

/** The persisted "already announced" record for the update checker (RA-15). */
export interface UpdateAnnouncement {
  announcedVersion: string;
  currentVersion: string;
  channel: string;
  announcedAt: string;
}

// ─── Default configs ──────────────────────────────────────────────────────────

const DEFAULTS: Record<string, unknown> = {
  settings: {
    port: 3000,
    host: '0.0.0.0',
    dashboardEnabled: true,
    logLevel: 'info',
    channel: 'latest',
    // Written only when settings.json is created (a fresh install), so the
    // history of an existing install is never trimmed by a new default. Explicit,
    // visible and editable in settings.json. Keeps usage.ndjson bounded (ROUT-1005); 366 days so yearly spend limits still see a full year.
    usageRetention: { maxAgeDays: 366, maxSizeMb: 500 },
  } satisfies Settings,
  models: [] as ModelConfig[],
  routers: [] as RouterConfig[],
  users: [] as UserConfig[],
  roles: [] as RoleConfig[],
  // All modules are always active; the file is only kept for compatibility.
  modules: [] as ModuleRecord[],
  profiles: [] as Profile[],
  experiments: [] as ExperimentConfig[],
  spendGroups: [] as SpendGroupConfig[],
  spendLimits: [] as SpendLimitConfig[],
  mcpServers: [] as McpServerConfig[],
  mcpGateways: [] as McpGatewayConfig[],
  mcpOauth: {} as Record<string, McpOAuthState>,
  ssoProviders: [] as SsoProvider[],
  connections: [] as ProviderConnection[],
  instances: [] as ModelInstance[],
  usage: [] as UsageRecord[],
  quotaAlertState: {} as Record<string, string>,
  usageAlertState: {} as Record<string, true>,
  notifications: [] as NotificationInboxItem[],
  audit: [] as AuditEntry[],
  updateAnnouncement: {} as Partial<UpdateAnnouncement>,
};

// ─── File mapping ─────────────────────────────────────────────────────────────

export type StoredValue<K extends keyof StoredTypeMap> = StoredTypeMap[K];

type StoredTypeMap = {
  settings: Settings;
  models: ModelConfig[];
  routers: RouterConfig[];
  users: UserConfig[];
  roles: RoleConfig[];
  modules: ModuleRecord[];
  profiles: Profile[];
  experiments: ExperimentConfig[];
  spendGroups: SpendGroupConfig[];
  spendLimits: SpendLimitConfig[];
  mcpServers: McpServerConfig[];
  mcpGateways: McpGatewayConfig[];
  mcpOauth: Record<string, McpOAuthState>;
  ssoProviders: SsoProvider[];
  connections: ProviderConnection[];
  instances: ModelInstance[];
  usage: UsageRecord[];
  /** Router id → last UTC hour for which the quota consumption alert was notified (ROUT-1062). */
  quotaAlertState: Record<string, string>;
  /** `routerId:alert` → true while a consumption alert is over and already notified (ROUT-1138, ROUT-1056). */
  usageAlertState: Record<string, true>;
  notifications: NotificationInboxItem[];
  audit: AuditEntry[];
  updateAnnouncement: Partial<UpdateAnnouncement>;
};

// ─── Loader ───────────────────────────────────────────────────────────────────

/**
 * Ensures the config directory structure exists.
 */
export async function initConfigDirs(): Promise<void> {
  await mkdir(CONFIG_PATHS.config, { recursive: true });
  await mkdir(CONFIG_PATHS.data, { recursive: true });
}

/**
 * Reads a config file, creating it with defaults if it doesn't exist.
 *
 * A transient-empty read (another process mid-write under the old, non-atomic
 * writeConfig) MUST NOT persist anything: doing so clobbered a populated file
 * with `[]` and wiped routers.json. Writes are now atomic (temp + rename), but
 * we also defend the read: an existing-but-empty file is re-read a couple of
 * times to ride out any racing write, and if still empty we return the default
 * IN MEMORY only — never writing it back. Only ENOENT (file truly missing,
 * genuine first run) creates the file with defaults.
 */
export async function readConfig<K extends keyof StoredTypeMap>(
  key: K,
): Promise<StoredTypeMap[K]> {
  // Usage history lives in append-only NDJSON (RTR-06), not a JSON array file —
  // delegate to its own reader instead of the generic read-modify-write path below.
  if (key === 'usage') {
    return (await readUsageNdjson()) as StoredTypeMap[K];
  }
  const value = await readStored(key);
  if (value !== null) return value;
  // Genuine first run — file truly missing. Create it with defaults.
  // Seeding is not a change: no write listener runs (ROUT-1068). It takes neither
  // the queue nor the lock, so a read made by the holder of either cannot wait on itself.
  await seedIfMissing(key, CONFIG_PATHS[key]);
  // Read back: another writer may have created or filled the file first.
  return (await readStored(key)) ?? (DEFAULTS[key] as StoredTypeMap[K]);
}

/**
 * Reads and parses a config file without creating it. Returns `null` when the
 * file does not exist; an empty file yields the default in memory. Callers that
 * hold the file lock use this: it never writes, so it can never re-enter the queue.
 */
async function readStored<K extends keyof StoredTypeMap>(key: K): Promise<StoredTypeMap[K] | null> {
  const filePath = CONFIG_PATHS[key];
  try {
    let raw = await readFile(filePath, 'utf-8');
    let trimmed = raw.trim();
    // Existing-but-empty: could be a transient truncation from a concurrent
    // writer. Re-read a couple of times before trusting the emptiness.
    for (let attempt = 0; !trimmed && attempt < 2; attempt++) {
      await delay(10);
      raw = await readFile(filePath, 'utf-8');
      trimmed = raw.trim();
    }
    if (!trimmed) {
      // Still empty after retries — return the default in memory; do NOT write
      // it back (that is exactly how a transient empty read wiped real data).
      return DEFAULTS[key] as StoredTypeMap[K];
    }
    return JSON.parse(trimmed) as StoredTypeMap[K];
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ENOENT') return null;
    throw err;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * In-process FIFO per file, taken before the file lock. Many concurrent writers
 * of one file in this process queue here instead of all retrying the lock file,
 * so a burst of saves cannot exhaust the lock's retries (ELOCKED). Cross-process
 * exclusion is still the lock itself. A failed task does not block the queue.
 */
const fileQueues = new Map<string, Promise<void>>();

function serialized<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const previous = fileQueues.get(filePath) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.then(() => undefined, () => undefined);
  fileQueues.set(filePath, settled);
  void settled.then(() => {
    if (fileQueues.get(filePath) === settled) fileQueues.delete(filePath);
  });
  return run;
}

/**
 * Creates the file with its default when it does not exist (the lock needs the file).
 * The create is exclusive (`wx`): it never overwrites, so it needs no queue or lock.
 */
async function seedIfMissing<K extends keyof StoredTypeMap>(key: K, filePath: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  try {
    // Seed with the correct empty default, not '{}', so a crash between here
    // and the rename never leaves a type-wrong placeholder on disk. Every
    // config-tier file, not just SECRET_KEYS, is seeded 0600: the umask
    // default (typically 0644) is what permission-guard flags as unsafe, and
    // the "preserve existing mode" logic below would otherwise perpetuate
    // that loose default forever from this very first write.
    await writeFile(filePath, JSON.stringify(DEFAULTS[key], null, 2), { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  } catch (err) {
    if (!(isNodeError(err) && err.code === 'EEXIST')) throw err;
  }
}

/** Mode of the published file: secret tier always 0600, general tier keeps what is on disk. */
async function publishMode(key: keyof StoredTypeMap, filePath: string): Promise<number | undefined> {
  if ((SECRET_KEYS as readonly string[]).includes(key)) return 0o600;
  try {
    return (await stat(filePath)).mode & 0o777;
  } catch {
    // File doesn't exist yet — no mode to preserve, use the default.
    return undefined;
  }
}

// Monotonic temp-file suffix counter — pid + counter uniquely names each temp
// without Date.now/Math.random, so concurrent writers never collide.
let tmpCounter = 0;

/**
 * Writes a config file atomically using a lock.
 *
 * The write is atomic: data goes to a sibling temp file which is then renamed
 * over the target. rename() is atomic on POSIX, so a concurrent reader always
 * sees either the complete old file or the complete new one — never the empty,
 * truncated window that a direct writeFile() opens (and that wiped routers.json).
 *
 * It replaces the whole file with what the caller holds: from a copy read earlier that
 * loses every save made in between. It is for startup migrations only, whatever the key;
 * any change made while the server runs uses `updateConfig`
 * (guard: `runtime-writers.test.ts`).
 */
export async function writeConfig<K extends keyof StoredTypeMap>(
  key: K,
  data: StoredTypeMap[K],
): Promise<void> {
  await persistConfig(key, data);
  await notifyWrite(key);
}

/** The atomic write itself, without telling the write listeners. */
async function persistConfig<K extends keyof StoredTypeMap>(
  key: K,
  data: StoredTypeMap[K],
): Promise<void> {
  // Usage history is append-only NDJSON and is never rewritten from the mirror:
  // the mirror holds no captured text, so a full write from it would destroy
  // that text. Rewrites go through rewriteUsageRecords / applyUsageRetention.
  if (key === 'usage') {
    throw new Error(`writeConfig does not support 'usage' — use rewriteUsageRecords (usageNdjson.ts)`);
  }
  const filePath = CONFIG_PATHS[key];
  await serialized(filePath, async () => {
    await seedIfMissing(key, filePath);
    const tmpPath = `${filePath}.tmp-${process.pid}-${tmpCounter++}`;
    let release: (() => Promise<void>) | undefined;
    try {
      // Budget bumped (5→10 retries, capped 500ms backoff) so transient lock
      // contention on any config key rides out instead of throwing a dropped
      // write; kept modest so a real deadlock still surfaces. Same-process
      // writers wait in the queue above, so the retries only cover other processes.
      release = await lockfile.lock(filePath, {
        retries: { retries: 10, minTimeout: 50, maxTimeout: 500 },
      });
      // Atomic publish: full content to temp, then rename over the target.
      // Secret-tier files are always 0600; general-tier files keep the mode the
      // target already has (see publishMode).
      const mode = await publishMode(key, filePath);
      const writeOptions: { encoding: 'utf-8'; mode?: number } = { encoding: 'utf-8' };
      if (mode !== undefined) writeOptions.mode = mode;
      await writeFile(tmpPath, JSON.stringify(data, null, 2), writeOptions);
      await rename(tmpPath, filePath);
    } catch (err) {
      // Best-effort cleanup of the temp file on failure (rename never ran).
      await unlink(tmpPath).catch(() => {});
      throw err;
    } finally {
      if (release) await release();
    }
  });
}

/**
 * Thrown from an `updateConfig` mutator to abort the read-mutate-write cycle
 * without persisting anything, while still carrying the HTTP status/body an
 * API route should reply with. The lock is released (via the same
 * try/finally as any other failure) before this propagates to the caller.
 */
export class ConfigUpdateAbort extends Error {
  constructor(public readonly status: number, public readonly body: unknown) {
    super(`config update aborted (status ${status})`);
  }
}

/**
 * Atomically reads, mutates and writes back one config file. The read happens
 * under the same lock the write uses, and same-process callers of one file are
 * queued (see `serialized`), so no caller mutates a copy that another write has
 * already replaced — this is the only supported way to change routers.json,
 * experiments.json and the other runtime files.
 *
 * `mutate` receives the freshest possible read (taken after the lock is
 * held, so no other writer can interleave) and returns the value to persist.
 * Returning the exact same reference it was given is a no-op: signals
 * "nothing changed" and skips the write entirely.
 *
 * Retries are bumped from writeConfig's 10/50-500ms: the critical section is
 * the read+validate+write, so a wider margin avoids ELOCKED failures from other
 * processes under load.
 */
export async function updateConfig<K extends keyof StoredTypeMap>(
  key: K,
  mutate: (current: StoredTypeMap[K]) => StoredTypeMap[K] | Promise<StoredTypeMap[K]>,
  {
    onFailure,
    replaceInvalidJson = false,
  }: {
    /** Runs when the mutator or the write fails, while the lock is still held: undo what the mutator saved elsewhere. */
    onFailure?: () => Promise<void>;
    /** A file that is not JSON reads as its default, so the mutator replaces it. Only for records that can be rebuilt. */
    replaceInvalidJson?: boolean;
  } = {},
): Promise<StoredTypeMap[K]> {
  if (key === 'usage') {
    throw new Error(`updateConfig does not support 'usage' — it is append-only NDJSON, see appendUsageRecords`);
  }
  const filePath = CONFIG_PATHS[key];
  const outcome = await serialized(filePath, async (): Promise<{ next: StoredTypeMap[K]; written: boolean }> => {
    await seedIfMissing(key, filePath);
    const tmpPath = `${filePath}.tmp-${process.pid}-${tmpCounter++}`;
    let release: (() => Promise<void>) | undefined;
    try {
      release = await lockfile.lock(filePath, {
        retries: { retries: 20, minTimeout: 50, maxTimeout: 1000 },
      });
      // A file that vanished since seeding reads as its default in memory, never written back by a read.
      const stored = await readStored(key).catch((err: unknown) => {
        if (replaceInvalidJson && err instanceof SyntaxError) return null;
        throw err;
      });
      const current = stored ?? (DEFAULTS[key] as StoredTypeMap[K]);
      const next = await mutate(current);
      if (next === current) return { next, written: false }; // no-op: nothing to publish
      const mode = await publishMode(key, filePath);
      const writeOptions: { encoding: 'utf-8'; mode?: number } = { encoding: 'utf-8' };
      if (mode !== undefined) writeOptions.mode = mode;
      await writeFile(tmpPath, JSON.stringify(next, null, 2), writeOptions);
      await rename(tmpPath, filePath);
      return { next, written: true };
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      // A failed undo must not hide the error that caused it.
      await onFailure?.().catch(() => {});
      throw err;
    } finally {
      if (release) await release();
    }
  });
  if (outcome.written) await notifyWrite(key);
  return outcome.next;
}

/**
 * Appends a single usage record without locking the whole file for long.
 */
export async function appendUsageRecord(record: UsageRecord): Promise<void> {
  await appendUsageRecords([record]);
}

/**
 * Same, for records that finish together. Appends without reading or parsing
 * any existing content (RTR-06/AC2) — cost does not grow as the history grows.
 */
export async function appendUsageRecords(records: UsageRecord[]): Promise<void> {
  if (process.env['ROUTERLY_SKIP_TRACKING']) return; // ponytail: env guard, skips write in e2e/test runs
  if (records.length === 0) return;
  // Usage accounting must never fail a request or crash the process: several
  // callers fire trackUsage without awaiting it, so a rejection here would be unhandled.
  try {
    await appendUsageRecordsNdjson(records);
  } catch (err) {
    console.error(`[usage] failed to write ${records.length} usage record(s): ${(err as Error).message}`);
  }
}

/**
 * Reads the signing secret from the config directory, generating one if it
 * does not exist yet. The file is created with mode 0600 (owner read/write only).
 */
export async function getOrCreateSecret(): Promise<string> {
  const filePath = CONFIG_PATHS.secret;
  await mkdir(CONFIG_PATHS.config, { recursive: true });
  try {
    return (await readFile(filePath, 'utf-8')).trim();
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ENOENT') {
      const secret = randomBytes(32).toString('hex');
      await writeFile(filePath, secret, { encoding: 'utf-8', mode: 0o600 });
      await chmod(filePath, 0o600);
      return secret;
    }
    throw err;
  }
}

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

/**
 * Listening port: ROUTERLY_PORT overrides `port` from settings.json (documented
 * in docs/reference/environment-variables.md). An invalid value is ignored.
 * Never persisted: the override applies at runtime only.
 */
export function effectivePort(settings: { port: number }): number {
  const n = Number(process.env['ROUTERLY_PORT']);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : settings.port;
}
