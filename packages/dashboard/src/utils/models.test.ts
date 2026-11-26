import { describe, it, expect } from 'vitest';
import { modelsOfKind, modelOptions, toModelOptions } from './models';
import type { Model } from '../api';

const chat = { id: 'openai/gpt', provider: 'openai' } as Model;
const emb = { id: 'openai/emb', provider: 'openai', capabilities: { embedding: true } } as Model;
const dec = { id: 'typesafe/jev', provider: 'typesafe', capabilities: { decision: true } } as Model;

describe('modelsOfKind', () => {
  it('chat excludes decision models only', () => {
    expect(modelsOfKind([chat, emb, dec], 'chat')).toEqual([chat, emb]);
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
    expect(modelOptions(all, 'chat').map(o => o.value)).toEqual(['ok', 'emb']);
    expect(modelOptions(all, 'decision').map(o => o.value)).toEqual(['judge']);
    expect(toModelOptions(chatPool).map(o => o.value)).toEqual(['ok', 'emb']);
  });
  it('a kept value comes back blocked with the reason', () => {
    const reasons = Object.fromEntries(modelOptions(all, 'chat', ['off', 'new', 'gone', 'noconn', 'orphan', 'zzz', 'judge', 'ok', '']).map(o => [o.value, o.blocked]));
    expect(reasons).toEqual({ ok: undefined, emb: undefined, off: 'disabled', new: 'new', gone: 'unavailable', noconn: 'connection_disabled', orphan: 'orphan', zzz: 'missing', judge: 'wrong_kind' });
  });
  it('a chat id in the embedding pool is the wrong kind', () => {
    const pool = chatPool.filter(x => x.capabilities?.embedding === true);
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
