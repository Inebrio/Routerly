import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ModelConfig, ResilienceEntry, ResilienceStore } from '@routerly/shared';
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
    expect(timedBlock(store, model('m', 'c'))).toEqual({
      level: 'connection',
      reason: 'cooldown',
      until: NOW + 60_000,
      // ROUT-1200: every rate-limit pause names itself (the store tags rate-limit faults with the reason).
      limit: { reason: 'provider-limit', origin: 'retry-after', window: undefined },
    });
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

// ROUT-1200: a pause that names a provider limit (reason + window + origin) travels with the block,
// so trace and CLI can show why the model is paused and when the provider ends it.
describe('timedBlock limit (ROUT-1200)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it('a connection cooldown that names a provider limit carries the limit', () => {
    const store = new InMemoryResilienceStore();
    store.record({ level: 'connection', id: 'c' }, { category: 'rate-limit', resetAt: NOW + 60_000, window: 'unified-5h', origin: 'provider' });
    expect(timedBlock(store, model('m', 'c'))).toEqual({
      level: 'connection',
      reason: 'cooldown',
      until: NOW + 60_000,
      limit: { reason: 'provider-limit', window: 'unified-5h', origin: 'provider' },
    });
  });

  it('a block decided by an entry that names no reason carries no limit, even when the model has one', () => {
    // A pre-ROUT-1199 cooldown (no reason) on the connection decides the level; the running model
    // provider limit must not leak its limit onto a block it does not describe (L12: absent stays absent).
    const fake: ResilienceStore = {
      record: () => {},
      recordSuccess: () => {},
      snapshot: () => ({
        entries: [
          { key: { level: 'connection', id: 'c' }, state: 'open', failureCount: 5, cooldownUntil: NOW + 60_000 },
          { key: { level: 'model', id: 'm' }, state: 'closed', failureCount: 0, cooldownUntil: NOW + 300_000, reason: 'provider-limit', window: 'unified-5h', origin: 'provider' },
        ] satisfies ResilienceEntry[],
        generatedAt: NOW,
      }),
      isAvailable: () => true,
      tryProbe: () => true,
      reset: () => {},
      clearCooldown: () => false,
    };
    expect(timedBlock(fake, model('m', 'c'))).toEqual({ level: 'connection', reason: 'cooldown', until: NOW + 60_000 });
  });

  it('a model cooldown naming a family window carries the limit at model level', () => {
    const store = new InMemoryResilienceStore();
    store.record({ level: 'model', id: 'm' }, { category: 'quota', resetAt: NOW + 7 * 86_400_000, window: 'unified-7d_opus', origin: 'provider' });
    expect(timedBlock(store, model('m', 'c'))).toEqual({
      level: 'model',
      reason: 'cooldown',
      until: NOW + 7 * 86_400_000,
      limit: { reason: 'provider-limit', window: 'unified-7d_opus', origin: 'provider' },
    });
  });

  it('an expired provider-limit cooldown does not attach a limit to the running lockout', () => {
    const store = new InMemoryResilienceStore();
    store.record({ level: 'connection', id: 'c' }, { category: 'rate-limit', retryAfterMs: 1_000 });
    store.record({ level: 'model', id: 'm' }, { category: 'model-not-found' });
    vi.setSystemTime(NOW + 10_000);
    expect(timedBlock(store, model('m', 'c'))).toEqual({ level: 'model', reason: 'lockout', until: NOW + 300_000 });
  });

  it('when every cooldown and lockout has expired, nothing blocks and no limit is invented', () => {
    const store = new InMemoryResilienceStore();
    store.record({ level: 'connection', id: 'c' }, { category: 'rate-limit', resetAt: NOW + 1_000, window: 'unified-5h', origin: 'provider' });
    vi.setSystemTime(NOW + 10_000);
    expect(timedBlock(store, model('m', 'c'))).toBeUndefined();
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
