import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, appendFile, stat, rename } from 'node:fs/promises';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UsageRecord } from '@routerly/shared';

// Real filesystem, real proper-lockfile, real atomic rename — no full mock of
// node:fs/promises. readFile/appendFile are wrapped with vi.fn() around the
// real implementation (ESM module namespaces are not configurable, so a
// plain vi.spyOn on the import fails — wrapping at mock-factory time is the
// only way to keep call-count assertions while still hitting real disk I/O).
// Only CONFIG_PATHS is redirected into a throwaway temp directory per test,
// via a mutable holder the mock factory reads from (vi.mock is hoisted, so
// the holder itself must be created with vi.hoisted).
const pathState = vi.hoisted(() => ({ usage: '' }));
vi.mock('../../lib/paths.js', () => ({ CONFIG_PATHS: pathState }));
vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return { ...actual, readFile: vi.fn(actual.readFile), appendFile: vi.fn(actual.appendFile) };
});

const {
  secureUsageFile, readUsageNdjson, appendUsageRecordsNdjson, applyUsageRetention, usageSince,
  stripStoredTraceContent, withStoredTraceContent, rewriteUsageRecords, usageStats,
} = await import('./usageNdjson.js');

function makeRecord(id: string, at: number = Date.now()): UsageRecord {
  return {
    id,
    timestamp: new Date(at).toISOString(),
    routerId: 'p1',
    modelId: 'm1',
    inputTokens: 10,
    outputTokens: 20,
    cost: 0.001,
    latencyMs: 100,
    outcome: 'success',
  };
}

/** Replaces the file with `records` through a new inode (as a sweep does). */
async function publishLines(records: UsageRecord[]): Promise<void> {
  const tmp = `${pathState.usage}.new`;
  await writeFile(tmp, records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''), 'utf-8');
  await rename(tmp, pathState.usage);
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usage-ndjson-'));
  pathState.usage = join(dir, 'usage.ndjson');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('read/write/append round-trip', () => {
  it('reads an empty array when the file does not exist yet', async () => {
    expect(await readUsageNdjson()).toEqual([]);
  });

  it('round-trips append then read, and a sweep rewrite then read', async () => {
    const r1 = makeRecord('u1');
    await appendUsageRecordsNdjson([r1]);
    expect(await readUsageNdjson()).toEqual([r1]);

    const r2 = makeRecord('u2');
    await appendUsageRecordsNdjson([r2]);
    expect(await readUsageNdjson()).toEqual([r1, r2]);

    expect(await applyUsageRetention({ maxAgeDays: 1 })).toBe(0);
    await publishLines([r2]);
    expect(await readUsageNdjson()).toEqual([r2]);
  });

  it('appendUsageRecordsNdjson([]) is a no-op', async () => {
    await appendUsageRecordsNdjson([]);
    expect(await readUsageNdjson()).toEqual([]);
  });
});

describe('file mode', () => {
  const mode = async () => ((await stat(pathState.usage)).mode & 0o777);

  it('creates the file with mode 600 on append, and a sweep rewrite keeps it 600', async () => {
    await appendUsageRecordsNdjson([makeRecord('a', Date.now() - 40 * 24 * 3600 * 1000), makeRecord('b')]);
    expect(await mode()).toBe(0o600);
    expect(await applyUsageRetention({ maxAgeDays: 30 })).toBe(1);
    expect(await mode()).toBe(0o600);
  });

  it('tightens an existing 644 file', async () => {
    await writeFile(pathState.usage, '', { mode: 0o644 });
    await fsPromises.chmod(pathState.usage, 0o644);
    await appendUsageRecordsNdjson([makeRecord('a')]);
    expect(await mode()).toBe(0o600);
  });

  it('secureUsageFile: 644 -> 600 without any write', async () => {
    await writeFile(pathState.usage, 'x\n', { mode: 0o644 });
    await fsPromises.chmod(pathState.usage, 0o644);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await secureUsageFile();
    expect(await mode()).toBe(0o600);
    expect(warn).toHaveBeenCalledOnce();
    await secureUsageFile();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('secureUsageFile: missing file is not created, no error', async () => {
    await secureUsageFile();
    await expect(stat(pathState.usage)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('malformed-line tolerance', () => {
  it('drops a malformed TRAILING line with a warning instead of throwing', async () => {
    const r1 = makeRecord('u1');
    await appendUsageRecordsNdjson([r1]);
    // Simulate an interrupted write: a partial JSON object left dangling at
    // the end of the file, with no trailing newline.
    await appendFile(pathState.usage, '{"id":"broken", "timestamp"', 'utf-8');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const records = await readUsageNdjson();

    expect(records).toEqual([r1]);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('a malformed line in the middle is logged with its offset and skipped, never thrown (service keeps serving)', async () => {
    const r1 = makeRecord('u1');
    const r2 = makeRecord('u2');
    const bad = 'NOT JSON AT ALL';
    await writeFile(pathState.usage, `${JSON.stringify(r1)}\n${bad}\n${JSON.stringify(r2)}\n`, 'utf-8');

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await readUsageNdjson()).toEqual([r1, r2]);
    expect(errSpy).toHaveBeenCalledOnce();
    expect(errSpy.mock.calls[0]![0]).toMatch(new RegExp(`byte ${Buffer.byteLength(JSON.stringify(r1)) + 1}`));
    errSpy.mockRestore();
  });

  it('a line too large to turn into a string is skipped like a malformed one, and a sweep keeps it (ROUT-1005)', async () => {
    const old = makeRecord('old', Date.now() - 40 * 24 * 3600 * 1000);
    const recent = makeRecord('recent');
    const huge = JSON.stringify({ ...makeRecord('huge'), pad: 'x'.repeat(1_500_000) });
    await writeFile(pathState.usage, `${JSON.stringify(old)}\n${huge}\n${JSON.stringify(recent)}\n`, 'utf-8');
    // Stand-in for V8's string limit: toString throws RangeError on a big buffer.
    const orig = Buffer.prototype.toString;
    const spy = vi.spyOn(Buffer.prototype, 'toString').mockImplementation(function (this: Buffer, ...a: Parameters<typeof orig>) {
      if (this.length > 1_000_000) throw new RangeError('Invalid string length');
      return orig.apply(this, a);
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await readUsageNdjson()).map((r) => r.id)).toEqual(['old', 'recent']);
      expect(errSpy).toHaveBeenCalledOnce();
      expect(await applyUsageRetention({ maxAgeDays: 30 })).toBe(1);
    } finally {
      spy.mockRestore();
      errSpy.mockRestore();
    }
    expect((await readFile(pathState.usage, 'utf-8')).split('\n')[0]).toBe(huge);
  });

  it('a sweep keeps a malformed line byte for byte and drops only the expired record', async () => {
    const old = makeRecord('old', Date.now() - 40 * 24 * 3600 * 1000);
    const recent = makeRecord('recent');
    const bad = 'NOT JSON AT ALL';
    await writeFile(pathState.usage, `${JSON.stringify(old)}\n${bad}\n${JSON.stringify(recent)}\n`, 'utf-8');

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await applyUsageRetention({ maxAgeDays: 30 })).toBe(1);
    errSpy.mockRestore();

    const text = await readFile(pathState.usage, 'utf-8');
    expect(text).toBe(`${bad}\n${JSON.stringify(recent)}\n`);
  });
});

describe('applyUsageRetention', () => {
  it('drops records older than maxAgeDays, keeps the rest', async () => {
    const old = makeRecord('old', Date.now() - 40 * 24 * 60 * 60 * 1000);
    const recent = makeRecord('recent', Date.now());
    await appendUsageRecordsNdjson([old, recent]);

    const removed = await applyUsageRetention({ maxAgeDays: 30 });

    expect(removed).toBe(1);
    expect((await readUsageNdjson()).map((r) => r.id)).toEqual(['recent']);
  });

  it('drops the oldest records first when trimming by size (oldest-first, independent of age)', async () => {
    // Same shape/length for every record (only the id/timestamp value differs,
    // both fixed-length) so each serializes to an identical byte length —
    // makes the size budget below exact and the test deterministic.
    const records = Array.from({ length: 5 }, (_, i) => makeRecord(`u${i}`, Date.now() - (5 - i) * 1000));
    await appendUsageRecordsNdjson(records);

    const fullBytes = Buffer.byteLength(await readFile(pathState.usage, 'utf-8'), 'utf-8');
    const perRecordBytes = fullBytes / records.length;
    const maxSizeMb = (perRecordBytes * 3 + 1) / (1024 * 1024); // budget for the newest 3 only

    const removed = await applyUsageRetention({ maxSizeMb });

    expect(removed).toBe(2);
    expect((await readUsageNdjson()).map((r) => r.id)).toEqual(['u2', 'u3', 'u4']);
  });

  it('trims an oversized file (captured text included) to the budget, keeping the newest records', async () => {
    const big = 'x'.repeat(500 * 1024);
    const records = Array.from({ length: 5 }, (_, i) => ({
      ...makeRecord(`big${i}`, Date.now() - (5 - i) * 1000),
      trace: [{ panel: 'request', message: 'content:received', details: {}, content: { messages: [big] } }],
    }) as UsageRecord);
    await appendUsageRecordsNdjson(records);
    expect((await stat(pathState.usage)).size).toBeGreaterThan(2 * 1024 * 1024);

    const removed = await applyUsageRetention({ maxSizeMb: 2 });

    const size = (await stat(pathState.usage)).size;
    expect(size).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(removed).toBeGreaterThan(0);
    const kept = (await readUsageNdjson()).map((r) => r.id);
    expect(kept).toEqual(records.slice(removed).map((r) => r.id));
  });

  it('is a no-op (no rewrite, returns 0) when neither knob is set', async () => {
    await appendUsageRecordsNdjson([makeRecord('u1')]);
    const removed = await applyUsageRetention({});
    expect(removed).toBe(0);
    expect((await readUsageNdjson()).map((r) => r.id)).toEqual(['u1']);
  });
});

describe('AC2 — append cost does not grow with history', () => {
  it('appendUsageRecordsNdjson calls appendFile but never readFile', async () => {
    vi.mocked(fsPromises.readFile).mockClear();
    vi.mocked(fsPromises.appendFile).mockClear();

    await appendUsageRecordsNdjson([makeRecord('u1')]);

    expect(fsPromises.appendFile).toHaveBeenCalled();
    expect(fsPromises.readFile).not.toHaveBeenCalled();
  });

  it('appending to a large history leaves the existing bytes untouched (append-only prefix)', async () => {
    await appendUsageRecordsNdjson(Array.from({ length: 5000 }, (_, i) => makeRecord(`h${i}`)));
    const before = await readFile(pathState.usage, 'utf-8');

    await appendUsageRecordsNdjson([makeRecord('new1'), makeRecord('new2')]);

    const after = await readFile(pathState.usage, 'utf-8');
    expect(after.startsWith(before)).toBe(true);
    expect(after.slice(before.length).trim().split('\n')).toHaveLength(2);
  });
});

describe('ROUT-1005 — streamed reads', () => {
  it('reads a file larger than one chunk without readFile; a line spanning chunks parses and keeps its order', async () => {
    const huge = makeRecord('huge');
    huge.trace = [{ panel: 'request', message: 'content:received', details: {}, content: { messages: ['y'.repeat(1_600_000)] } }];
    const records = [makeRecord('a'), huge, makeRecord('b'), makeRecord('c')];
    await appendUsageRecordsNdjson(records);
    expect((await stat(pathState.usage)).size).toBeGreaterThan(1_600_000);

    vi.mocked(fsPromises.readFile).mockClear();
    const read = await readUsageNdjson();

    expect(fsPromises.readFile).not.toHaveBeenCalled();
    expect(read.map((r) => r.id)).toEqual(['a', 'huge', 'b', 'c']);
  });

  it('the mirror holds no captured text; withStoredTraceContent reads it back from disk', async () => {
    const withText = { ...makeRecord('t'), trace: [{ panel: 'request', message: 'content:received', details: { n: 1 }, content: { messages: ['secret'] } }] } as UsageRecord;
    await appendUsageRecordsNdjson([withText]);

    const [mirror] = await readUsageNdjson();
    expect(mirror!.trace![0]!.content).toBeUndefined();
    expect(mirror!.trace![0]!.details).toEqual({ n: 1 });

    const full = await withStoredTraceContent(mirror!);
    expect(full.trace![0]!.content).toEqual({ messages: ['secret'] });
    expect(full.id).toBe('t');
  });

  it('withStoredTraceContent finds the record again when a sweep moved its line after the snapshot', async () => {
    const old = makeRecord('old', Date.now() - 40 * 24 * 3600 * 1000);
    const kept = { ...makeRecord('kept'), trace: [{ panel: 'request', message: 'content:received', details: {}, content: { messages: ['kept-text'] } }] } as UsageRecord;
    await appendUsageRecordsNdjson([old, kept]);
    const [, snapshot] = await readUsageNdjson();

    expect(await applyUsageRetention({ maxAgeDays: 30 })).toBe(1);

    const full = await withStoredTraceContent(snapshot!);
    expect(full.trace![0]!.content).toEqual({ messages: ['kept-text'] });
  });

  it('a record without captured text is returned as it is', async () => {
    const plain = makeRecord('p');
    await appendUsageRecordsNdjson([plain]);
    const [mirror] = await readUsageNdjson();
    expect(await withStoredTraceContent(mirror!)).toBe(mirror);
  });
});

describe('concurrency (risks called out in the blueprint)', () => {
  it('races multiple concurrent appends without losing any record (real lockfile serializes them)', async () => {
    // 8 concurrent writers: enough to exercise real lock contention/retry
    // without exceeding usageNdjson.ts's retry budget (10 retries, 50-500ms
    // backoff) under this environment's disk latency.
    const batches = Array.from({ length: 8 }, (_, i) => [makeRecord(`c${i}`)]);
    await Promise.all(batches.map((b) => appendUsageRecordsNdjson(b)));

    const records = await readUsageNdjson();
    expect(records).toHaveLength(8);
    expect(new Set(records.map((r) => r.id)).size).toBe(8);
  });

  it('a concurrent read never observes a partial file while a sweep rewrites it (atomic rename)', async () => {
    const expired = Array.from({ length: 200 }, (_, i) => makeRecord(`old${i}`, Date.now() - 40 * 24 * 3600 * 1000));
    const fresh = Array.from({ length: 200 }, (_, i) => makeRecord(`new${i}`));
    await appendUsageRecordsNdjson([...expired, ...fresh]);

    const sweep = applyUsageRetention({ maxAgeDays: 30 });
    const reads = await Promise.all(Array.from({ length: 20 }, () => readUsageNdjson()));
    expect(await sweep).toBe(200);

    for (const records of reads) {
      // Every concurrent read sees a complete, well-formed array: either the
      // full old content or the full new content, never a truncated mix.
      // Before the sweep: all 400 records; after it: exactly the 200 fresh ones. Never a partial mix.
      expect([400, 200]).toContain(records.length);
      if (records.length === 200) expect(records.every((r) => r.id.startsWith('new'))).toBe(true);
      else expect(new Set(records.map((r) => r.id)).size).toBe(400);
    }
  });

  it('an append queued during a sweep is not lost — it lands once the sweep finishes (same lock serializes both)', async () => {
    const survivors = Array.from({ length: 50 }, (_, i) => makeRecord(`keep${i}`, Date.now()));
    const expired = makeRecord('expired', Date.now() - 40 * 24 * 60 * 60 * 1000);
    await appendUsageRecordsNdjson([expired, ...survivors]);

    const sweep = applyUsageRetention({ maxAgeDays: 30 });
    const queuedAppend = appendUsageRecordsNdjson([makeRecord('queued-during-sweep')]);
    await Promise.all([sweep, queuedAppend]);

    const ids = (await readUsageNdjson()).map((r) => r.id);
    expect(ids).not.toContain('expired');
    expect(ids).toContain('queued-during-sweep');
    expect(ids).toHaveLength(51); // 50 survivors + the queued append
  });
});

describe('ROUT-740 — incremental in-memory read', () => {
  it('after the first read, a new read parses only the appended bytes (result matches a fresh parse)', async () => {
    await appendUsageRecordsNdjson(Array.from({ length: 200 }, (_, i) => makeRecord(`a${i}`)));
    expect(await readUsageNdjson()).toHaveLength(200);
    await appendUsageRecordsNdjson([makeRecord('b0'), makeRecord('b1')]);
    const parse = vi.spyOn(JSON, 'parse');
    const after = await readUsageNdjson();
    expect(after).toHaveLength(202);
    expect(after[201]!.id).toBe('b1');
    expect(parse).toHaveBeenCalledTimes(2);
    parse.mockRestore();
  });

  it('an unchanged file is served without any JSON.parse', async () => {
    await appendUsageRecordsNdjson([makeRecord('x')]);
    await readUsageNdjson();
    const parse = vi.spyOn(JSON, 'parse');
    expect(await readUsageNdjson()).toHaveLength(1);
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });

  it('returns a private copy: mutating the result does not corrupt later reads', async () => {
    await appendUsageRecordsNdjson([makeRecord('a'), makeRecord('b')]);
    const first = await readUsageNdjson();
    first.reverse();
    first.pop();
    expect((await readUsageNdjson()).map((r) => r.id)).toEqual(['a', 'b']);
  });

  it('reloads after a retention rewrite (new inode, fewer records)', async () => {
    const old = Date.now() - 10 * 24 * 3600 * 1000;
    await appendUsageRecordsNdjson([makeRecord('old', old), makeRecord('new')]);
    expect(await readUsageNdjson()).toHaveLength(2);
    await applyUsageRetention({ maxAgeDays: 1 });
    expect((await readUsageNdjson()).map((r) => r.id)).toEqual(['new']);
  });

  it('reloads after a rewrite that is not shorter than the cache', async () => {
    await appendUsageRecordsNdjson([makeRecord('a')]);
    await readUsageNdjson();
    await publishLines([makeRecord('b'), makeRecord('c')]);
    expect((await readUsageNdjson()).map((r) => r.id)).toEqual(['b', 'c']);
  });

  it('does not expose an append in flight (no trailing newline yet) and picks it up once complete', async () => {
    await appendUsageRecordsNdjson([makeRecord('a')]);
    await readUsageNdjson();
    const half = JSON.stringify(makeRecord('b'));
    await appendFile(pathState.usage, half.slice(0, 10));
    expect((await readUsageNdjson()).map((r) => r.id)).toEqual(['a']);
    await appendFile(pathState.usage, half.slice(10) + '\n');
    expect((await readUsageNdjson()).map((r) => r.id)).toEqual(['a', 'b']);
  });

  it('usageSince returns only records in the window, regardless of order', async () => {
    const now = Date.now();
    await appendUsageRecordsNdjson([makeRecord('recent1', now - 1000), makeRecord('old', now - 3_600_000), makeRecord('recent2', now - 500)]);
    const all = await readUsageNdjson();
    expect(usageSince(all, now - 60_000).map((r) => r.id)).toEqual(['recent1', 'recent2']);
    // plain arrays (not produced by readUsageNdjson) are handled too
    expect(usageSince([...all], now - 60_000)).toHaveLength(2);
  });

  it('read cost does not grow with history: 50k-record file re-read is fast', async () => {
    const now = Date.now();
    await appendUsageRecordsNdjson(Array.from({ length: 50_000 }, (_, i) => makeRecord(`r${i}`, now - (50_000 - i) * 1000)));
    // Ratio against the first (full-parse) read, not an absolute threshold: on a loaded
    // machine both slow down together, while a re-read that re-parses would cost ~1x.
    const c0 = performance.now();
    await readUsageNdjson();
    const cold = performance.now() - c0;
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) usageSince(await readUsageNdjson(), now - 60_000);
    expect((performance.now() - t0) / 20).toBeLessThan(cold / 5);
  });
});

describe('concurrent appends', () => {
  it('keeps every record with no ELOCKED when appends exceed the lock retry budget', async () => {
    const lockfile = (await import('proper-lockfile')).default;
    const ids = Array.from({ length: 200 }, (_, i) => `c${i}`);
    // An external holder keeps the file lock for a while: without the in-process queue
    // 200 pollers would exhaust the retries and reject.
    await fsPromises.writeFile(pathState.usage, '', { flag: 'a' });
    const release = await lockfile.lock(pathState.usage);
    setTimeout(() => void release(), 300);
    await Promise.all(ids.map((id) => appendUsageRecordsNdjson([makeRecord(id)])));
    expect((await readUsageNdjson()).map((r) => r.id).sort()).toEqual([...ids].sort());
  });
});

describe('stripStoredTraceContent (ROUT-439)', () => {
  const withContent = (id: string, routerId: string): UsageRecord => ({
    ...makeRecord(id), routerId,
    trace: [{ panel: 'request', message: 'content:received', details: { n: 1 }, content: { messages: ['secret'] } }],
  });

  it('removes only the text of the selected records and keeps the rest of the trace', async () => {
    await appendUsageRecordsNdjson([withContent('a', 'r1'), withContent('b', 'r2'), makeRecord('c')]);
    expect(await stripStoredTraceContent((r) => r.routerId === 'r1')).toBe(1);
    const [a, b, c] = await readUsageNdjson();
    expect((await withStoredTraceContent(a!)).trace![0]!.content).toBeUndefined();
    expect(a!.trace![0]!.details).toEqual({ n: 1 });
    expect((await withStoredTraceContent(b!)).trace![0]!.content).toEqual({ messages: ['secret'] });
    expect(c!.id).toBe('c');
  });

  it('does not rewrite the file when there is nothing to strip', async () => {
    await appendUsageRecordsNdjson([makeRecord('x')]);
    expect(await stripStoredTraceContent(() => true)).toBe(0);
  });
});

describe('rewriteUsageRecords (one-off migrations)', () => {
  it('maps the selected records from disk, keeping their captured text', async () => {
    const legacy = { ...makeRecord('l1'), projectId: 'p-old', trace: [{ panel: 'request', message: 'content:received', details: {}, content: { messages: ['kept'] } }] } as unknown as UsageRecord;
    await appendUsageRecordsNdjson([legacy, makeRecord('n1')]);

    const changed = await rewriteUsageRecords(
      (r) => 'projectId' in r,
      (r) => {
        const { projectId, ...rest } = r as UsageRecord & { projectId: string };
        return { ...rest, routerId: projectId };
      },
    );

    expect(changed).toBe(1);
    const [l1, n1] = await readUsageNdjson();
    expect(l1).toMatchObject({ id: 'l1', routerId: 'p-old' });
    expect('projectId' in l1!).toBe(false);
    expect((await withStoredTraceContent(l1!)).trace![0]!.content).toEqual({ messages: ['kept'] });
    expect(n1!.id).toBe('n1');
    // idempotent: nothing left to select
    expect(await rewriteUsageRecords((r) => 'projectId' in r, (r) => r)).toBe(0);
  });
});

describe('usageStats (ROUT-1243)', () => {
  it('a missing file is 0 bytes, 0 records, no oldest', async () => {
    expect(await usageStats()).toEqual({ bytes: 0, records: 0, oldestAt: null });
  });

  it('bytes are the size on disk and oldestAt is the minimum even when records arrive out of order', async () => {
    const t = Date.UTC(2026, 10, 7, 10, 0, 0);
    await appendUsageRecordsNdjson([makeRecord('a', t + 2000), makeRecord('b', t), makeRecord('c', t + 1000)]);
    const stats = await usageStats();
    expect(stats.records).toBe(3);
    expect(stats.oldestAt).toBe(new Date(t).toISOString());
    expect(stats.bytes).toBe((await stat(pathState.usage)).size);
  });

  it('an empty file has bytes 0 and no oldest', async () => {
    await writeFile(pathState.usage, '');
    expect(await usageStats()).toEqual({ bytes: 0, records: 0, oldestAt: null });
  });
});
