import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ModelConfig } from '@routerly/shared';
import { InMemoryResilienceStore } from './store.js';
import { routingChain, timedBlock } from './routing.js';

const NOW = Date.parse('2026-12-04T10:00:00Z');

function model(id: string, connectionId: string): ModelConfig {
  return { id, name: id, provider: 'openai', connectionId, endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 3 } } as ModelConfig;
}

const openBreaker = (store: InMemoryResilienceStore, connectionId: string): void => {
  for (let i = 0; i < 5; i++) store.record({ level: 'connection', id: connectionId }, { category: 'server' });
};

describe('timedBlock', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it('no store, or nothing recorded: no block', () => {
    expect(timedBlock(undefined, model('m', 'c'))).toBeUndefined();
    expect(timedBlock(new InMemoryResilienceStore(), model('m', 'c'))).toBeUndefined();
  });

  it('a running cooldown on the connection blocks, with its end', () => {
    const store = new InMemoryResilienceStore();
    store.record({ level: 'connection', id: 'c' }, { category: 'rate-limit', retryAfterMs: 60_000 });
    expect(timedBlock(store, model('m', 'c'))).toEqual({ level: 'connection', reason: 'cooldown', until: NOW + 60_000 });
  });

  it('an open breaker alone is not a timed block (it is demoted, not excluded)', () => {
    const store = new InMemoryResilienceStore();
    openBreaker(store, 'c');
    expect(timedBlock(store, model('m', 'c'))).toBeUndefined();
  });

  it('a lockout on the model blocks that model only', () => {
    const store = new InMemoryResilienceStore();
    store.record({ level: 'model', id: 'm1' }, { category: 'model-not-found' });
    expect(timedBlock(store, model('m1', 'c'))).toEqual({ level: 'model', reason: 'lockout', until: NOW + 300_000 });
    expect(timedBlock(store, model('m2', 'c'))).toBeUndefined();
  });

  it('an expired cooldown does not count while a lockout is still running', () => {
    const store = new InMemoryResilienceStore();
    store.record({ level: 'connection', id: 'c' }, { category: 'rate-limit', retryAfterMs: 1_000 });
    store.record({ level: 'model', id: 'm' }, { category: 'model-not-found' });
    vi.setSystemTime(NOW + 10_000);
    expect(timedBlock(store, model('m', 'c'))).toEqual({ level: 'model', reason: 'lockout', until: NOW + 300_000 });
  });
});

describe('routingChain', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });
  const byModel = (m: ModelConfig | undefined) => m;

  it('without a store: every item is callable, in input order', () => {
    const chain = routingChain<ModelConfig>(undefined, [model('a', 'c1'), model('b', 'c2')], byModel);
    expect(chain.callable.map(m => m.id)).toEqual(['a', 'b']);
    expect(chain.blocked).toEqual([]);
  });

  it('a model in cooldown is left out and reported; the others keep their order', () => {
    const store = new InMemoryResilienceStore();
    store.record({ level: 'connection', id: 'c1' }, { category: 'rate-limit', retryAfterMs: 60_000 });
    const chain = routingChain(store, [model('a', 'c1'), model('b', 'c2'), model('c', 'c1')], byModel);
    expect(chain.callable.map(m => m.id)).toEqual(['b']);
    expect(chain.blocked.map(x => [x.item.id, x.block.level])).toEqual([['a', 'connection'], ['c', 'connection']]);
  });

  it('a model with an open breaker goes last, and no probe is spent when a closed model comes first', () => {
    const store = new InMemoryResilienceStore();
    openBreaker(store, 'c1');
    const chain = routingChain(store, [model('a', 'c1'), model('b', 'c2')], byModel);
    expect(chain.callable.map(m => m.id)).toEqual(['b', 'a']);
    expect(chain.blocked).toEqual([]);
  });

  it('a single breaker-open model is still callable: it is the only one left', () => {
    const store = new InMemoryResilienceStore();
    openBreaker(store, 'c1');
    const chain = routingChain(store, [model('a', 'c1')], byModel);
    expect(chain.callable.map(m => m.id)).toEqual(['a']);
  });

  it('after the open time, the first callable model takes the half-open probe; the second stays demoted', () => {
    const store = new InMemoryResilienceStore();
    openBreaker(store, 'c1');
    openBreaker(store, 'c2');
    vi.setSystemTime(NOW + 61_000);
    const chain = routingChain(store, [model('a', 'c1'), model('b', 'c2')], byModel);
    expect(chain.callable.map(m => m.id)).toEqual(['a', 'b']);
    // The probe is spent on `a`: `b` is demoted, and a second chain built at once grants no probe.
    expect(store.snapshot().entries.find(e => e.key.id === 'c1')?.state).toBe('half-open');
  });

  it('an item without a known model is kept in place (it fails on its own, no call is skipped)', () => {
    const store = new InMemoryResilienceStore();
    store.record({ level: 'connection', id: 'c1' }, { category: 'rate-limit', retryAfterMs: 60_000 });
    const chain = routingChain<string>(store, ['gone', 'b'], id => (id === 'b' ? model('b', 'c2') : undefined));
    expect(chain.callable).toEqual(['gone', 'b']);
  });
});
