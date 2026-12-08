import { appendFile, open, rename, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import lockfile from 'proper-lockfile';
import type { ActivityRecord, UsageFileStats, UsageRetentionConfig } from '@routerly/shared';
import { CONFIG_PATHS } from '../../lib/paths.js';
import { ensureFileExists, scanLines, LOCK_RETRIES } from '../config/usageNdjson.js';

// Activity log (ROUT-563): what Usage does not hold — MCP tool calls and non-model
// proxy routes. Same lock / append / retention discipline as usageNdjson.ts, on its
// own file so Usage totals never see these events. Arguments, bodies and query
// strings are never recorded.

let tmpCounter = 0;

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

/** Appends one event. `timestamp` is when the call ended, like a usage record's. */
export async function appendActivity(event: Omit<ActivityRecord, 'id' | 'timestamp'>): Promise<void> {
  const record: ActivityRecord = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    ...event,
  };
  const filePath = CONFIG_PATHS.activity;
  await ensureFileExists(filePath);
  let release: (() => Promise<void>) | undefined;
  try {
    release = await lockfile.lock(filePath, { retries: LOCK_RETRIES });
    await appendFile(filePath, JSON.stringify(record) + '\n', 'utf-8');
  } finally {
    if (release) await release();
  }
}

/**
 * Reads every event, streaming the file line by line (never one string of the
 * whole file: it can pass V8's ~512 MB string limit). A malformed trailing line
 * (interrupted write) is dropped; any other is corruption.
 */
export async function readActivity(): Promise<ActivityRecord[]> {
  const records: ActivityRecord[] = [];
  let size: number;
  try {
    size = (await stat(CONFIG_PATHS.activity)).size;
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ENOENT') return [];
    throw err;
  }
  let lineNo = 0;
  await scanLines(CONFIG_PATHS.activity, 0, size, (line, offset) => {
    if (line.length === 0 || line.toString('utf-8').trim() === '') return;
    lineNo++;
    try {
      records.push(JSON.parse(line.toString('utf-8')) as ActivityRecord);
    } catch (err) {
      throw new Error(`activity.ndjson is corrupted at byte ${offset} (event ${lineNo}): ${(err as Error).message}`);
    }
  });
  // An unterminated last line (interrupted write) is not returned by scanLines: dropped.
  return records;
}

/**
 * Size and content of activity.ndjson for `GET /api/usage/storage` (ROUT-1243). One tolerant
 * pass like the first one of the sweep: every complete line counts, an unreadable one has no
 * date, so a damaged file never fails the read. `oldestAt` is the minimum timestamp.
 * A missing file is 0, 0, null.
 */
export async function activityStats(): Promise<UsageFileStats> {
  let size: number;
  try {
    size = (await stat(CONFIG_PATHS.activity)).size;
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === 'ENOENT') return { bytes: 0, records: 0, oldestAt: null };
    throw err;
  }
  let records = 0;
  let oldest = Number.POSITIVE_INFINITY;
  let oldestAt: string | null = null;
  await scanLines(CONFIG_PATHS.activity, 0, size, (line) => {
    if (line.toString('utf-8').trim() === '') return;
    records++;
    try {
      const ts = (JSON.parse(line.toString('utf-8')) as ActivityRecord).timestamp;
      const ms = new Date(ts).getTime();
      if (Number.isFinite(ms) && ms < oldest) { oldest = ms; oldestAt = ts; }
    } catch { /* counted, no date */ }
  });
  return { bytes: size, records, oldestAt };
}

/**
 * Age- and/or size-based sweep under one lock, same policy as applyUsageRetention.
 * Two streamed passes (decide on timestamps and byte lengths, then copy the lines
 * that stay), so a file past the string limit can still be trimmed. Returns events removed.
 */
export async function applyActivityRetention(policy: UsageRetentionConfig): Promise<number> {
  if (!policy.maxAgeDays && !policy.maxSizeMb) return 0;
  const filePath = CONFIG_PATHS.activity;
  await ensureFileExists(filePath);
  let release: (() => Promise<void>) | undefined;
  try {
    release = await lockfile.lock(filePath, { retries: LOCK_RETRIES });
    const size = (await stat(filePath)).size;
    // Pass 1: one slot per line (offset, bytes incl. newline, timestamp). Unreadable lines are kept.
    const slots: { offset: number; length: number; ts: number }[] = [];
    await scanLines(filePath, 0, size, (line, offset, length) => {
      let ts = Number.POSITIVE_INFINITY;
      try {
        ts = new Date((JSON.parse(line.toString('utf-8')) as ActivityRecord).timestamp).getTime();
      } catch { /* keep: never destroy what cannot be read */ }
      slots.push({ offset, length, ts });
    });
    const drop = new Set<number>();
    let total = size;
    if (policy.maxAgeDays) {
      const cutoff = Date.now() - policy.maxAgeDays * 24 * 60 * 60 * 1000;
      for (const s of slots) if (!(s.ts >= cutoff)) { drop.add(s.offset); total -= s.length; }
    }
    if (policy.maxSizeMb) {
      const maxBytes = policy.maxSizeMb * 1024 * 1024;
      for (let i = 0; i < slots.length && total > maxBytes; i++) {
        const s = slots[i]!;
        if (drop.has(s.offset)) continue;
        drop.add(s.offset);
        total -= s.length;
      }
    }
    if (drop.size === 0) return 0;
    // Pass 2: stream the kept lines into a temp file, then publish by rename.
    const tmpPath = `${filePath}.tmp-${process.pid}-${tmpCounter++}`;
    const out = await open(tmpPath, 'w', 0o600);
    try {
      let pending: Buffer[] = [];
      let pendingBytes = 0;
      const flush = async (): Promise<void> => {
        if (pendingBytes === 0) return;
        await out.write(Buffer.concat(pending));
        pending = [];
        pendingBytes = 0;
      };
      const { tail } = await scanLines(filePath, 0, size, async (line, offset) => {
        if (drop.has(offset)) return;
        pending.push(line, Buffer.from('\n'));
        pendingBytes += line.length + 1;
        if (pendingBytes >= 1024 * 1024) await flush();
      });
      if (tail) { pending.push(tail); pendingBytes += tail.length; }
      await flush();
      await out.sync();
      await out.close();
      await rename(tmpPath, filePath);
    } catch (err) {
      await out.close().catch(() => {});
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
    return drop.size;
  } finally {
    if (release) await release();
  }
}
