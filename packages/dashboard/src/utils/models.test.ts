import { describe, it, expect } from 'vitest';
import { modelsOfKind, modelOptions, toModelOptions, routerModelOptions } from './models';
import type { Model } from '../api';

const chat = { id: 'openai/gpt', provider: 'openai' } as Model;
const emb = { id: 'openai/emb', provider: 'openai', capabilities: { embedding: true } } as Model;
const dec = { id: 'typesafe/jev', provider: 'typesafe', capabilities: { decision: true } } as Model;

describe('modelsOfKind', () => {
  it('chat excludes embedding and decision models', () => {
    expect(modelsOfKind([chat, emb, dec], 'chat')).toEqual([chat]);
  });
  it('embedding: the flag, or an embedding id with no declared flag, as routing treats it; embedding:false stays chat (ROUT-1106)', () => {
    const byName = { id: 'openai/text-embedding-3', provider: 'openai' } as Model;
    const declaredChat = { id: 'openai/text-embedding-3-large', provider: 'openai', capabilities: { embedding: false } } as Model;
    expect(modelsOfKind([chat, emb, dec, byName, declaredChat], 'embedding')).toEqual([emb, byName]);
    expect(modelsOfKind([byName, declaredChat], 'chat')).toEqual([declaredChat]);
  });
  it('decision keeps decision models only', () => {
    expect(modelsOfKind([chat, emb, dec], 'decision')).toEqual([dec]);
  });
  it('options carry id and provider', () => {
    expect(modelOptions([chat, dec], 'decision')).toEqual([{ value: 'typesafe/jev', label: 'typesafe/jev', description: 'typesafe' }]);
  });
  it('label is the id even when the connection name differs from the provider', () => {
    const m = { id: 'TypeSafe AI/jev-latest', provider: 'typesafe', capabilities: { decision: true } } as Model;
    expect(modelOptions([m], 'decision')[0]!.label).toBe('TypeSafe AI/jev-latest');
  });
});

describe('only routable models, the current value stays with its reason (ROUT-898)', () => {
  const m = (id: string, extra: object = {}) => ({ id, provider: 'openai', ...extra }) as Model;
  const all = [
    m('ok'), m('off', { enabled: false }), m('new', { enabled: false, isNew: true }), m('gone', { unavailable: 'removed' }),
    m('noconn', { connectionEnabled: false }), m('orphan', { orphan: true }), m('emb', { capabilities: { embedding: true } }), m('judge', { capabilities: { decision: true } }),
  ];
  const chatPool = modelsOfKind(all, 'chat');

  it('offers routable models only', () => {
    expect(modelOptions(all, 'chat').map(o => o.value)).toEqual(['ok']);
    expect(modelOptions(all, 'decision').map(o => o.value)).toEqual(['judge']);
    expect(toModelOptions(chatPool).map(o => o.value)).toEqual(['ok']);
  });
  it('a kept value comes back blocked with the reason', () => {
    const reasons = Object.fromEntries(modelOptions(all, 'chat', ['off', 'new', 'gone', 'noconn', 'orphan', 'zzz', 'judge', 'ok', '']).map(o => [o.value, o.blocked]));
    expect(reasons).toEqual({ ok: undefined, off: 'disabled', new: 'new', gone: 'unavailable', noconn: 'connection_disabled', orphan: 'orphan', zzz: 'missing', judge: 'wrong_kind' });
  });
  it('a chat id in the embedding pool is the wrong kind', () => {
    const pool = modelsOfKind(all, 'embedding');
    expect(toModelOptions(pool, ['ok'], all).find(o => o.value === 'ok')!.blocked).toBe('wrong_kind');
  });
  it('models not loaded: the kept value stays visible and is not judged', () => {
    expect(modelOptions(undefined, 'chat', ['off'])).toEqual([{ value: 'off', label: 'off' }]);
    expect(toModelOptions(undefined, ['off'], undefined)).toEqual([{ value: 'off', label: 'off' }]);
  });
  it('loaded and empty list: the kept value is missing', () => {
    expect(modelOptions([], 'chat', ['off'])[0]!.blocked).toBe('missing');
  });
});

describe('routerModelOptions: choices among the models of one router (ROUT-899)', () => {
  const m = (id: string, extra: object = {}) => ({ id, provider: 'openai', ...extra }) as Model;
  const all = [m('ok'), m('off', { enabled: false }), m('noconn', { connectionEnabled: false }), m('emb', { capabilities: { embedding: true } }), m('other')];
  const ids = ['__passthrough__', 'off', 'ok', 'noconn', 'emb'];
  const values = (o: { value: string; blocked?: string }[]) => o.map(x => x.blocked ? `${x.value}:${x.blocked}` : x.value);

  it('offers routable models of the kind, in router order, with the passthrough sentinel', () => {
    expect(values(routerModelOptions(all, ids, 'chat'))).toEqual(['__passthrough__', 'ok']);
    expect(values(routerModelOptions(all, ids, 'any'))).toEqual(['__passthrough__', 'ok', 'emb']);
  });
  it('kept values that are not offered come back with the reason', () => {
    expect(values(routerModelOptions(all, ids, 'chat', ['off', 'emb', 'noconn', 'gone', '__passthrough__', '']))).toEqual(
      ['__passthrough__', 'ok', 'off:disabled', 'emb:wrong_kind', 'noconn:connection_disabled', 'gone:missing']);
  });
  it('a good model outside the router is neither offered nor judged', () => {
    expect(values(routerModelOptions(all, ['ok'], 'chat', ['other']))).toEqual(['ok']);
  });
  it('list not read: the router ids as they are', () => {
    expect(values(routerModelOptions(undefined, ids, 'chat', ['off', 'x']))).toEqual([...ids, 'x']);
  });
});
