import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, appendFile, stat } from 'node:fs/promises';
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

const { secureUsageFile, readUsageNdjson, writeUsageNdjson, appendUsageRecordsNdjson, applyUsageRetention, usageSince, stripStoredTraceContent } = await import('./usageNdjson.js');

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

  it('round-trips append then read, and full write then read', async () => {
    const r1 = makeRecord('u1');
    await appendUsageRecordsNdjson([r1]);
    expect(await readUsageNdjson()).toEqual([r1]);

    const r2 = makeRecord('u2');
    await appendUsageRecordsNdjson([r2]);
    expect(await readUsageNdjson()).toEqual([r1, r2]);

    await writeUsageNdjson([r2]);
    expect(await readUsageNdjson()).toEqual([r2]);
  });

  it('appendUsageRecordsNdjson([]) is a no-op', async () => {
    await appendUsageRecordsNdjson([]);
    expect(await readUsageNdjson()).toEqual([]);
  });
});

describe('file mode', () => {
  const mode = async () => ((await stat(pathState.usage)).mode & 0o777);

  it('creates the file with mode 600 on append and full rewrite', async () => {
    await appendUsageRecordsNdjson([makeRecord('a')]);
    expect(await mode()).toBe(0o600);
    await writeUsageNdjson([makeRecord('b')]);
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

describe('malformed-line tolerance (EC3) vs real corruption', () => {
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

  it('throws on a malformed line that is NOT the trailing line (real corruption, not tolerated)', async () => {
    const r1 = makeRecord('u1');
    const r2 = makeRecord('u2');
    const content = `${JSON.stringify(r1)}\nNOT JSON AT ALL\n${JSON.stringify(r2)}\n`;
    await writeFile(pathState.usage, content, 'utf-8');

    await expect(readUsageNdjson()).rejects.toThrow(/corrupted/);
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
    await writeUsageNdjson(Array.from({ length: 5000 }, (_, i) => makeRecord(`h${i}`)));
    const before = await readFile(pathState.usage, 'utf-8');

    await appendUsageRecordsNdjson([makeRecord('new1'), makeRecord('new2')]);

    const after = await readFile(pathState.usage, 'utf-8');
    expect(after.startsWith(before)).toBe(true);
    expect(after.slice(before.length).trim().split('\n')).toHaveLength(2);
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

  it('a concurrent read never observes a partial file while a full rewrite is in flight (atomic rename)', async () => {
    const initial = Array.from({ length: 200 }, (_, i) => makeRecord(`init${i}`));
    await writeUsageNdjson(initial);

    const rewrite = writeUsageNdjson(Array.from({ length: 200 }, (_, i) => makeRecord(`new${i}`)));
    const reads = await Promise.all(Array.from({ length: 20 }, () => readUsageNdjson()));
    await rewrite;

    for (const records of reads) {
      // Every concurrent read sees a complete, well-formed array: either the
      // full old content or the full new content, never a truncated mix.
      expect(records).toHaveLength(200);
      const allOld = records.every((r) => r.id.startsWith('init'));
      const allNew = records.every((r) => r.id.startsWith('new'));
      expect(allOld || allNew).toBe(true);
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

  it('reloads after a full rewrite that is not shorter than the cache', async () => {
    await appendUsageRecordsNdjson([makeRecord('a')]);
    await readUsageNdjson();
    await writeUsageNdjson([makeRecord('b'), makeRecord('c')]);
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
    await writeUsageNdjson(Array.from({ length: 50_000 }, (_, i) => makeRecord(`r${i}`, now - (50_000 - i) * 1000)));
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
    expect(a!.trace![0]!.content).toBeUndefined();
    expect(a!.trace![0]!.details).toEqual({ n: 1 });
    expect(b!.trace![0]!.content).toEqual({ messages: ['secret'] });
    expect(c!.id).toBe('c');
  });

  it('does not rewrite the file when there is nothing to strip', async () => {
    await appendUsageRecordsNdjson([makeRecord('x')]);
    expect(await stripStoredTraceContent(() => true)).toBe(0);
  });
});
