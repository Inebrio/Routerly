import { describe, it, expect } from 'vitest';
import { PASSTHROUGH_MODEL_ID, type RouterConfig } from '@routerly/shared';
import { cloneRouterConfig, routerNameTaken } from './router-clone.js';

const src = (extra: Partial<RouterConfig> = {}): RouterConfig => ({
  id: 'src', name: 'Source', tokens: [], members: [], models: [{ modelId: 'a/b' }], ...extra,
});
const opts = { name: 'Copy', userId: 'u1' };

describe('cloneRouterConfig', () => {
  it('builds new id, name, one token and the cloner as only member', () => {
    const { router, rawToken } = cloneRouterConfig(src({ tokens: [{ id: 't', token: 'sk-old', createdAt: 'x' }], members: [{ userId: 'z', role: 'viewer', origin: 'assigned' } as never] }), opts);
    expect(router.id).not.toBe('src');
    expect(router.name).toBe('Copy');
    expect(router.tokens).toHaveLength(1);
    expect(router.tokens[0]!.token).toBe(rawToken);
    expect(rawToken).not.toBe('sk-old');
    expect(router.tokens[0]).not.toHaveProperty('limits');
    expect(router.members).toEqual([{ userId: 'u1', role: 'admin', origin: 'creator' }]);
  });

  it('copies a minimal source without making any optional field appear', () => {
    const { router } = cloneRouterConfig(src(), opts);
    expect(Object.keys(router).sort()).toEqual(['id', 'members', 'models', 'name', 'tokens']);
  });

  it('leaves out revision, effectiveRouting and routingWarnings, however they were stored', () => {
    const { router } = cloneRouterConfig(src({ revision: 'r', effectiveRouting: {} as never, routingWarnings: [{}] as never }), opts);
    expect(router).not.toHaveProperty('revision');
    expect(router).not.toHaveProperty('effectiveRouting');
    expect(router).not.toHaveProperty('routingWarnings');
  });

  it('copies the rest deeply, keeping switched-off values as they are', () => {
    const source = src({ traceContent: false, optimizersEnabled: false, notifications: { channels: ['c'] }, policies: [{ type: 'p' } as never] });
    const { router } = cloneRouterConfig(source, opts);
    expect(router.traceContent).toBe(false);
    expect(router.optimizersEnabled).toBe(false);
    expect(router).not.toHaveProperty('quotaLastResort');
    router.notifications!.channels.push('d');
    (router.policies![0] as { type: string }).type = 'changed';
    expect(source.notifications!.channels).toEqual(['c']);
    expect((source.policies![0] as { type: string }).type).toBe('p');
  });

  it('issueToken false: no token', () => {
    const { router, rawToken } = cloneRouterConfig(src(), { ...opts, issueToken: false });
    expect(router.tokens).toEqual([]);
    expect(rawToken).toBeUndefined();
  });

  it('passthrough: slug only when given, no token without a real model, token with one, exceptions copied', () => {
    const pt = src({ kind: 'passthrough', slug: 'old', models: [{ modelId: PASSTHROUGH_MODEL_ID }], exceptions: [{ id: 'e1' } as never] });
    const a = cloneRouterConfig(pt, { ...opts, slug: 'new' });
    expect(a.router.slug).toBe('new');
    expect(a.router.tokens).toEqual([]);
    expect(a.router.exceptions).toEqual([{ id: 'e1' }]);
    const b = cloneRouterConfig({ ...pt, models: [{ modelId: PASSTHROUGH_MODEL_ID }, { modelId: 'a/b' }] }, { ...opts, slug: 'new' });
    expect(b.router.tokens).toHaveLength(1);
    expect(cloneRouterConfig(src(), { ...opts, slug: 'ignored' }).router).not.toHaveProperty('slug');
  });

  it('orchestrator: candidates are copied as they are', () => {
    const { router } = cloneRouterConfig(src({ kind: 'orchestrator', models: [], candidates: [{ routerId: 'x' }] }), opts);
    expect(router.kind).toBe('orchestrator');
    expect(router.candidates).toEqual([{ routerId: 'x' }]);
  });
});

describe('routerNameTaken', () => {
  const routers = [src({ id: 'a', name: ' Main ' }), src({ id: 'b', name: 'Pt', kind: 'passthrough' })];
  it('ignores case and space, within the scope only', () => {
    expect(routerNameTaken(routers, 'main', undefined)).toBe(true);
    expect(routerNameTaken(routers, 'main', 'orchestrator')).toBe(true);
    expect(routerNameTaken(routers, 'main', 'passthrough')).toBe(false);
    expect(routerNameTaken(routers, 'PT', 'passthrough')).toBe(true);
    expect(routerNameTaken(routers, 'PT', 'router')).toBe(false);
  });
  it('leaves out the router being edited', () => {
    expect(routerNameTaken(routers, 'Main', 'router', 'a')).toBe(false);
  });
});
