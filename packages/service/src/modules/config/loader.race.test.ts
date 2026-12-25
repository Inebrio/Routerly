import { describe, it, expect, beforeAll } from 'vitest';
import { readFile, stat, chmod, rm } from 'node:fs/promises';
import { readConfig, writeConfig, updateConfig, initConfigDirs } from './loader.js';
import { onConfigWrite } from './write-hooks.js';
import { CONFIG_PATHS } from '../../lib/paths.js';

// Real-filesystem proof of the data-loss fix (no fs mocks). Runs against the
// isolated temp ROUTERLY_HOME forced by test-setup.ts, so it never touches real
// data. This reproduces the conditions of the routers.json wipe incident:
// many concurrent writers + readers on the same file, and asserts a populated
// file is never observed empty and never clobbered to the default.

describe('loader — real-FS concurrent safety (data-loss regression)', () => {
  it('round-trips data through the atomic write', async () => {
    await initConfigDirs();
    const routers = [{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }] as any;
    await writeConfig('routers', routers);
    expect(await readConfig('routers')).toEqual(routers);
  });

  it('reads racing repeated writes never see an empty/clobbered file', async () => {
    await initConfigDirs();
    const populated = Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, name: `Router ${i}` })) as any;
    await writeConfig('routers', populated);

    // 20 rounds: each round publishes the full set (atomic write) while a burst
    // of 5 reads runs concurrently with that write. A read must NEVER observe the
    // empty/truncated window the old non-atomic writeFile exposed. Writers are
    // serialized per round so this exercises the truncation race, not lock-retry
    // exhaustion (a separate concern — a failed lock throws, it never wipes data).
    const allReads: Promise<any>[] = [];
    for (let round = 0; round < 20; round++) {
      const write = writeConfig('routers', populated);
      const reads = Array.from({ length: 5 }, () => readConfig('routers'));
      allReads.push(...reads);
      await Promise.all([write, ...reads]);
    }

    for (const r of await Promise.all(allReads)) {
      expect(Array.isArray(r)).toBe(true);
      expect((r as unknown[]).length).toBe(populated.length); // never the empty default
    }
    // Final on-disk state is intact and parseable (not '', not '[]').
    const onDisk = await readFile(CONFIG_PATHS.routers, 'utf-8');
    expect(JSON.parse(onDisk)).toHaveLength(populated.length);
  });

  it('a burst of concurrent writes to the same key all resolve without throwing (lock-retry budget)', async () => {
    await initConfigDirs();
    // 10 concurrent writeConfig calls contend for the same lock — the transient
    // burst the budget bump targets (e.g. overlapping appendUsageRecord on the
    // request hot path). Under the old 5-retry budget the back-of-the-queue
    // writers exhausted retries and threw, dropping the write; the bumped budget
    // (10 retries, 500ms cap) lets them ride it out. A much larger simultaneous
    // burst can still exhaust any modest budget — that is the O(n) global-lock
    // ceiling named in writeConfig's ponytail comment (upgrade: append-only
    // NDJSON writes), not a case a bigger retry budget should chase. Each payload
    // is distinct so we confirm the file ends parseable holding one writer's value.
    const N = 10;
    const writes = Array.from({ length: N }, (_, i) =>
      writeConfig('routers', [{ id: `w${i}`, name: `Writer ${i}` }] as any),
    );
    // No call may reject.
    await expect(Promise.all(writes)).resolves.toHaveLength(N);

    // File parses and holds a valid last-writer value (one of the N payloads).
    const onDisk = JSON.parse(await readFile(CONFIG_PATHS.routers, 'utf-8'));
    expect(Array.isArray(onDisk)).toBe(true);
    expect(onDisk).toHaveLength(1);
    expect(onDisk[0].id).toMatch(/^w\d+$/);
    // readConfig agrees with disk.
    expect(await readConfig('routers')).toEqual(onDisk);
  });

  it('updateConfig: concurrent read-modify-write callers never lose a write (B2/EC4 regression)', async () => {
    // Reproduces the RTR-02 validation finding directly against the fixed
    // primitive: a bare readConfig()...writeConfig() pair (the pre-fix POST
    // /api/routers shape) lets N concurrent callers each capture their own
    // stale array and the last writer's writeConfig call silently discards
    // every push that isn't its own — of 12 concurrent "creates", 11 vanished.
    // updateConfig takes its one readConfig() inside the same lock hold the
    // write uses, so no caller can ever mutate a copy that's already stale.
    await initConfigDirs();
    await writeConfig('routers', []);

    const N = 15;
    const results = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        updateConfig('routers', (current) => [...(current as any[]), { id: `race-${i}`, name: `Race ${i}` }]),
      ),
    );
    // No call may reject (mirrors the ELOCKED-under-load finding: a wider
    // retry budget is the mitigation for exhaustion, not data loss).
    expect(results).toHaveLength(N);

    const onDisk = JSON.parse(await readFile(CONFIG_PATHS.routers, 'utf-8'));
    expect(onDisk).toHaveLength(N);
    const ids = new Set(onDisk.map((r: any) => r.id));
    for (let i = 0; i < N; i++) expect(ids.has(`race-${i}`)).toBe(true);
  }, 20000);

  it('updateConfig on a SECRET_KEYS file preserves 0600 through a real mutation (permission-reversion regression)', async () => {
    // Reproduces the bug found during PR-D validation: updateConfig's tmp-file
    // write omitted the `mode` option writeConfig already applies, silently
    // regressing a secret-tier file (routers.json et al.) to the process
    // umask default on every mutation — re-tripping the unsafe_permissions
    // startup guard on the very next request.
    await initConfigDirs();
    await writeConfig('routers', [{ id: 'p1', name: 'One' }] as any);
    await chmod(CONFIG_PATHS.routers, 0o600);
    expect((await stat(CONFIG_PATHS.routers)).mode & 0o777).toBe(0o600);

    await updateConfig('routers', (current) => [...(current as any[]), { id: 'p2', name: 'Two' }]);

    expect((await stat(CONFIG_PATHS.routers)).mode & 0o777).toBe(0o600);
  });

  it('a read of a truly-missing file creates it with defaults (first run unchanged)', async () => {
    // models.json under a fresh isolated home; readConfig must create it as [].
    const result = await readConfig('models');
    expect(Array.isArray(result)).toBe(true);
    // File now exists and is the empty default.
    expect(JSON.parse(await readFile(CONFIG_PATHS.models, 'utf-8'))).toEqual([]);
  });

  it('usage (NDJSON): a read of a truly-missing usage.ndjson returns [] WITHOUT creating the file', async () => {
    // Unlike every other config key, usage never eagerly writes a default on
    // a missing-file read (RTR-06) — the file is only ever created by an
    // append or an explicit write.
    const result = await readConfig('usage');
    expect(result).toEqual([]);
    await expect(readFile(CONFIG_PATHS.usage, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('loader — seeding a missing file', () => {
  it('does not run write listeners, so a listener reading a missing sibling cannot wait on itself', async () => {
    await initConfigDirs();
    await rm(CONFIG_PATHS.connections, { force: true });
    await rm(CONFIG_PATHS.instances, { force: true });
    let refreshing: Promise<unknown> = Promise.resolve();
    let calls = 0;
    // The shape of the headroom context-window cache: wait for the refresh in flight, then read again.
    const refresh = async (): Promise<void> => {
      calls++;
      await refreshing;
      refreshing = readConfig('instances');
      await refreshing;
    };
    onConfigWrite('instances', refresh);
    onConfigWrite('connections', refresh);

    await writeConfig('connections', []);

    expect(calls).toBe(1); // the write itself, not the seeding of instances.json it caused
  }, 5_000);
});

describe('loader — creating a missing file (ROUT-607)', () => {
  const fresh = async () => {
    await initConfigDirs();
    for (const key of ['connections', 'instances'] as const) await rm(CONFIG_PATHS[key], { force: true });
  };

  // Registers its write listeners; loaded here so a slow import does not eat the test's timeout.
  beforeAll(async () => { await import('../optimizers/headroom/index.js'); }, 60_000);

  it('an updateConfig nested in updateConfig on a new home finishes with the headroom listener loaded', async () => {
    await fresh();
    await updateConfig('instances', async (current) => {
      await updateConfig('connections', (c) => [...c, { id: 'c1' } as never]);
      return current;
    });
    expect((await readConfig('connections')).map((c) => c.id)).toEqual(['c1']);
  }, 5_000);

  it('a read of a missing file does not wait behind the caller that holds its queue', async () => {
    await fresh();
    await updateConfig('instances', async (current) => {
      await rm(CONFIG_PATHS.instances);
      expect(await readConfig('instances')).toEqual([]);
      return current;
    });
  }, 5_000);

  it('never overwrites what another writer saved while the file was being created', async () => {
    await fresh();
    await Promise.all([writeConfig('instances', [{ id: 'kept' }] as never), readConfig('instances')]);
    expect((await readConfig('instances')).map((i) => i.id)).toEqual(['kept']);

    await fresh();
    await Promise.all([
      readConfig('instances'),
      updateConfig('instances', (c) => [...c, { id: 'added' } as never]),
      readConfig('instances'),
    ]);
    expect((await readConfig('instances')).map((i) => i.id)).toEqual(['added']);
    expect((await stat(CONFIG_PATHS.instances)).mode & 0o777).toBe(0o600);
  });
});
