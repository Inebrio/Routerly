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
  it('embedding keeps flagged models only: an id that only looks like one stays chat, as routing treats it', () => {
    const byName = { id: 'openai/text-embedding-3', provider: 'openai' } as Model;
    expect(modelsOfKind([chat, emb, dec, byName], 'embedding')).toEqual([emb]);
    expect(modelsOfKind([byName], 'chat')).toEqual([byName]);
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

describe('every model of the kind stays visible, the blocked ones with the reason (ROUT-1035 on ROUT-898)', () => {
  const m = (id: string, extra: object = {}) => ({ id, provider: 'openai', ...extra }) as Model;
  const all = [
    m('ok'), m('off', { enabled: false }), m('new', { enabled: false, isNew: true }), m('gone', { unavailable: 'removed' }),
    m('noconn', { connectionEnabled: false }), m('orphan', { orphan: true }), m('emb', { capabilities: { embedding: true } }), m('judge', { capabilities: { decision: true } }),
  ];
  const chatPool = modelsOfKind(all, 'chat');

  it('offers every model of the kind, the blocked ones marked with the reason', () => {
    const chat = modelOptions(all, 'chat');
    expect(chat.map(o => o.value)).toEqual(['ok', 'off', 'new', 'gone', 'noconn', 'orphan']);
    expect(chat.map(o => o.blocked)).toEqual([undefined, 'disabled', 'new', 'unavailable', 'connection_disabled', 'orphan']);
    expect(modelOptions(all, 'decision').map(o => [o.value, o.blocked])).toEqual([['judge', undefined]]);
    expect(toModelOptions(chatPool).map(o => o.value)).toEqual(['ok', 'off', 'new', 'gone', 'noconn', 'orphan']);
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

  it('offers every model of the router in router order, the blocked ones with the reason', () => {
    expect(values(routerModelOptions(all, ids, 'chat'))).toEqual(['__passthrough__', 'off:disabled', 'ok', 'noconn:connection_disabled', 'emb:wrong_kind']);
    expect(values(routerModelOptions(all, ids, 'any'))).toEqual(['__passthrough__', 'off:disabled', 'ok', 'noconn:connection_disabled', 'emb']);
  });
  it('a router id missing from the list comes back blocked', () => {
    expect(values(routerModelOptions(all, ['gone'], 'chat'))).toEqual(['gone:missing']);
  });
  it('kept values that are not offered come back with the reason', () => {
    expect(values(routerModelOptions(all, ids, 'chat', ['off', 'emb', 'noconn', 'gone', '__passthrough__', '']))).toEqual(
      ['__passthrough__', 'off:disabled', 'ok', 'noconn:connection_disabled', 'emb:wrong_kind', 'gone:missing']);
  });
  it('a good model outside the router is neither offered nor judged', () => {
    expect(values(routerModelOptions(all, ['ok'], 'chat', ['other']))).toEqual(['ok']);
  });
  it('list not read: the router ids as they are', () => {
    expect(values(routerModelOptions(undefined, ids, 'chat', ['off', 'x']))).toEqual([...ids, 'x']);
  });
});
