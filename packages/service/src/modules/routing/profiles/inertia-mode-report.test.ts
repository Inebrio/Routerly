import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let home: string;
const inertia = (enabled: boolean, config?: unknown) => ({ type: 'inertia', enabled, ...(config !== undefined ? { config } : {}) });
const router = (id: string, policies?: unknown[], extra: Record<string, unknown> = {}) => ({ id, name: `r-${id}`, models: [], ...(policies ? { policies } : {}), ...extra });
const profile = (id: string, policies: unknown[]) => ({ id, kind: 'routing', version: 1, label: `p-${id}`, builtin: false, policies, selector: 'argmax', fallbackStrategy: 'next-best' });
const cfg = (f: string) => join(home, 'config', f);
const put = (f: string, v: unknown) => writeFile(cfg(f), JSON.stringify(v));
const hash = async (f: string) => createHash('sha256').update(await readFile(f)).digest('hex');

async function load() {
  return import('./inertia-mode-report.js');
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rly-im-'));
  process.env['ROUTERLY_HOME'] = home;
  await mkdir(join(home, 'config'), { recursive: true });
  vi.resetModules();
});
afterEach(async () => { vi.restoreAllMocks(); await rm(home, { recursive: true, force: true }); delete process.env['ROUTERLY_HOME']; });

describe('reportInertiaWithoutMode (ROUT-1269)', () => {
  it('lists only enabled inertia without a valid mode, profiles once, and writes nothing', async () => {
    await put('routers.json', [
      router('bare', [inertia(true)]),
      router('ttl', [inertia(true, { ttlMinutes: 10 })]),
      router('off', [inertia(false)]),
      router('always', [inertia(true, { mode: 'always' })]),
      router('savings', [inertia(true, { mode: 'savings' })]),
      router('bogus', [inertia(true, { mode: 'bogus' })]),
      router('null', [inertia(true, null)]),
      router('arr', [inertia(true, [])]),
      router('str', [inertia(true, 'x')]),
      router('none', [{ type: 'cheapest', enabled: true }]),
      router('a', undefined, { routingProfileId: 'shared' }),
      router('b', undefined, { routingProfileId: 'shared' }),
    ]);
    await put('profiles.json', [profile('shared', [inertia(true)]), profile('ok', [inertia(true, { mode: 'savings' })])]);
    await mkdir(join(home, 'data'), { recursive: true });
    const cache = join(home, 'data', 'conversation-cache.json');
    await writeFile(cache, '{"x":1}');
    const before = await Promise.all([cfg('routers.json'), cfg('profiles.json'), cache].map(hash));

    const m = await load();
    const r = await m.reportInertiaWithoutMode();
    expect(r.routers.map(x => x.id)).toEqual(['bare', 'ttl', 'bogus', 'null', 'arr', 'str']);
    expect(r.profiles).toEqual([{ id: 'shared', label: 'p-shared' }]);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await m.logInertiaWithoutMode();
    const lines = log.mock.calls.map(c => String(c[0]));
    expect(lines).toHaveLength(7);
    expect(lines[0]).toBe('[startup] inertia: enabled without mode on profile p-shared (shared), scores only');
    expect(lines).toContain('[startup] inertia: enabled without mode on router r-bare (bare), scores only');

    expect(await Promise.all([cfg('routers.json'), cfg('profiles.json'), cache].map(hash))).toEqual(before);
  });

  it('no inertia entries, or no files: no lines', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const m = await load();
    await m.logInertiaWithoutMode();
    await put('routers.json', [router('x', [{ type: 'cheapest', enabled: true }])]);
    await put('profiles.json', []);
    await m.logInertiaWithoutMode();
    expect(log.mock.calls.filter(c => String(c[0]).includes('inertia'))).toHaveLength(0);
  });

  it('an unreadable file warns and does not throw', async () => {
    await writeFile(cfg('routers.json'), '{not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const m = await load();
    await expect(m.logInertiaWithoutMode()).resolves.toBeUndefined();
    expect(warn.mock.calls.some(c => String(c[0]).includes('inertia: mode check skipped'))).toBe(true);
  });
});
