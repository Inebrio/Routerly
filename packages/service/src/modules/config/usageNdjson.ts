import { readFile, writeFile, appendFile, rename, unlink, mkdir, chmod, open, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import lockfile from 'proper-lockfile';
import type { UsageRecord, UsageRetentionConfig } from '@routerly/shared';
import { CONFIG_PATHS } from '../../lib/paths.js';

// Same retry budget as writeConfig()'s lock in loader.ts — this file shares
// the lock with that discipline: append and full-rewrite callers serialize
// through the same proper-lockfile lock on usage.ndjson, so a sweep never
// loses a concurrently-queued append (and vice versa).
export const LOCK_RETRIES = { retries: 10, minTimeout: 50, maxTimeout: 500 };

let tmpCounter = 0;

// In-process FIFO for every operation that takes the usage lock. Without it N
// concurrent requests all poll the file lock and the ones that outlast the
// retry budget reject with ELOCKED; queued here only one waiter at a time
// competes for the file lock (which still guards against other processes).
// ponytail: unbounded in-memory queue; a bounded buffer if usage writes ever stall for long.
let lockQueue: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = lockQueue.then(fn, fn);
  lockQueue = run.catch(() => {});
  return run;
}

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

/**
 * Creates the target file if missing, WITHOUT reading or altering any
 * existing content. proper-lockfile's lock() resolves the target with
 * fs.realpath, which requires the path to already exist — this is the
 * append path's only filesystem touch besides the lock + appendFile itself.
 */
export async function ensureFileExists(filePath: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, '', { flag: 'a', mode: 0o600 });
  // Tighten a file created earlier with the default umask (644).
  await chmod(filePath, 0o600);
}

/**
 * Startup hardening: an existing usage file left at 644 by an older build (or
 * never written since) would trip the permission guard on every CLI command.
 * Tightens to 600 only if the file exists; never creates it (creation stays
 * on first write, see ensureFileExists).
 */
export async function secureUsageFile(filePath: string = CONFIG_PATHS.usage): Promise<void> {
  try {
    const { mode } = await stat(filePath);
    if ((mode & 0o777) === 0o600) return;
    await chmod(filePath, 0o600);
    console.warn(`usage file ${filePath} had mode ${(mode & 0o777).toString(8)}; tightened to 600`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/**
 * Parses a whole NDJSON text. A malformed *trailing* line — the only line a
 * mid-write crash can leave partial, since appends are lock-serialized one
 * write at a time (EC3) — is dropped with a warning instead of failing the
 * read. A malformed line anywhere else is real corruption and throws (do not
 * generalize the trailing-line tolerance to "catch any parse error").
 */
function parseNdjson(raw: string): UsageRecord[] {
  const lines = raw.split('\n').filter((l) => l.trim().length > 0);
  const records: UsageRecord[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    try {
      records.push(JSON.parse(line) as UsageRecord);
    } catch (err) {
      if (i === lines.length - 1) {
        console.warn(`[usage] dropped malformed trailing line in usage.ndjson (likely an interrupted write): ${line.slice(0, 200)}`);
        break;
      }
      throw new Error(`usage.ndjson is corrupted at line ${i + 1}: ${(err as Error).message}`);
    }
  }
  return records;
}

// In-memory mirror of usage.ndjson, refreshed incrementally: each read stats the
// file and parses only the bytes appended since the previous read, so the cost of
// a read no longer grows with the history (ROUT-740). Any rewrite (retention sweep
// = temp file + rename => new inode, or a shrunk file) triggers a full reload.
interface UsageCache {
  path: string;
  ino: number;
  mtimeMs: number;
  /** Bytes of the file already parsed (always ends on a newline boundary). */
  consumed: number;
  records: UsageRecord[];
  /** Epoch ms of each record, parallel to `records`. */
  ts: number[];
}

let cache: UsageCache | null = null;
let refreshing: Promise<void> = Promise.resolve();

// Snapshots handed out by readUsageNdjson -> timestamp index, so a windowed read
// compares numbers instead of re-parsing ISO strings for every record.
const tsIndex = new WeakMap<UsageRecord[], number[]>();

function toMs(r: UsageRecord): number {
  return new Date(r.timestamp).getTime();
}

async function fullReload(filePath: string): Promise<void> {
  const raw = await readFile(filePath, 'utf-8');
  const st = await stat(filePath);
  const records = parseNdjson(raw);
  // Only a newline-terminated file can be extended by byte offset; otherwise
  // (hand-edited / interrupted tail) keep re-reading in full.
  cache = raw.length === 0 || raw.endsWith('\n')
    ? { path: filePath, ino: st.ino, mtimeMs: st.mtimeMs, consumed: Buffer.byteLength(raw, 'utf-8'), records, ts: records.map(toMs) }
    : null;
  if (!cache) tsIndex.set(records, records.map(toMs));
  uncached = records;
}
// Result of the last full reload when the file could not be cached (see above).
let uncached: UsageRecord[] = [];

async function refresh(filePath: string): Promise<void> {
  const st = await stat(filePath);
  const c = cache;
  if (c && c.path === filePath && c.ino === st.ino && st.size >= c.consumed) {
    if (st.size === c.consumed) {
      if (st.mtimeMs === c.mtimeMs) return;
    } else {
      const fh = await open(filePath, 'r');
      let chunk: string;
      try {
        const len = st.size - c.consumed;
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, c.consumed);
        chunk = buf.subarray(0, bytesRead).toString('utf-8');
      } finally {
        await fh.close();
      }
      const lastNl = chunk.lastIndexOf('\n');
      if (lastNl < 0) return; // append in flight: wait for its newline
      const complete = chunk.slice(0, lastNl + 1);
      const added: UsageRecord[] = [];
      let ok = true;
      for (const line of complete.split('\n')) {
        if (!line.trim()) continue;
        try { added.push(JSON.parse(line) as UsageRecord); } catch { ok = false; break; }
      }
      if (ok) {
        for (const r of added) { c.records.push(r); c.ts.push(toMs(r)); }
        c.consumed += Buffer.byteLength(complete, 'utf-8');
        c.mtimeMs = st.mtimeMs;
        return;
      }
      // Malformed line in the delta: let the full parser apply its tolerance rules.
    }
  }
  await fullReload(filePath);
}

/**
 * Returns every usage record, oldest first. Served from the incrementally
 * refreshed in-memory mirror; the returned array is a private copy callers may
 * freely mutate.
 */
export async function readUsageNdjson(): Promise<UsageRecord[]> {
  const filePath = CONFIG_PATHS.usage;
  const run = refreshing.then(() => refresh(filePath));
  refreshing = run.catch(() => {});
  try {
    await run;
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ENOENT') { cache = null; return []; }
    throw err;
  }
  if (!cache) return uncached.slice();
  const snapshot = cache.records.slice();
  tsIndex.set(snapshot, cache.ts); // append-only; usageSince reads only snapshot.length entries
  return snapshot;
}

/**
 * The records of `all` (as returned by readUsageNdjson) with timestamp >= sinceMs.
 * Uses the cached numeric timestamps when `all` came from readUsageNdjson, and
 * parses them otherwise. Makes no ordering assumption (concurrent requests
 * append slightly out of order).
 */
export function usageSince(all: UsageRecord[], sinceMs: number): UsageRecord[] {
  const ts = tsIndex.get(all);
  const out: UsageRecord[] = [];
  for (let i = 0; i < all.length; i++) {
    if ((ts ? ts[i]! : toMs(all[i]!)) >= sinceMs) out.push(all[i]!);
  }
  return out;
}

/**
 * Temp file + rename publish, WITHOUT acquiring the lock itself — callers
 * that already hold the lock (applyUsageRetention's locked read-modify-write)
 * call this directly; writeUsageNdjson (below) wraps it with its own lock for
 * every other caller.
 */
async function publishUsageNdjson(filePath: string, records: UsageRecord[]): Promise<void> {
  const tmpPath = `${filePath}.tmp-${process.pid}-${tmpCounter++}`;
  try {
    const content = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
    await writeFile(tmpPath, content, { encoding: 'utf-8', mode: 0o600 });
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Full atomic rewrite of the usage history — temp file + rename, the same
 * publish pattern writeConfig() uses for every other config key. O(n): only
 * for the occasional full-rewrite callers (the retention
 * sweep), never the per-request append path.
 */
export function writeUsageNdjson(records: UsageRecord[]): Promise<void> {
  return serialized(() => writeUsageNdjsonLocked(records));
}

async function writeUsageNdjsonLocked(records: UsageRecord[]): Promise<void> {
  const filePath = CONFIG_PATHS.usage;
  await ensureFileExists(filePath);
  let release: (() => Promise<void>) | undefined;
  try {
    release = await lockfile.lock(filePath, { retries: LOCK_RETRIES });
    await publishUsageNdjson(filePath, records);
  } finally {
    if (release) await release();
  }
}

/**
 * Appends without ever reading or parsing the file's existing content — the
 * whole point of the NDJSON switch (AC2): each write's cost does not grow
 * with the total history size.
 */
export function appendUsageRecordsNdjson(records: UsageRecord[]): Promise<void> {
  if (records.length === 0) return Promise.resolve();
  return serialized(() => appendUsageRecordsLocked(records));
}

async function appendUsageRecordsLocked(records: UsageRecord[]): Promise<void> {
  const filePath = CONFIG_PATHS.usage;
  await ensureFileExists(filePath);
  const lines = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  let release: (() => Promise<void>) | undefined;
  try {
    release = await lockfile.lock(filePath, { retries: LOCK_RETRIES });
    await appendFile(filePath, lines, 'utf-8');
  } finally {
    if (release) await release();
  }
}

/**
 * Age- and/or size-based retention sweep (AC3). Drops the oldest records
 * first when trimming by size. Runs off the request hot path only (from
 * usageModule's start()/interval) — applying this per-append would
 * reintroduce the O(n)-per-write cost the NDJSON switch removes.
 *
 * The read and the conditional write both happen under ONE lock acquisition
 * (not read-then-separately-lock-to-write): appendUsageRecordsNdjson takes
 * the same lock, so without this an append landing between this function's
 * read and its write would be silently overwritten away by a rewrite based
 * on stale data — the exact race the blueprint calls out for this task.
 *
 * Returns the number of records removed.
 */
export function applyUsageRetention(policy: UsageRetentionConfig): Promise<number> {
  if (!policy.maxAgeDays && !policy.maxSizeMb) return Promise.resolve(0);
  return serialized(() => applyUsageRetentionLocked(policy));
}

async function applyUsageRetentionLocked(policy: UsageRetentionConfig): Promise<number> {
  const filePath = CONFIG_PATHS.usage;
  await ensureFileExists(filePath);
  let release: (() => Promise<void>) | undefined;
  try {
    release = await lockfile.lock(filePath, { retries: LOCK_RETRIES });
    const records = await readUsageNdjson();
    let kept = records;

    if (policy.maxAgeDays) {
      const cutoff = Date.now() - policy.maxAgeDays * 24 * 60 * 60 * 1000;
      kept = kept.filter((r) => new Date(r.timestamp).getTime() >= cutoff);
    }

    if (policy.maxSizeMb) {
      const maxBytes = policy.maxSizeMb * 1024 * 1024;
      // Records are appended in chronological order, so the oldest are at the
      // front — trim from there until the remaining set fits the budget.
      let totalBytes = kept.reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r), 'utf-8') + 1, 0);
      let start = 0;
      while (totalBytes > maxBytes && start < kept.length) {
        totalBytes -= Buffer.byteLength(JSON.stringify(kept[start]!), 'utf-8') + 1;
        start++;
      }
      kept = kept.slice(start);
    }

    const removed = records.length - kept.length;
    if (removed > 0) await publishUsageNdjson(filePath, kept);
    return removed;
  } finally {
    if (release) await release();
  }
}

/**
 * Removes captured prompt/response text (`trace[].content`) from the stored
 * records `shouldStrip` selects, under the same lock as the retention sweep. The
 * rest of the record (metadata, cost, trace entries) is kept. Returns the number of
 * records that lost content.
 */
export function stripStoredTraceContent(shouldStrip: (r: UsageRecord) => boolean): Promise<number> {
  return serialized(async () => {
    const filePath = CONFIG_PATHS.usage;
    await ensureFileExists(filePath);
    let release: (() => Promise<void>) | undefined;
    try {
      release = await lockfile.lock(filePath, { retries: LOCK_RETRIES });
      const records = await readUsageNdjson();
      let changed = 0;
      const next = records.map((r) => {
        if (!r.trace?.some((e) => e.content) || !shouldStrip(r)) return r;
        changed++;
        return { ...r, trace: r.trace.map(({ content: _content, ...e }) => e) };
      });
      if (changed > 0) await publishUsageNdjson(filePath, next);
      return changed;
    } finally {
      if (release) await release();
    }
  });
}
