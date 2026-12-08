import { describe, it, expect } from 'vitest';
import { modelsOfKind, modelOptions, toModelOptions, routerModelOptions, selectorKind, kindOf } from './models';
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
  it('an option carries the connection id of its model, for the link to that connection', () => {
    const list = [m('deepseek/deepseek-chat', { connectionId: 'conn-deepseek-ricerca', connectionEnabled: false })];
    expect(toModelOptions(list)[0]!.connectionId).toBe('conn-deepseek-ricerca');
    expect(toModelOptions([], ['deepseek/deepseek-chat'], list)[0]!.connectionId).toBe('conn-deepseek-ricerca');
    expect(routerModelOptions(list, ['deepseek/deepseek-chat'], 'chat')[0]!.connectionId).toBe('conn-deepseek-ricerca');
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

  it('offers every model of the router of the kind in router order, the blocked ones with the reason', () => {
    // Another kind is not a choice (ROUT-1213): only a kept value of that kind is shown, flagged.
    expect(values(routerModelOptions(all, ids, 'chat'))).toEqual(['__passthrough__', 'off:disabled', 'ok', 'noconn:connection_disabled']);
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

describe('one classification: the server kind wins, shared servingKind is the fallback (ROUT-1213)', () => {
  const m = (id: string, extra: object = {}) => ({ id, provider: 'p', ...extra }) as Model;
  const chatM = m('c/gpt', { kind: 'chat' });
  const embM = m('c/emb', { kind: 'embedding' });
  const decM = m('c/dec', { kind: 'decision' });
  const all = [chatM, embM, decM];

  it('server kind decides without looking at id or flags', () => {
    expect(selectorKind(m('c/text-embedding-3', { kind: 'chat' }))).toBe('chat');
    expect(selectorKind(m('c/x', { kind: 'embedding' }))).toBe('embedding');
    expect(kindOf(m('c/text-embedding-3', { kind: 'chat' }))).toBe('chat');
    expect(kindOf(m('c/x', { kind: 'decision' }))).toBe('decision');
  });
  it('kind absent: derived from id and capabilities as the server does', () => {
    expect(selectorKind(m('c/text-embedding-3'))).toBe('embedding');
    expect(selectorKind(m('c/text-embedding-3', { capabilities: { embedding: false } }))).toBe('chat');
    expect(selectorKind(m('c/x', { capabilities: { decision: true } }))).toBe('decision');
    expect(kindOf(m('c/gpt-realtime'))).toBe('realtime');
  });

  // Every picker, with one model per kind: the kind it asks for (chat pickers never see embedding/decision).
  const pickers: [string, 'chat' | 'embedding' | 'decision'][] = [
    ['routing target (RouterRoutingTab)', 'chat'], ['routing embedding (RouterRoutingTab)', 'embedding'], ['policy intents (IntentsEditor)', 'chat'],
    ['ranking decision (RankingAlgorithmField)', 'decision'], ['decision policy fields (DecisionPolicyFields)', 'decision'],
    ['call config chat policy (CallConfigEditor)', 'chat'], ['call config decision policy (CallConfigEditor)', 'decision'],
    ['security (SecurityRulesEditor)', 'chat'], ['optimizer (RouterOptimizerTab)', 'chat'], ['compactor (RouterCompactorTab)', 'chat'],
    ['rewrite (RouterRewriteTab)', 'chat'], ['experiment judge (ExperimentConfigTab)', 'chat'],
  ];
  it.each(pickers)('%s offers only %s models', (_n, kind) => {
    const want = { chat: 'c/gpt', embedding: 'c/emb', decision: 'c/dec' }[kind];
    expect(modelOptions(all, kind).map(o => o.value)).toEqual([want]);
  });
  it.each(['playground (TestPage)', 'passthrough exceptions (PassthroughExceptionsCard)', 'optimizer preview'])('%s: router targets of kind chat only', () => {
    expect(routerModelOptions(all, ['c/gpt', 'c/emb', 'c/dec'], 'chat').map(o => o.value)).toEqual(['c/gpt']);
  });
  it('token editor (RouterTokenEditPage) takes any kind of the router', () => {
    expect(routerModelOptions(all, ['c/gpt', 'c/emb', 'c/dec'], 'any').map(o => o.value)).toEqual(['c/gpt', 'c/emb', 'c/dec']);
  });
  it('a saved value of the wrong kind comes back wrong_kind in every picker kind', () => {
    expect(modelOptions(all, 'chat', ['c/emb', 'c/dec']).map(o => o.blocked)).toEqual([undefined, 'wrong_kind', 'wrong_kind']);
    expect(modelOptions(all, 'embedding', ['c/gpt']).find(o => o.value === 'c/gpt')!.blocked).toBe('wrong_kind');
    expect(modelOptions(all, 'decision', ['c/gpt', 'c/emb']).filter(o => o.blocked).map(o => o.blocked)).toEqual(['wrong_kind', 'wrong_kind']);
    expect(routerModelOptions(all, ['c/gpt'], 'chat', ['c/emb']).find(o => o.value === 'c/emb')!.blocked).toBe('wrong_kind');
  });
});
