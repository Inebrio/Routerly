import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OptimizerProfile, RouterConfig } from '@routerly/shared';

let home: string;
const on = [{ id: 'rtk', enabled: true }];
const off = [{ id: 'rtk', enabled: false }];
const router = (id: string, extra: Partial<RouterConfig> = {}): RouterConfig =>
  ({ id, name: id, ...extra }) as unknown as RouterConfig;
const optimizerOverlay = {
  id: 'opt-1',
  kind: 'optimizer',
  version: 1,
  label: 'My optimizers',
  builtin: false,
  optimizers: { steps: on },
} as unknown as OptimizerProfile;

async function load() {
  const loader = await import('../../config/loader.js');
  const mig = await import('./migrate-optimizers-enabled.js');
  return { ...loader, ...mig };
}
const backups = async () => (await readdir(join(home, 'config'))).filter(f => f.includes('bak-pre-optimizers-enabled'));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rly-opt-en-'));
  process.env['ROUTERLY_HOME'] = home;
  await mkdir(join(home, 'config'), { recursive: true });
  vi.resetModules();
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  delete process.env['ROUTERLY_HOME'];
});

describe('migrateOptimizersEnabled (ROUT-923)', () => {
  it('a router with a bound optimizer profile gets the switch on', async () => {
    const m = await load();
    await m.writeConfig('profiles', [optimizerOverlay as never]);
    await m.writeConfig('routers', [router('a', { optimizerProfileId: 'opt-1' })]);
    expect(await m.migrateOptimizersEnabled()).toBe(1);
    expect((await m.readConfig('routers'))[0]!.optimizersEnabled).toBe(true);
    expect((await backups()).length).toBe(1);
  });

  it('a router with an enabled inline step gets the switch on; its steps are kept', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', { optimizers: { steps: on } as never })]);
    expect(await m.migrateOptimizersEnabled()).toBe(1);
    const [r] = await m.readConfig('routers');
    expect(r!.optimizersEnabled).toBe(true);
    expect(r!.optimizers).toEqual({ steps: on });
  });

  it('only disabled inline steps: no effect today, the field is not written', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', { optimizers: { steps: off } as never })]);
    expect(await m.migrateOptimizersEnabled()).toBe(0);
    expect((await m.readConfig('routers'))[0]!.optimizersEnabled).toBeUndefined();
    expect((await backups()).length).toBe(0);
  });

  it('profile mode with no profile (null) runs nothing: not switched on, even with saved steps', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', { optimizerProfileId: null, optimizers: { steps: on } as never })]);
    expect(await m.migrateOptimizersEnabled()).toBe(0);
    expect((await m.readConfig('routers'))[0]!.optimizersEnabled).toBeUndefined();
  });

  it('an unresolved profile id counts only when inline steps run today', async () => {
    const m = await load();
    await m.writeConfig('routers', [
      router('ghost-only', { optimizerProfileId: 'ghost' }),
      router('ghost-inline', { optimizerProfileId: 'ghost', optimizers: { steps: on } as never }),
    ]);
    expect(await m.migrateOptimizersEnabled()).toBe(1);
    const [only, inline] = await m.readConfig('routers');
    expect(only!.optimizersEnabled).toBeUndefined();
    expect(inline!.optimizersEnabled).toBe(true);
  });

  it('never overwrites a value already present, including an explicit false', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', { optimizersEnabled: false, optimizers: { steps: on } as never })]);
    expect(await m.migrateOptimizersEnabled()).toBe(0);
    expect((await m.readConfig('routers'))[0]!.optimizersEnabled).toBe(false);
    expect((await backups()).length).toBe(0);
  });

  it('a second run changes nothing', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', { optimizers: { steps: on } as never })]);
    expect(await m.migrateOptimizersEnabled()).toBe(1);
    expect(await m.migrateOptimizersEnabled()).toBe(0);
  });

  it('no routers file: nothing to do and no backup', async () => {
    const m = await load();
    expect(await m.migrateOptimizersEnabled()).toBe(0);
    expect((await backups()).length).toBe(0);
  });
});
