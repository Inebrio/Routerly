import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Real filesystem and lock; only the path is redirected into a temp dir.
const pathState = vi.hoisted(() => ({ activity: '', usage: '' }));
vi.mock('../../lib/paths.js', () => ({ CONFIG_PATHS: pathState }));

const { appendActivity, readActivity, applyActivityRetention, activityStats } = await import('./activity.js');

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'activity-ndjson-'));
  pathState.activity = join(dir, 'activity.ndjson');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const line = (id: string, at: number) =>
  JSON.stringify({ id, timestamp: new Date(at).toISOString(), kind: 'mcp', outcome: 'success', durationMs: 1, name: 't' }) + '\n';

describe('activity log', () => {
  it('readActivity returns [] when the file does not exist', async () => {
    expect(await readActivity()).toEqual([]);
  });

  it('appendActivity assigns id and an end timestamp and round-trips', async () => {
    const before = Date.now();
    await appendActivity({ kind: 'proxy', outcome: 'success', durationMs: 500, name: 'GET /v1/models', status: 200, routerId: 'r1' });
    const [rec] = await readActivity();
    expect(rec).toMatchObject({ kind: 'proxy', name: 'GET /v1/models', status: 200, routerId: 'r1', durationMs: 500 });
    expect(rec!.id).toBeTruthy();
    expect(new Date(rec!.timestamp).getTime()).toBeGreaterThanOrEqual(before);
    expect(new Date(rec!.timestamp).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('concurrent appends all land as intact lines', async () => {
    await Promise.all(Array.from({ length: 5 }, (_, i) => appendActivity({ kind: 'mcp', outcome: 'success', durationMs: 1, name: `t${i}` })));
    expect(await readActivity()).toHaveLength(5);
  });

  it('drops a malformed trailing line but throws on a malformed middle line', async () => {
    await writeFile(pathState.activity, line('a', 1) + '{"id":"b"');
    expect((await readActivity()).map((r) => r.id)).toEqual(['a']);
    await writeFile(pathState.activity, line('a', 1) + 'garbage\n' + line('c', 3));
    await expect(readActivity()).rejects.toThrow(/corrupted at byte/);
  });

  it('file is created with 0600 permissions', async () => {
    await appendActivity({ kind: 'mcp', outcome: 'success', durationMs: 1, name: 't' });
    const { stat } = await import('node:fs/promises');
    expect((await stat(pathState.activity)).mode & 0o777).toBe(0o600);
  });
});

describe('applyActivityRetention (AC9)', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('is a no-op without a policy', async () => {
    await writeFile(pathState.activity, line('old', Date.now() - 400 * DAY));
    expect(await applyActivityRetention({})).toBe(0);
    expect(await readActivity()).toHaveLength(1);
  });

  it('prunes events older than maxAgeDays and keeps the rest', async () => {
    await writeFile(pathState.activity, line('old', Date.now() - 10 * DAY) + line('new', Date.now() - DAY));
    expect(await applyActivityRetention({ maxAgeDays: 5 })).toBe(1);
    expect((await readActivity()).map((r) => r.id)).toEqual(['new']);
  });

  it('trims the oldest events first when over maxSizeMb', async () => {
    const big = 'x'.repeat(600 * 1024);
    const rec = (id: string, at: number) => JSON.stringify({ id, timestamp: new Date(at).toISOString(), kind: 'mcp', outcome: 'success', durationMs: 1, name: big }) + '\n';
    await writeFile(pathState.activity, rec('a', 1) + rec('b', 2));
    await appendFile(pathState.activity, rec('c', 3));
    expect(await applyActivityRetention({ maxSizeMb: 1 })).toBe(2);
    expect((await readActivity()).map((r) => r.id)).toEqual(['c']);
    expect((await readFile(pathState.activity, 'utf-8')).endsWith('\n')).toBe(true);
  });

  it('reads and trims a file much larger than one read chunk by streaming (ROUT-1005)', async () => {
    const now = Date.now();
    const day = 86_400_000;
    // ~3.5 MB: old events (40 days) then recent ones, each with a long name so lines span chunks.
    const pad = 'x'.repeat(5000);
    const mk = (id: string, at: number) => JSON.stringify({ id, timestamp: new Date(at).toISOString(), kind: 'mcp', outcome: 'success', durationMs: 1, name: pad }) + '\n';
    let body = '';
    for (let i = 0; i < 350; i++) body += mk(`old${i}`, now - 40 * day);
    for (let i = 0; i < 350; i++) body += mk(`new${i}`, now - 1000);
    await writeFile(pathState.activity, body);
    expect(await readActivity()).toHaveLength(700);
    expect(await applyActivityRetention({ maxAgeDays: 30 })).toBe(350);
    const left = await readActivity();
    expect(left).toHaveLength(350);
    expect(left[0]!.id).toBe('new0');
    // size trim keeps the newest events
    expect(await applyActivityRetention({ maxSizeMb: 1 })).toBeGreaterThan(0);
    const after = await readActivity();
    expect(after.at(-1)!.id).toBe('new349');
    expect((await readFile(pathState.activity)).length).toBeLessThanOrEqual(1024 * 1024);
  });
});

describe('activityStats (ROUT-1243)', () => {
  it('a missing file is 0 bytes, 0 records, no oldest', async () => {
    expect(await activityStats()).toEqual({ bytes: 0, records: 0, oldestAt: null });
  });

  it('counts complete lines, takes the oldest readable timestamp and counts a corrupt line without a date', async () => {
    const text = line('a', 3000) + line('b', 1000) + 'garbage\n' + line('c', 2000);
    await writeFile(pathState.activity, text);
    const stats = await activityStats();
    expect(stats).toEqual({ bytes: Buffer.byteLength(text), records: 4, oldestAt: new Date(1000).toISOString() });
  });

  it('does not count an unterminated last line (an append in flight) but counts its bytes', async () => {
    const text = line('a', 5000) + '{"id":"b"';
    await writeFile(pathState.activity, text);
    const stats = await activityStats();
    expect(stats.records).toBe(1);
    expect(stats.bytes).toBe(Buffer.byteLength(text));
  });

  it('a file of only corrupt lines does not fail and has no oldest', async () => {
    await writeFile(pathState.activity, 'x\ny\n');
    expect(await activityStats()).toMatchObject({ records: 2, oldestAt: null });
  });
});
