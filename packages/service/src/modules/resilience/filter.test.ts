import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { filterAvailable } from './filter.js';
import { InMemoryResilienceStore } from './store.js';
import type { CandidateModel } from '../routing/policies/types.js';
import type { ModelConfig, ResilienceKey } from '@routerly/shared';

function makeModel(id: string, provider: ModelConfig['provider'] = 'openai', connectionId?: string): ModelConfig {
  return {
    id,
    name: id,
    provider,
    ...(connectionId ? { connectionId } : {}),
    endpoint: `https://api.${provider}.com/v1`,
    cost: { inputPerMillion: 1, outputPerMillion: 3 },
  } as ModelConfig;
}

function candidate(id: string, provider: ModelConfig['provider'] = 'openai', connectionId?: string): CandidateModel {
  return { model: makeModel(id, provider, connectionId) };
}

const openConnection = (store: InMemoryResilienceStore, id: string): void => {
  for (let i = 0; i < 5; i++) store.record({ level: 'connection', id }, { category: 'server' });
};

describe('filterAvailable', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns every candidate as available when nothing has faulted', () => {
    const store = new InMemoryResilienceStore();
    const candidates = [candidate('m1'), candidate('m2')];

    const result = filterAvailable(candidates, store);

    expect(result.available).toEqual(candidates);
    expect(result.excluded).toEqual([]);
  });

  it('demotes (keeps, marked resilienceDemoted) a candidate whose connection breaker is open', () => {
    const store = new InMemoryResilienceStore();
    openConnection(store, 'openai');
    const result = filterAvailable([candidate('m1'), candidate('m2', 'anthropic')], store);

    expect(result.excluded).toEqual([]);
    expect(result.available.map(c => [c.model.id, c.resilienceDemoted === true])).toEqual([
      ['m1', true],
      ['m2', false],
    ]);
  });

  it('excludes a candidate blocked by a connection cooldown until it expires', () => {
    const store = new InMemoryResilienceStore();
    store.record({ level: 'connection', id: 'openai' }, { category: 'rate-limit', retryAfterMs: 10_000 });
    const result = filterAvailable([candidate('m1'), candidate('m2', 'anthropic')], store);

    expect(result.available.map(c => c.model.id)).toEqual(['m2']);
    // ROUT-1200: a rate-limit pause names its limit (the store tags rate-limit faults with the reason).
    expect(result.excluded).toEqual([{ modelId: 'm1', level: 'connection', reason: 'cooldown', until: expect.any(Number), limit: { reason: 'provider-limit', origin: 'retry-after', window: undefined } }]);
  });

  it('excludes a candidate blocked by a model lockout (404)', () => {
    const store = new InMemoryResilienceStore();
    store.record({ level: 'model', id: 'm1' }, { category: 'model-not-found' });
    const result = filterAvailable([candidate('m1'), candidate('m2')], store);

    expect(result.available.map(c => c.model.id)).toEqual(['m2']);
    expect(result.excluded).toEqual([{ modelId: 'm1', level: 'model', reason: 'lockout', until: expect.any(Number) }]);
  });

  it('does not demote a candidate whose connection has both an open breaker and a cooldown: cooldown wins and no probe is spent', () => {
    const store = new InMemoryResilienceStore();
    openConnection(store, 'openai');
    store.record({ level: 'connection', id: 'openai' }, { category: 'rate-limit', retryAfterMs: 120_000 });
    vi.advanceTimersByTime(60_000); // breaker eligible for a probe; cooldown still active
    const probeSpy = vi.spyOn(store, 'tryProbe');

    const result = filterAvailable([candidate('m1'), candidate('m2', 'anthropic')], store);

    expect(result.available.map(c => c.model.id)).toEqual(['m2']);
    // ROUT-1200: a rate-limit pause names its limit (the store tags rate-limit faults with the reason).
    expect(result.excluded).toEqual([{ modelId: 'm1', level: 'connection', reason: 'cooldown', until: expect.any(Number), limit: { reason: 'provider-limit', origin: 'retry-after', window: undefined } }]);
    expect(probeSpy).not.toHaveBeenCalled();
  });

  it('grants the single half-open probe: the first breaker-blocked candidate of a recovered connection is a normal candidate', () => {
    const store = new InMemoryResilienceStore();
    openConnection(store, 'openai');
    vi.advanceTimersByTime(60_000);
    const key: ResilienceKey = { level: 'connection', id: 'openai' };

    const first = filterAvailable([candidate('m1')], store);
    expect(first.available).toEqual([expect.objectContaining({ model: expect.objectContaining({ id: 'm1' }) })]);
    expect(first.available[0]!.resilienceDemoted).toBeUndefined();

    // Probe already out: the next candidate on the same connection is demoted, not excluded.
    const second = filterAvailable([candidate('m2')], store);
    expect(second.available[0]!.resilienceDemoted).toBe(true);
    expect(store.tryProbe(key)).toBe(false);
  });

  it('falls back to the excluded candidate closest to recovery when nothing is passable', () => {
    const store = new InMemoryResilienceStore();
    // Progressive waits (no end declared by the provider): the last-resort fallback still applies.
    store.record({ level: 'connection', id: 'openai' }, { category: 'rate-limit' });
    vi.advanceTimersByTime(500);
    store.record({ level: 'connection', id: 'anthropic' }, { category: 'rate-limit' });

    const result = filterAvailable([candidate('m1'), candidate('m2', 'anthropic')], store);

    expect(result.available.map(c => c.model.id)).toEqual(['m1']);
    expect(result.excluded.map(e => e.modelId).sort()).toEqual(['m1', 'm2']);
  });

  it('never uses a pause whose end the provider declared (Retry-After) as a last resort (ROUT-1089)', () => {
    const store = new InMemoryResilienceStore();
    store.record({ level: 'connection', id: 'openai' }, { category: 'quota', retryAfterMs: 5_000 });
    store.record({ level: 'connection', id: 'anthropic' }, { category: 'quota', retryAfterMs: 60_000 });

    const result = filterAvailable([candidate('m1'), candidate('m2', 'anthropic')], store);

    expect(result.available).toEqual([]);
    expect(result.excluded.map(e => [e.modelId, e.limit?.origin])).toEqual([['m1', 'retry-after'], ['m2', 'retry-after']]);
  });

  it('never uses a quota window declared by the provider as a last resort, even when it is the closest (ROUT-1089)', () => {
    const store = new InMemoryResilienceStore();
    store.record({ level: 'connection', id: 'c-max' }, { category: 'quota', resetAt: Date.now() + 1_000, origin: 'provider', window: 'unified-7d' });
    store.record({ level: 'connection', id: 'c-api' }, { category: 'rate-limit' }); // progressive wait, ends later

    const result = filterAvailable([candidate('m1', 'anthropic', 'c-max'), candidate('m2', 'anthropic', 'c-api')], store);

    expect(result.available.map(c => c.model.id)).toEqual(['m2']);
    expect(result.excluded.find(e => e.modelId === 'm1')?.limit).toEqual({ reason: 'provider-limit', window: 'unified-7d', origin: 'provider' });
  });

  it('keeps the last-resort fallback for a cooldown saved without a reason (before ROUT-1199): absent is not declared (L12)', () => {
    const key: ResilienceKey = { level: 'connection', id: 'openai' };
    const until = Date.now() + 60_000;
    const legacy = {
      snapshot: () => ({ entries: [{ key, state: 'closed' as const, failureCount: 0, cooldownUntil: until }] }),
      isAvailable: () => false,
      tryProbe: () => false,
      record: () => {},
      recordSuccess: () => {},
      reset: () => {},
    };

    const result = filterAvailable([candidate('m1')], legacy as never);

    expect(result.available.map(c => c.model.id)).toEqual(['m1']);
    expect(result.excluded[0]?.limit).toBeUndefined();
  });

  it('keeps two models of the same connection together: both demoted when the connection breaker is open', () => {
    const store = new InMemoryResilienceStore();
    openConnection(store, 'c1');
    const result = filterAvailable([candidate('m1', 'openai', 'c1'), candidate('m2', 'openai', 'c1'), candidate('m3', 'openai', 'c2')], store);

    expect(result.available.map(c => [c.model.id, c.resilienceDemoted === true])).toEqual([
      ['m1', true],
      ['m2', true],
      ['m3', false],
    ]);
  });
});
