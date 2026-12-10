import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The incident of ROUT-1039 end to end: dashboard saves through the real HTTP routes
// (validation, revision, lock) while the router's tokens are in use (authPlugin and its
// lastUsedAt touch). Real file system: the isolated ROUTERLY_HOME of test-setup.ts.
vi.mock('../auth/jwt.js', () => ({ createSessionToken: () => 'jwt', verifyToken: () => ({ sub: 'u1' }), generateRawToken: () => 'raw' }));
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }));
vi.mock('../update-checker/update-checker.js', () => ({
  updateChecker: { getLastResult: vi.fn(() => null), check: vi.fn(), getAvailableReleases: vi.fn(() => []), updateChannel: vi.fn() },
}));
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }));
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(), compare: vi.fn() } }));

import Fastify from 'fastify';
import authPlugin from '../auth/auth.js';
import { apiRoutes } from './api.js';
import { initConfigDirs, readConfig, updateConfig, writeConfig } from '../config/loader.js';
import { resetLastTouch } from '../config/touch-last-used.js';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const TOKENS = Array.from({ length: 10 }, (_, i) => `tok-${i}`);
const session = { authorization: 'Bearer session' };

let app: Awaited<ReturnType<typeof build>>;
async function build() {
  const a = Fastify({ logger: false });
  await a.register(authPlugin);
  await a.register(apiRoutes);
  a.post('/v1/chat/completions', async (req) => ({ router: req.router.id }));
  await a.ready();
  return a;
}

const completion = (i: number) =>
  app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: `Bearer ${TOKENS[i % TOKENS.length]}` }, payload: { model: 'auto', messages: [] } });
const api = (method: 'GET' | 'PUT', url: string, payload?: object) =>
  app.inject({ method, url, headers: session, ...(payload ? { payload } : {}) });
// Touches are fire-and-forget; the file queue is FIFO, so a no-op update finishes after them.
const drain = () => updateConfig('routers', (list) => list);

beforeEach(async () => {
  await initConfigDirs();
  await writeConfig('users', [{ id: 'u1', email: 'u1@x', roleId: 'role', routerIds: [] }] as never);
  await writeConfig('roles', [{ id: 'role', name: 'role', permissions: ['router:read', 'router:write'] }] as never);
  await writeConfig('connections', [{ id: 'c1', label: 'Pay', providerId: 'openai', enabled: true }] as never);
  await writeConfig('instances', ['m-old', 'm-new', 'm-judge', 'm-1', 'm-2'].map((id) => ({ id, connectionId: 'c1', upstreamModelId: id })) as never);
  await writeConfig('routers', [{
    id: 'r1', slug: 'development', name: 'Development', timeoutMs: 1000,
    models: [{ modelId: 'm-old' }],
    policies: [{ type: 'health', enabled: true }],
    tokens: TOKENS.map((token, i) => ({ id: `t${i}`, token, name: `token ${i}`, createdAt: '2026-01-01T00:00:00.000Z', permissions: ['completion'] })),
    members: [],
  }] as never);
  resetLastTouch();
  app = await build();
});
afterEach(async () => { await app.close(); });

describe('router saves under token traffic (ROUT-1039)', () => {
  it('AC1: a PUT /api/routers/:id saved during token traffic is the final configuration', async () => {
    const before = (await api('GET', '/api/routers/r1')).json();
    const firstHalf = Array.from({ length: 20 }, (_, i) => completion(i));
    const put = api('PUT', '/api/routers/r1', {
      revision: before.revision,
      models: [{ modelId: 'm-new' }, { modelId: 'm-judge' }],
      policies: [{ type: 'cheapest', enabled: true }, { type: 'health', enabled: true }],
    });
    const secondHalf = Array.from({ length: 20 }, (_, i) => completion(i + 20));
    const [saved, ...responses] = await Promise.all([put, ...firstHalf, ...secondHalf]);
    await drain();

    expect(saved!.statusCode).toBe(200);
    expect(responses.map((r) => r.statusCode)).toEqual(Array(40).fill(200));
    const final = (await api('GET', '/api/routers/r1')).json();
    expect(final.models.map((m: { modelId: string }) => m.modelId)).toEqual(['m-new', 'm-judge']);
    expect(final.policies).toEqual([{ type: 'cheapest', enabled: true }, { type: 'health', enabled: true }]);
    // Token use never moves the revision: the dashboard's next save is not a false conflict.
    expect(final.revision).toBe(saved!.json().revision);
    const stored = (await readConfig('routers'))[0]!;
    expect(stored.models.map((m) => m.modelId)).toEqual(['m-new', 'm-judge']);
    expect(stored.tokens.map((t) => t.token)).toEqual(TOKENS);
    expect(stored.tokens.every((t) => ISO.test(t.lastUsedAt ?? ''))).toBe(true);
  });

  it('AC2: 100 parallel requests on two tokens mixed with 10 PUT router and 10 PUT profiles lose nothing', async () => {
    const requests = Array.from({ length: 100 }, (_, i) => completion(i % 2));
    const routerSaves = Array.from({ length: 10 }, (_, i) => api('PUT', '/api/routers/r1', { name: `save ${i}` }));
    const profileSaves = Array.from({ length: 10 }, () => api('PUT', '/api/routers/r1/profiles', { security: null }));
    const [responses, saves] = await Promise.all([Promise.all(requests), Promise.all([...routerSaves, ...profileSaves])]);
    await drain();

    expect(responses.map((r) => r.statusCode)).toEqual(Array(100).fill(200));
    expect(saves.map((r) => r.statusCode)).toEqual(Array(20).fill(200));
    const final = (await api('GET', '/api/routers/r1')).json();
    expect(final.name).toMatch(/^save \d$/);
    expect(final.models.map((m: { modelId: string }) => m.modelId)).toEqual(['m-old']);
    const stored = (await readConfig('routers'))[0]!;
    expect(stored.tokens.map((t) => t.token)).toEqual(TOKENS);
    expect(ISO.test(stored.tokens[0]!.lastUsedAt ?? '') && ISO.test(stored.tokens[1]!.lastUsedAt ?? '')).toBe(true);
  });

  it('AC2: 100 parallel token requests during 10 chained dashboard-style saves (router and profiles) lose nothing', async () => {
    let revision = (await api('GET', '/api/routers/r1')).json().revision as string;
    const saves = (async () => {
      const codes: number[] = [];
      for (let i = 0; i < 10; i++) {
        resetLastTouch(); // every token touches again between saves
        const res = i % 3 === 2
          ? await api('PUT', '/api/routers/r1/profiles', { revision, security: null })
          : await api('PUT', '/api/routers/r1', { revision, name: `save ${i}`, models: [{ modelId: i % 2 ? 'm-1' : 'm-2' }] });
        codes.push(res.statusCode);
        revision = res.json().revision;
      }
      return codes;
    })();
    const traffic = Promise.all(Array.from({ length: 100 }, (_, i) => completion(i)));
    const [codes, responses] = await Promise.all([saves, traffic]);
    await drain();

    expect(codes).toEqual(Array(10).fill(200));
    expect(responses.map((r) => r.statusCode)).toEqual(Array(100).fill(200));
    const final = (await api('GET', '/api/routers/r1')).json();
    // Profiles saves are i = 2, 5, 8: the last save is the router save i = 9.
    expect(final.name).toBe('save 9');
    expect(final.models.map((m: { modelId: string }) => m.modelId)).toEqual(['m-1']);
    expect(final.revision).toBe(revision);
    const stored = (await readConfig('routers'))[0]!;
    expect(stored.tokens.map((t) => t.token)).toEqual(TOKENS);
    expect(stored.tokens.every((t) => ISO.test(t.lastUsedAt ?? ''))).toBe(true);
  });

  it('a save from a page loaded before another save is refused (409), even under traffic, and the newer save stays', async () => {
    const stale = (await api('GET', '/api/routers/r1')).json().revision as string;
    const fresh = await api('PUT', '/api/routers/r1', { revision: stale, models: [{ modelId: 'm-new' }] });
    expect(fresh.statusCode, fresh.body).toBe(200);
    const [late, ...responses] = await Promise.all([
      api('PUT', '/api/routers/r1', { revision: stale, models: [{ modelId: 'm-old' }] }),
      ...Array.from({ length: 20 }, (_, i) => completion(i)),
    ]);
    await drain();

    expect(late!.statusCode).toBe(409);
    expect(late!.json()).toMatchObject({ error: 'revision_conflict', revision: fresh.json().revision });
    expect(responses.every((r) => r.statusCode === 200)).toBe(true);
    expect((await api('GET', '/api/routers/r1')).json().models.map((m: { modelId: string }) => m.modelId)).toEqual(['m-new']);
  });
});
