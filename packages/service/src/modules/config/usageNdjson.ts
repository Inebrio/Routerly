import { appendFile, rename, unlink, mkdir, chmod, open, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import lockfile from 'proper-lockfile';
import type { UsageFileStats, UsageRecord, UsageRetentionConfig } from '@routerly/shared';
import { CONFIG_PATHS } from '../../lib/paths.js';

// Same retry budget as writeConfig()'s lock in loader.ts — this file shares
// the lock with that discipline: append and rewrite callers serialize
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

// ─── Reading: the file is streamed, never loaded whole ────────────────────────
//
// usage.ndjson grows without bound and can pass V8's maximum string length
// (~512 MB). Nothing below reads the file as one string: lines are cut from
// fixed-size chunks, and the in-memory mirror keeps every record WITHOUT its
// captured prompt/response text (`trace[].content`), which is read from disk
// only when one record is opened (ROUT-1005). The mirror is what every reader
// of `readConfig('usage')` gets.

const CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;
const NEWLINE_BYTE = Buffer.from('\n');

/**
 * Calls `onLine` for every newline-terminated line in the byte range [from, to),
 * in order, with the line's byte offset and its length including the newline.
 * Memory is one chunk plus the longest line. Returns the offset just after the
 * last newline, and the unterminated tail if there is one (an append in flight,
 * or a line a crash left incomplete).
 */
export async function scanLines(
  filePath: string,
  from: number,
  to: number,
  onLine: (line: Buffer, offset: number, length: number) => void | Promise<void>,
): Promise<{ end: number; tail: Buffer | null }> {
  if (to <= from) return { end: from, tail: null };
  const fh = await open(filePath, 'r');
  try {
    let pos = from;
    let carry = Buffer.alloc(0);
    let carryStart = from; // file offset of carry[0]
    while (pos < to) {
      const want = Math.min(CHUNK_BYTES, to - pos);
      const buf = Buffer.alloc(want);
      const { bytesRead } = await fh.read(buf, 0, want, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      let start = 0;
      let nl = data.indexOf(NEWLINE, start);
      while (nl >= 0) {
        await onLine(data.subarray(start, nl), carryStart + start, nl - start + 1);
        start = nl + 1;
        nl = data.indexOf(NEWLINE, start);
      }
      carry = Buffer.from(data.subarray(start)); // a copy, so the chunk can be released
      carryStart += start;
    }
    return { end: carryStart, tail: carry.length ? carry : null };
  } finally {
    await fh.close();
  }
}

interface UsageCache {
  path: string;
  ino: number;
  mtimeMs: number;
  /** Bytes already in the mirror: always ends just after a newline. */
  consumed: number;
  /** Every record, without captured text, oldest first. */
  records: UsageRecord[];
  /** Epoch ms of each record, parallel to `records`. */
  ts: number[];
  /** Byte offset of each record's line, parallel to `records`. */
  offsets: number[];
  /** Bytes of each record's line including its newline, parallel to `records`. */
  lengths: number[];
}

let cache: UsageCache | null = null;
let refreshing: Promise<void> = Promise.resolve();

// Snapshots handed out by readUsageNdjson -> timestamp index, so a windowed read
// compares numbers instead of re-parsing ISO strings for every record.
const tsIndex = new WeakMap<UsageRecord[], number[]>();

// Where a mirror record's captured text sits on disk. Set only for records that
// have text; the mirror object itself holds none.
const contentSlot = new WeakMap<UsageRecord, { offset: number; length: number }>();

function toMs(r: UsageRecord): number {
  return new Date(r.timestamp).getTime();
}

/** The record without captured prompt/response text; the same object when it has none. */
function withoutCapturedText(r: UsageRecord): UsageRecord {
  if (!r.trace?.some((e) => e.content)) return r;
  return { ...r, trace: r.trace.map(({ content: _content, ...e }) => e) };
}

/**
 * Parses the complete lines of [from, to) into `c`. A malformed line is never
 * fatal: a malformed LAST line is dropped with a warning (an interrupted write);
 * any other is logged with its byte offset and skipped, and it stays on disk
 * (rewrites copy it byte for byte). Advances `c.consumed` to the last newline.
 */
async function ingest(c: UsageCache, from: number, to: number, warnTail: boolean): Promise<void> {
  let seq = 0;
  let lastSeq = -1;
  const bad: { offset: number; seq: number; reason: string; text: string }[] = [];
  const { end, tail } = await scanLines(c.path, from, to, (line, offset, length) => {
    const mySeq = ++seq;
    lastSeq = mySeq;
    let text = '';
    let record: UsageRecord;
    try {
      // A line past V8's string limit throws RangeError here: treated as a malformed line.
      text = line.toString('utf-8');
      if (text.trim() === '') { --seq; lastSeq = seq; return; }
      record = JSON.parse(text) as UsageRecord;
    } catch (err) {
      bad.push({ offset, seq: mySeq, reason: (err as Error).message, text });
      return;
    }
    const stored = withoutCapturedText(record);
    if (stored !== record) contentSlot.set(stored, { offset, length });
    c.records.push(stored);
    c.ts.push(toMs(stored));
    c.offsets.push(offset);
    c.lengths.push(length);
  });
  c.consumed = end;
  for (const b of bad) {
    if (b.seq === lastSeq) {
      console.warn(`[usage] dropped malformed trailing line in usage.ndjson (likely an interrupted write): ${b.text.slice(0, 200)}`);
    } else {
      console.error(`[usage] usage.ndjson has a malformed line at byte ${b.offset} (${b.reason}); it is skipped and left on disk`);
    }
  }
  if (tail && warnTail) {
    try {
      JSON.parse(tail.toString('utf-8'));
    } catch {
      console.warn(`[usage] dropped malformed trailing line in usage.ndjson (likely an interrupted write): ${tail.subarray(0, 200).toString('utf-8')}`);
    }
  }
}

async function fullReload(filePath: string): Promise<UsageCache> {
  const st = await stat(filePath);
  const c: UsageCache = { path: filePath, ino: st.ino, mtimeMs: st.mtimeMs, consumed: 0, records: [], ts: [], offsets: [], lengths: [] };
  await ingest(c, 0, st.size, true);
  return c;
}

async function refresh(filePath: string): Promise<void> {
  const st = await stat(filePath);
  const c = cache;
  if (c && c.path === filePath && c.ino === st.ino && st.size >= c.consumed) {
    if (st.size === c.consumed) {
      if (st.mtimeMs === c.mtimeMs) return;
    } else {
      // Only the bytes appended since the last read are parsed.
      await ingest(c, c.consumed, st.size, false);
      c.mtimeMs = st.mtimeMs;
      return;
    }
  }
  cache = await fullReload(filePath);
}

/** The refreshed mirror, or null when the file does not exist yet. */
async function currentCache(): Promise<UsageCache | null> {
  const filePath = CONFIG_PATHS.usage;
  const run = refreshing.then(() => refresh(filePath));
  refreshing = run.catch(() => {});
  try {
    await run;
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ENOENT') { cache = null; return null; }
    throw err;
  }
  return cache;
}

/**
 * Returns every usage record, oldest first, WITHOUT captured prompt/response
 * text. Served from the incrementally refreshed in-memory mirror; the returned
 * array is a private copy callers may freely mutate. Use withStoredTraceContent
 * to read the text of one record.
 */
export async function readUsageNdjson(): Promise<UsageRecord[]> {
  const c = await currentCache();
  if (!c) return [];
  const snapshot = c.records.slice();
  tsIndex.set(snapshot, c.ts); // append-only; usageSince reads only snapshot.length entries
  return snapshot;
}

/**
 * Size and content of usage.ndjson for `GET /api/usage/storage` (ROUT-1243). `bytes` is the
 * size on disk, `records` and `oldestAt` come from the mirror (no second read of the file);
 * `oldestAt` is the minimum, not the first record: concurrent appends land slightly out of order.
 * A missing file is 0, 0, null.
 */
export async function usageStats(): Promise<UsageFileStats> {
  let bytes: number;
  try {
    bytes = (await stat(CONFIG_PATHS.usage)).size;
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ENOENT') return { bytes: 0, records: 0, oldestAt: null };
    throw err;
  }
  const records = await readUsageNdjson();
  let oldest = Number.POSITIVE_INFINITY;
  let oldestAt: string | null = null;
  for (const r of records) {
    const ms = toMs(r);
    if (ms < oldest) { oldest = ms; oldestAt = r.timestamp; }
  }
  return { bytes, records: records.length, oldestAt };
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
 * One record as stored on disk, captured text included (ROUT-1005). The mirror
 * holds records without the text; only the single-record view asks for it, and
 * only for a caller with `trace:read`. A record the mirror does not know (or a
 * line that moved because a rewrite ran after the snapshot) is found by a scan.
 */
export async function withStoredTraceContent(record: UsageRecord): Promise<UsageRecord> {
  const slot = contentSlot.get(record);
  if (!slot) return record;
  const filePath = CONFIG_PATHS.usage;
  const direct = await readRecordAt(filePath, slot);
  if (direct?.id === record.id) return direct;
  let found: UsageRecord | undefined;
  let size: number;
  try {
    size = (await stat(filePath)).size;
  } catch {
    return record;
  }
  await scanLines(filePath, 0, size, (line) => {
    if (found) return;
    const text = line.toString('utf-8');
    if (!text.includes(record.id)) return;
    try {
      const parsed = JSON.parse(text) as UsageRecord;
      if (parsed.id === record.id) found = parsed;
    } catch {
      // not this line
    }
  });
  return found ?? record;
}

async function readRecordAt(filePath: string, slot: { offset: number; length: number }): Promise<UsageRecord | undefined> {
  let fh: FileHandle;
  try {
    fh = await open(filePath, 'r');
  } catch {
    return undefined;
  }
  try {
    const buf = Buffer.alloc(slot.length);
    const { bytesRead } = await fh.read(buf, 0, slot.length, slot.offset);
    return JSON.parse(buf.subarray(0, bytesRead).toString('utf-8').trim()) as UsageRecord;
  } catch {
    return undefined;
  } finally {
    await fh.close();
  }
}

// ─── Writing ──────────────────────────────────────────────────────────────────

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

/** What a rewrite does to one line: drop it without reading it, or map its parsed record (null = drop). */
type LineEdit = { kind: 'drop' } | { kind: 'map'; fn: (r: UsageRecord) => UsageRecord | null };

/**
 * Streams the file into a temp file, copying every line byte for byte except the
 * ones `edits` names (keyed by byte offset), then publishes it by rename. Lines
 * that are malformed or unterminated are copied as they are, so a rewrite never
 * destroys what it cannot read. Memory is one chunk. The caller holds the lock.
 */
async function rewriteLines(filePath: string, size: number, edits: Map<number, LineEdit>): Promise<void> {
  const tmpPath = `${filePath}.tmp-${process.pid}-${tmpCounter++}`;
  const out = await open(tmpPath, 'w', 0o600);
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  const put = async (b: Buffer): Promise<void> => {
    pending.push(b);
    pendingBytes += b.length;
    if (pendingBytes >= CHUNK_BYTES) {
      await out.write(Buffer.concat(pending));
      pending = [];
      pendingBytes = 0;
    }
  };
  try {
    const { tail } = await scanLines(filePath, 0, size, async (line, offset) => {
      const edit = edits.get(offset);
      if (!edit) {
        await put(line);
        await put(NEWLINE_BYTE);
        return;
      }
      if (edit.kind === 'drop') return;
      let record: UsageRecord;
      try {
        record = JSON.parse(line.toString('utf-8')) as UsageRecord;
      } catch {
        // malformed or too large to parse: copied byte for byte
        await put(line);
        await put(NEWLINE_BYTE);
        return;
      }
      const next = edit.fn(record);
      if (next) {
        let out: Buffer;
        try {
          out = Buffer.from(JSON.stringify(next) + '\n', 'utf-8');
        } catch {
          // Too big to serialize: keep the original line rather than fail the whole sweep.
          await put(line);
          await put(NEWLINE_BYTE);
          return;
        }
        await put(out);
      }
    });
    if (tail) await put(tail);
    if (pendingBytes > 0) await out.write(Buffer.concat(pending));
    await out.sync();
  } catch (err) {
    await out.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  await out.close();
  try {
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Under the usage lock: refreshes the mirror, lets `plan` choose the lines to
 * edit, and rewrites the file only when there is something to change. Returns
 * the number of lines edited or dropped.
 */
async function editUsageLocked(plan: (c: UsageCache, size: number) => Map<number, LineEdit>): Promise<number> {
  const filePath = CONFIG_PATHS.usage;
  await ensureFileExists(filePath);
  let release: (() => Promise<void>) | undefined;
  try {
    release = await lockfile.lock(filePath, { retries: LOCK_RETRIES });
    const c = await currentCache();
    if (!c) return 0;
    const size = (await stat(filePath)).size;
    const edits = plan(c, size);
    if (edits.size === 0) return 0;
    await rewriteLines(filePath, size, edits);
    return edits.size;
  } finally {
    if (release) await release();
  }
}

/**
 * Rewrites the records `select` picks: `edit` returns the record that replaces
 * it, or null to drop it. Records are read from disk one line at a time, so the
 * captured text they carry is kept unless `edit` removes it. Returns the number
 * of records changed or dropped. Used by one-off migrations.
 */
export function rewriteUsageRecords(
  select: (r: UsageRecord) => boolean,
  edit: (r: UsageRecord) => UsageRecord | null,
): Promise<number> {
  return serialized(() => editUsageLocked((c) => {
    const edits = new Map<number, LineEdit>();
    for (let i = 0; i < c.records.length; i++) {
      if (select(c.records[i]!)) edits.set(c.offsets[i]!, { kind: 'map', fn: edit });
    }
    return edits;
  }));
}

/**
 * Age- and/or size-based retention sweep (AC3). Drops the oldest records
 * first when trimming by size. Runs off the request hot path only (from
 * usageModule's start()/interval) — applying this per-append would
 * reintroduce the O(n)-per-write cost the NDJSON switch removes.
 *
 * The decision is made on the mirror and the rewrite streams the file, both
 * under ONE lock acquisition, so an append landing meanwhile is never lost.
 * The size budget is the file's bytes on disk (malformed lines included).
 *
 * Returns the number of records removed.
 */
export function applyUsageRetention(policy: UsageRetentionConfig): Promise<number> {
  if (!policy.maxAgeDays && !policy.maxSizeMb) return Promise.resolve(0);
  return serialized(() => editUsageLocked((c, size) => {
    const edits = new Map<number, LineEdit>();
    const n = c.records.length;
    const dropped = new Array<boolean>(n).fill(false);
    let total = size;
    if (policy.maxAgeDays) {
      const cutoff = Date.now() - policy.maxAgeDays * 24 * 60 * 60 * 1000;
      for (let i = 0; i < n; i++) {
        if (!(c.ts[i]! >= cutoff)) {
          dropped[i] = true;
          total -= c.lengths[i]!;
        }
      }
    }
    if (policy.maxSizeMb) {
      // Records are appended in chronological order, so the oldest are at the
      // front — trim from there until the file fits the budget.
      const maxBytes = policy.maxSizeMb * 1024 * 1024;
      for (let i = 0; i < n && total > maxBytes; i++) {
        if (dropped[i]) continue;
        dropped[i] = true;
        total -= c.lengths[i]!;
      }
    }
    for (let i = 0; i < n; i++) {
      if (dropped[i]) edits.set(c.offsets[i]!, { kind: 'drop' });
    }
    return edits;
  }));
}

/**
 * Removes captured prompt/response text (`trace[].content`) from the stored
 * records `shouldStrip` selects, under the same lock as the retention sweep. The
 * rest of the record (metadata, cost, trace entries) is kept. Returns the number
 * of records that lost content.
 */
export function stripStoredTraceContent(shouldStrip: (r: UsageRecord) => boolean): Promise<number> {
  return serialized(() => editUsageLocked((c) => {
    const edits = new Map<number, LineEdit>();
    for (let i = 0; i < c.records.length; i++) {
      if (!contentSlot.has(c.records[i]!) || !shouldStrip(c.records[i]!)) continue;
      edits.set(c.offsets[i]!, {
        kind: 'map',
        fn: (r) => (r.trace ? { ...r, trace: r.trace.map(({ content: _content, ...e }) => e) } : r),
      });
    }
    return edits;
  }));
}
