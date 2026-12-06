import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelInstance, RouterConfig } from '@routerly/shared';

vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn(async () => {}) }));

let home: string;
const inst = (id: string, capabilities?: ModelInstance['capabilities'], upstreamModelId = id): ModelInstance =>
  ({ id, connectionId: 'c1', upstreamModelId, contextWindow: 0, ...(capabilities ? { capabilities } : {}) }) as ModelInstance;

async function load() {
  const loader = await import('./loader.js');
  const mig = await import('./migrate-model-kind.js');
  const once = await import('./run-once.js');
  const audit = await import('../audit/logger.js');
  return { ...loader, ...mig, ...once, logAudit: audit.logAudit };
}

const backups = async () => (await readdir(join(home, 'config'))).filter(f => f.includes('bak-pre-model-kind'));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rly-mk-'));
  process.env['ROUTERLY_HOME'] = home;
  await mkdir(join(home, 'config'), { recursive: true });
  vi.resetModules();
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); delete process.env['ROUTERLY_HOME']; });

describe('migrateModelKind (ROUT-1106)', () => {
  it('an embedding id without flag becomes embedding; declared flags, decision and chat models are untouched; backup and usages', async () => {
    const m = await load();
    await m.writeConfig('instances', [
      inst('openai/text-embedding-3-small', { tools: false }, 'text-embedding-3-small'),
      inst('emb-off', { embedding: false }, 'text-embedding-3-large'),
      inst('emb-dec', { decision: true }, 'nomic-embed-text'),
      inst('gpt-4o'),
    ]);
    await m.writeConfig('routers', [{ id: 'r1', name: 'Main', models: [{ modelId: 'openai/text-embedding-3-small' }] } as unknown as RouterConfig]);
    const res = await m.migrateModelKind();
    expect(res.changed).toEqual(['openai/text-embedding-3-small']);
    expect(res.usages.map(u => u.id)).toEqual(['r1']);
    const [a, b, c, d] = await m.readConfig('instances');
    expect(a!.capabilities).toEqual({ tools: false, embedding: true });
    expect(b!.capabilities).toEqual({ embedding: false });
    expect(c!.capabilities).toEqual({ decision: true });
    expect(d!.capabilities).toBeUndefined();
    expect(await backups()).toHaveLength(1);
    expect(m.logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'config:migrate', details: expect.objectContaining({ migration: 'model-kind-embedding-rout-1106', embedding: ['openai/text-embedding-3-small'], usages: [expect.objectContaining({ id: 'r1', type: 'router' })] }) }));
  });

  it('is idempotent: a second run changes nothing and makes no backup; runOnce runs it once', async () => {
    const m = await load();
    await m.writeConfig('instances', [inst('text-embedding-3-small')]);
    expect(await m.runOnce(m.MODEL_KIND_MIGRATION_ID, async () => { await m.migrateModelKind(); })).toBe(true);
    expect(await m.runOnce(m.MODEL_KIND_MIGRATION_ID, async () => { await m.migrateModelKind(); })).toBe(false);
    expect((await m.migrateModelKind()).changed).toEqual([]);
    expect(await backups()).toHaveLength(1);
    expect((await m.readConfig('instances'))[0]!.capabilities).toEqual({ embedding: true });
  });

  it('no instances: nothing to do, no backup', async () => {
    const m = await load();
    expect((await m.migrateModelKind()).changed).toEqual([]);
    expect(await backups()).toHaveLength(0);
  });
});
