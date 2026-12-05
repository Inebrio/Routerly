import { describe, it, expect, beforeEach } from 'vitest';
import Fastify from 'fastify';
import authPlugin from '../auth/auth.js';
import { initConfigDirs, readConfig, updateConfig, writeConfig } from './loader.js';
import { resetLastTouch, touchLastUsed } from './touch-last-used.js';

// Real-filesystem tests (no fs or loader mocks): the isolated ROUTERLY_HOME of
// test-setup.ts holds routers.json and experiments.json. They prove that a runtime
// save (PUT, verdict, token change) and the lastUsedAt touch of a request never
// overwrite each other (ROUT-1123). Touches are fire-and-forget, so each test drains
// them with a no-op updateConfig: the file queue is FIFO, so it finishes after them.

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const router = (tokens: string[]) => ({
  id: 'r1',
  name: 'Router',
  tokens: tokens.map((token, i) => ({ id: `t${i + 1}`, token, name: `token ${i + 1}`, permissions: ['completion'] })),
  members: [],
  models: [],
});

async function drain(): Promise<void> {
  await updateConfig('routers', (list) => list);
  await updateConfig('experiments', (list) => list);
}

async function buildApp() {
  const app = Fastify({ logger: false });
  await app.register(authPlugin);
  app.get('/v1/chat/completions', async (req: any) => ({ router: req.router.id }));
  await app.ready();
  return app;
}

const get = (token: string) => ({ method: 'GET' as const, url: '/v1/chat/completions', headers: { authorization: `Bearer ${token}` } });

beforeEach(async () => {
  await initConfigDirs();
  await writeConfig('routers', [router(['tok-1', 'tok-2'])] as any);
  await writeConfig('experiments', []);
  resetLastTouch();
});

describe('lastUsedAt and runtime saves share one write path (ROUT-1123)', () => {
  it('AC1: a router PUT saved during authenticated traffic is the final configuration', async () => {
    const app = await buildApp();
    const traffic = Promise.all(Array.from({ length: 20 }, (_, i) => app.inject(get(i % 2 ? 'tok-1' : 'tok-2'))));
    const put = updateConfig('routers', (list) =>
      list.map((r) => (r.id === 'r1' ? { ...r, name: 'Saved by PUT', models: ['m-put'] } : r)) as typeof list,
    );
    const [responses] = await Promise.all([traffic, put]);
    await drain();

    expect(responses.every((res) => res.statusCode === 200)).toBe(true);
    const [saved] = await readConfig('routers');
    expect(saved!.name).toBe('Saved by PUT');
    expect(saved!.models).toEqual(['m-put']);
    expect(saved!.tokens.map((t) => t.token)).toEqual(['tok-1', 'tok-2']);
    expect(saved!.tokens[0]!.lastUsedAt).toMatch(ISO);
    await app.close();
  });

  it('AC2: 100 parallel requests on two tokens mixed with 20 saves lose nothing and never fail', async () => {
    const app = await buildApp();
    const requests = Array.from({ length: 100 }, (_, i) => app.inject(get(i % 2 ? 'tok-1' : 'tok-2')));
    const puts = Array.from({ length: 10 }, (_, i) =>
      updateConfig('routers', (list) => list.map((r) => (r.id === 'r1' ? { ...r, description: `save ${i}` } : r))),
    );
    const appends = Array.from({ length: 10 }, (_, i) =>
      updateConfig('routers', (list) => [...list, { id: `extra-${i}`, name: `Extra ${i}`, tokens: [], members: [], models: [] }] as any),
    );
    const responses = await Promise.all(requests);
    await Promise.all([...puts, ...appends]);
    await drain();

    expect(responses.map((res) => res.statusCode)).toEqual(Array(100).fill(200));
    const routers = await readConfig('routers');
    expect(routers.map((r) => r.id).sort()).toEqual(['extra-0', 'extra-1', 'extra-2', 'extra-3', 'extra-4', 'extra-5', 'extra-6', 'extra-7', 'extra-8', 'extra-9', 'r1']);
    expect(routers.find((r) => r.id === 'r1')!.description).toMatch(/^save \d$/);
    expect(routers.find((r) => r.id === 'r1')!.tokens.every((t) => t.lastUsedAt && ISO.test(t.lastUsedAt))).toBe(true);
    await app.close();
  });

  it('AC3: a token revoked while its request is in flight does not come back', async () => {
    const app = await buildApp();
    const inflight = app.inject(get('tok-1'));
    await updateConfig('routers', (list) =>
      list.map((r) => (r.id === 'r1' ? { ...r, tokens: r.tokens.filter((t) => t.token !== 'tok-1') } : r)),
    );
    expect((await inflight).statusCode).toBe(200);
    await drain();

    const [saved] = await readConfig('routers');
    expect(saved!.tokens.map((t) => t.token)).toEqual(['tok-2']);
    await app.close();
  });

  it('AC3: a router deleted while its token is in use does not come back', async () => {
    const app = await buildApp();
    const inflight = app.inject(get('tok-2'));
    await updateConfig('routers', (list) => list.filter((r) => r.id !== 'r1'));
    await inflight;
    await drain();

    expect(await readConfig('routers')).toEqual([]);
    await app.close();
  });

  it('lastUsedAt is written at most once a minute per credential', async () => {
    const touch = () => touchLastUsed('routers', 'tok-1', (list, at) => {
      const t = list[0]?.tokens?.find((x) => x.token === 'tok-1');
      if (!t) return false;
      t.lastUsedAt = at;
      return true;
    });
    touch();
    await drain();
    const first = (await readConfig('routers'))[0]!.tokens[0]!.lastUsedAt;
    expect(first).toMatch(ISO);

    await updateConfig('routers', (list) => list.map((r) => ({ ...r, tokens: r.tokens.map((t) => ({ ...t, lastUsedAt: '2000-01-01T00:00:00.000Z' })) })));
    touch();
    await drain();
    expect((await readConfig('routers'))[0]!.tokens[0]!.lastUsedAt).toBe('2000-01-01T00:00:00.000Z');

    resetLastTouch();
    touch();
    await drain();
    expect((await readConfig('routers'))[0]!.tokens[0]!.lastUsedAt).toMatch(ISO);
  });
});

describe('experiments: token use, verdicts and edits share one write path (ROUT-1123 AC4)', () => {
  const experiment = {
    id: 'e1',
    name: 'Experiment',
    rotation: 'sticky',
    variants: [{ id: 'v1', routerId: 'r1', weight: 1 }],
    tokens: [{ id: 'et1', token: 'exp-tok', name: 'exp', permissions: ['completion'] }],
  };

  it('a token use, twenty verdicts and an edit saved together all survive', async () => {
    await writeConfig('experiments', [experiment] as any);
    touchLastUsed('experiments', 'exp-tok', (list, at) => {
      const t = list.find((e) => e.id === 'e1')?.tokens?.find((x) => x.token === 'exp-tok');
      if (!t) return false;
      t.lastUsedAt = at;
      return true;
    });
    const verdicts = Array.from({ length: 20 }, () =>
      updateConfig('experiments', (list) => {
        const idx = list.findIndex((e) => e.id === 'e1');
        const e = list[idx]!;
        const next = [...list];
        const prev = e.judgeScores?.v1;
        next[idx] = { ...e, judgeScores: { ...e.judgeScores, v1: { count: (prev?.count ?? 0) + 1, totalScore: (prev?.totalScore ?? 0) + 8, lastAt: new Date().toISOString() } } } as any;
        return next;
      }),
    );
    const edit = updateConfig('experiments', (list) => list.map((e) => (e.id === 'e1' ? { ...e, name: 'Renamed' } : e)));
    await Promise.all([...verdicts, edit]);
    await drain();

    const [saved] = await readConfig('experiments');
    expect(saved!.name).toBe('Renamed');
    expect(saved!.judgeScores?.v1?.count).toBe(20);
    expect(saved!.tokens[0]!.lastUsedAt).toMatch(ISO);
  });
});
