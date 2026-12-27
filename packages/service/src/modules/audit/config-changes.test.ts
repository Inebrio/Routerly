import { describe, it, expect, vi, afterEach } from 'vitest';

const { mockReadConfig, mockWriteConfig } = vi.hoisted(() => ({
  mockReadConfig: vi.fn(),
  mockWriteConfig: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../config/loader.js', async () => {
  const { updateConfigVia } = await import('../../test-support/update-config.js');
  return { readConfig: mockReadConfig, writeConfig: mockWriteConfig, updateConfig: updateConfigVia(mockReadConfig, mockWriteConfig) };
});

import { diffConfig, recordChange, ROUTER_CHANGE_FIELDS, SETTINGS_CHANGE_FIELDS } from './config-changes.js';
import { logAudit } from './logger.js';

afterEach(() => vi.clearAllMocks());

describe('diffConfig', () => {
  it('records only changed fields with before and after, absent as null', () => {
    const changes = diffConfig({ name: 'a', timeoutMs: 1, policies: [{ t: 1 }] }, { name: 'b', timeoutMs: 1, policies: [{ t: 1 }], autoRouting: false }, ROUTER_CHANGE_FIELDS);
    expect(changes).toEqual([{ field: 'name', before: 'a', after: 'b' }, { field: 'autoRouting', before: null, after: false }]);
  });
  it('compares deeply and treats missing and undefined alike', () => {
    expect(diffConfig({ policies: [{ a: { b: 1 } }], x: undefined }, { policies: [{ a: { b: 1 } }] }, ROUTER_CHANGE_FIELDS)).toEqual([]);
  });
  it('does not record defaults and off values a save writes without the user changing them', () => {
    const before = { name: 'a' };
    const after = { name: 'b', autoRouting: true, timeoutMs: 30000, traceContent: false, quotaPriority: false, optimizers: [] };
    expect(diffConfig(before, after, ROUTER_CHANGE_FIELDS)).toEqual([{ field: 'name', before: 'a', after: 'b' }]);
    expect(diffConfig({ autoRouting: false }, { autoRouting: true }, ROUTER_CHANGE_FIELDS)).toEqual([{ field: 'autoRouting', before: false, after: true }]);
    expect(diffConfig({}, { integrations: [] }, SETTINGS_CHANGE_FIELDS)).toEqual([]);
    expect(diffConfig({ traceContent: true }, { traceContent: false }, ROUTER_CHANGE_FIELDS)).toEqual([{ field: 'traceContent', before: true, after: false }]);
  });
  it('never records tokens, members, ids or derived fields', () => {
    const changes = diffConfig({ tokens: [{ token: 'sk-rt-secret' }], id: '1' }, { tokens: [], id: '2', members: [{ x: 1 }], playgroundPresets: [1], effectiveRouting: {}, slug: 's' }, ROUTER_CHANGE_FIELDS);
    expect(changes).toEqual([]);
  });
  it('names secret settings without values', () => {
    const changes = diffConfig(
      { notifications: { channels: [{ apiKey: 'old-secret' }] }, prometheusAuthToken: 'p-old', port: 1 },
      { notifications: { channels: [{ apiKey: 'new-secret' }] }, prometheusAuthToken: 'p-new', integrations: [{ apiKey: 'k' }], port: 2 },
      SETTINGS_CHANGE_FIELDS);
    expect(changes).toContainEqual({ field: 'port', before: 1, after: 2 });
    expect(changes).toContainEqual({ field: 'notifications', redacted: true });
    expect(changes).toContainEqual({ field: 'prometheusAuthToken', redacted: true });
    expect(changes).toContainEqual({ field: 'integrations', redacted: true });
    expect(JSON.stringify(changes)).not.toMatch(/secret|p-old|p-new|"k"/);
  });
  it('tells a router profile field missing (custom) from null (no profile) (ROUT-1236)', () => {
    expect(diffConfig({}, { optimizerProfileId: null }, ROUTER_CHANGE_FIELDS)).toEqual([{ field: 'optimizerProfileId', before: 'custom', after: null }]);
    expect(diffConfig({ securityProfileId: null }, { securityProfileId: 's1' }, ROUTER_CHANGE_FIELDS)).toEqual([{ field: 'securityProfileId', before: null, after: 's1' }]);
    expect(diffConfig({ routingProfileId: 'auto' }, {}, ROUTER_CHANGE_FIELDS)).toEqual([{ field: 'routingProfileId', before: 'auto', after: 'custom' }]);
    expect(diffConfig({ name: 'a' }, { name: 'a' }, ROUTER_CHANGE_FIELDS)).toEqual([]);
  });
  it('treats a field missing from the allowlist as a name-only change', () => {
    expect(diffConfig({}, { brandNew: 'secret' }, ROUTER_CHANGE_FIELDS)).toEqual([{ field: 'brandNew', redacted: true }]);
  });
});

describe('recordChange', () => {
  const req = (authVia?: object) => ({ method: 'PUT', url: '/api/routers/r1', dashUser: { id: 'u1', email: 'a@b.c' }, ...(authVia ? { authVia } : {}) }) as never;
  it('writes changes, via and tokenId, and returns the entry id', async () => {
    mockReadConfig.mockResolvedValue([]);
    const id = await recordChange(req({ via: 'api_token', tokenId: 't1' }), 'router:update', { id: 'r1' }, [{ field: 'name', before: 'a', after: 'b' }]);
    const [, written] = mockWriteConfig.mock.calls[0]!;
    expect(written[0]).toMatchObject({ id, action: 'router:update', details: { id: 'r1', via: 'api_token', tokenId: 't1', changes: [{ field: 'name', before: 'a', after: 'b' }] } });
  });
  it('without differences writes no changes and returns no id; via defaults to session', async () => {
    mockReadConfig.mockResolvedValue([]);
    const id = await recordChange(req(), 'router:update', { id: 'r1' }, []);
    expect(id).toBeUndefined();
    const [, written] = mockWriteConfig.mock.calls[0]!;
    expect(written[0].details).toEqual({ id: 'r1', via: 'session' });
  });
});

describe('pruning', () => {
  it('over the cap, the oldest access_token:use entries fall first and a change entry stays', async () => {
    const now = new Date().toISOString();
    const base = { userId: 'u', email: 'e', endpoint: 'x', result: 'success' as const, timestamp: now };
    const existing = [
      { ...base, id: 'change', action: 'router:update', details: { changes: [{ field: 'name' }] } },
      ...Array.from({ length: 9999 }, (_, i) => ({ ...base, id: `u${i}`, action: 'access_token:use' })),
    ];
    mockReadConfig.mockResolvedValue(existing);
    await logAudit({ userId: 'u', email: 'e', endpoint: 'x', action: 'model:create', result: 'success' });
    const written = mockWriteConfig.mock.calls[0]![1] as Array<{ id: string }>;
    expect(written).toHaveLength(10000);
    expect(written.map(e => e.id)).toContain('change');
    expect(written.map(e => e.id)).not.toContain('u0');
  });
});
