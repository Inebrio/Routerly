import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RouterConfig } from '@routerly/shared';

let home: string;
const router = (id: string, compactor?: unknown): RouterConfig => (compactor === undefined ? { id, name: id } : { id, name: id, compactor }) as unknown as RouterConfig;

async function load() {
  const loader = await import('./loader.js');
  const mig = await import('./migrate-compactor-enabled.js');
  const once = await import('./run-once.js');
  return { ...loader, ...mig, ...once };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rly-ce-'));
  process.env['ROUTERLY_HOME'] = home;
  await mkdir(join(home, 'config'), { recursive: true });
  const { vi } = await import('vitest');
  vi.resetModules();
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); delete process.env['ROUTERLY_HOME']; });

describe('migrateCompactorEnabled (ROUT-926)', () => {
  it('a block saved without the flag becomes enabled, backup made, the others untouched', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', { mode: 'always', policies: [] }), router('b')]);
    expect(await m.migrateCompactorEnabled()).toBe(1);
    const [a, b] = await m.readConfig('routers');
    expect(a!.compactor).toEqual({ mode: 'always', policies: [], enabled: true });
    expect(b).not.toHaveProperty('compactor');
    expect((await readdir(join(home, 'config'))).some((f) => f.includes('bak-pre-compactor-enabled'))).toBe(true);
  });

  it('a block that already has the flag is not overwritten, even when off', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', { enabled: false, mode: 'always', policies: [] })]);
    expect(await m.migrateCompactorEnabled()).toBe(0);
    expect((await m.readConfig('routers'))[0]!.compactor).toEqual({ enabled: false, mode: 'always', policies: [] });
  });

  it('no block at all: nothing written, no backup', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a')]);
    expect(await m.migrateCompactorEnabled()).toBe(0);
    expect((await readdir(join(home, 'config'))).some((f) => f.includes('bak-'))).toBe(false);
  });

  it('runs once: a second startup changes nothing', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', { mode: 'never', policies: [] })]);
    let runs = 0;
    const step = async () => { runs++; await m.migrateCompactorEnabled(); };
    expect(await m.runOnce('compactor-enabled-rout-926', step)).toBe(true);
    expect(await m.runOnce('compactor-enabled-rout-926', step)).toBe(false);
    expect(runs).toBe(1);
  });
});
