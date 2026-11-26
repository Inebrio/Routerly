import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RouterConfig, RoutingPolicy, RoutingProfile } from '@routerly/shared';

let home: string;
const cheap: RoutingPolicy = { type: 'cheapest', enabled: true };
const REQUIRED = { type: 'model-preference', enabled: true, config: { required: true } };
const router = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, name: id, models: [], honorRequestedModel: true, ...extra }) as unknown as RouterConfig;
const plain = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, models: [], ...extra }) as unknown as RouterConfig;
const profile = (id: string, policies: RoutingPolicy[] = [cheap]) =>
  ({ id, kind: 'routing', version: 1, label: id, builtin: false, policies, selector: 'argmax', fallbackStrategy: 'next-best' }) as RoutingProfile;

async function load() {
  const loader = await import('../../config/loader.js');
  const mig = await import('./migrate-client-model.js');
  const routers = async () => Object.fromEntries((await loader.readConfig('routers')).map(r => [r.id, r]));
  const profiles = async () => (await loader.readConfig('profiles')) as RoutingProfile[];
  return { ...loader, ...mig, routers, profiles };
}
const backups = async () => (await readdir(join(home, 'config'))).filter(f => f.includes('bak-pre-honor-requested-model'));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rly-cm-'));
  process.env['ROUTERLY_HOME'] = home;
  await mkdir(join(home, 'config'), { recursive: true });
  vi.resetModules();
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); delete process.env['ROUTERLY_HOME']; });

describe('migrateClientModelOption (ROUT-905)', () => {
  it('custom policies: model-preference goes on top; without policies the default preset is materialised', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('own', { policies: [cheap] }), router('bare'), router('orphan', { routingProfileId: 'gone' })]);
    expect(await m.migrateClientModelOption()).toBe(3);
    const r = await m.routers();
    expect(r['own']!.policies).toEqual([REQUIRED, cheap]);
    for (const id of ['bare', 'orphan']) {
      expect(r[id]!.policies![0]).toEqual(REQUIRED);
      expect(r[id]!.policies!.map(p => p.type)).toEqual(['model-preference', 'health', 'performance', 'cheapest', 'capability']);
    }
    expect(JSON.stringify(r)).not.toContain('honorRequestedModel');
    expect(await backups()).toHaveLength(1);
  });

  it('an enabled model-preference keeps its place and bonus; a disabled one moves to the top', async () => {
    const m = await load();
    await m.writeConfig('routers', [
      router('on', { policies: [cheap, { type: 'model-preference', enabled: true, config: { bonus: 0.4 } }] }),
      router('off', { policies: [cheap, { type: 'model-preference', enabled: false }] }),
    ]);
    await m.migrateClientModelOption();
    const r = await m.routers();
    expect(r['on']!.policies).toEqual([cheap, { type: 'model-preference', enabled: true, config: { bonus: 0.4, required: true } }]);
    expect(r['off']!.policies).toEqual([REQUIRED, cheap]);
  });

  it('a user profile used only by such routers is edited in place, version bumped once', async () => {
    const m = await load();
    await m.writeConfig('profiles', [profile('mine')]);
    await m.writeConfig('routers', [router('a', { routingProfileId: 'mine' }), router('b', { routingProfileId: 'mine' })]);
    await m.migrateClientModelOption();
    const p = await m.profiles();
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ id: 'mine', version: 2, policies: [REQUIRED, cheap] });
    expect((await m.routers())['a']).toMatchObject({ routingProfileId: 'mine' });
    expect(await backups()).toHaveLength(2);
  });

  it('a shared user profile and a built-in are cloned once; routers without the option stay as they were', async () => {
    const m = await load();
    const keep = [plain('p1', { routingProfileId: 'shared' }), plain('p2', { routingProfileId: 'coding', honorRequestedModel: false, policies: [cheap] })];
    await m.writeConfig('profiles', [profile('shared')]);
    await m.writeConfig('routers', [
      router('s', { routingProfileId: 'shared' }), router('c1', { routingProfileId: 'coding' }), router('c2', { routingProfileId: 'coding' }), ...keep,
    ]);
    await m.migrateClientModelOption();
    const [original, ...clones] = await m.profiles();
    expect(original).toEqual(profile('shared'));
    expect(clones.map(c => [c.baseId, c.label, c.version])).toEqual([['shared', 'shared · client model', 1], ['coding', 'Coding · client model', 1]]);
    for (const c of clones) expect(c.policies.filter(p => p.type === 'model-preference')).toEqual([expect.objectContaining(REQUIRED)]);
    // coding already has model-preference enabled in second place: it stays there
    expect(clones[1]!.policies[1]).toEqual(REQUIRED);
    const r = await m.routers();
    expect(r['s']!.routingProfileId).toBe(clones[0]!.id);
    expect(r['c1']!.routingProfileId).toBe(clones[1]!.id);
    expect(r['c2']!.routingProfileId).toBe(clones[1]!.id);
    expect(r['p1']).toEqual(keep[0]);
    expect(r['p2']).toEqual(plain('p2', { routingProfileId: 'coding', policies: [cheap] }));
  });

  it('passthrough, orchestrator and false only lose the key; a profile that already requires is not touched', async () => {
    const m = await load();
    const ready = profile('ready', [REQUIRED as RoutingPolicy]);
    await m.writeConfig('profiles', [ready]);
    await m.writeConfig('routers', [
      router('pt', { kind: 'passthrough', policies: [cheap] }), router('orc', { kind: 'orchestrator' }),
      router('no', { honorRequestedModel: false, policies: [cheap] }), router('ok', { routingProfileId: 'ready' }),
    ]);
    expect(await m.migrateClientModelOption()).toBe(4);
    const r = await m.routers();
    expect(r['pt']).toEqual(plain('pt', { kind: 'passthrough', policies: [cheap] }));
    expect(r['orc']).toEqual(plain('orc', { kind: 'orchestrator' }));
    expect(r['no']).toEqual(plain('no', { policies: [cheap] }));
    expect(r['ok']).toEqual(plain('ok', { routingProfileId: 'ready' }));
    expect(await m.profiles()).toEqual([ready]);
    expect(await backups()).toHaveLength(1);
  });

  it('a second run changes nothing and makes no backup', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('c', { routingProfileId: 'coding' })]);
    await m.migrateClientModelOption();
    const before = [await m.routers(), await m.profiles(), await backups()];
    expect(await m.migrateClientModelOption()).toBe(0);
    expect([await m.routers(), await m.profiles(), await backups()]).toEqual(before);
  });

  it('interrupted between profiles and routers: the rerun reuses the clone and does not bump twice', async () => {
    const m = await load();
    const rs = [router('c', { routingProfileId: 'coding' }), router('x', { routingProfileId: 'mine' })];
    await m.writeConfig('profiles', [profile('mine')]);
    await m.writeConfig('routers', rs);
    await m.migrateClientModelOption();
    const written = await m.profiles();
    await m.writeConfig('routers', rs); // routers never written
    await m.migrateClientModelOption();
    expect(await m.profiles()).toEqual(written);
    const clone = written.find(p => p.baseId === 'coding')!;
    expect((await m.routers())['c']!.routingProfileId).toBe(clone.id);
    expect((await m.routers())['x']!.routingProfileId).toBe('mine');
  });

  it('fresh install: nothing to do, no files written', async () => {
    const m = await load();
    expect(await m.migrateClientModelOption()).toBe(0);
    expect(await backups()).toEqual([]);
  });
});
