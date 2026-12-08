import { describe, it, expect } from 'vitest';
import type { ResilienceEntry, ResilienceSnapshot } from '@routerly/shared';
import { connectionPause } from './pause.js';

const NOW = Date.UTC(2026, 11, 8, 10, 0, 0);
const snap = (entries: ResilienceEntry[]): ResilienceSnapshot => ({ entries, generatedAt: NOW });
const conn = (id: string, extra: Partial<ResilienceEntry>): ResilienceEntry => ({ key: { level: 'connection', id }, state: 'closed', failureCount: 0, ...extra });
const model = (id: string, extra: Partial<ResilienceEntry>): ResilienceEntry => ({ key: { level: 'model', id }, state: 'closed', failureCount: 0, ...extra });
const limit = (until: number, window?: string, origin: 'provider' | 'retry-after' | 'backoff' = 'provider'): Partial<ResilienceEntry> => ({ cooldownUntil: until, reason: 'provider-limit', origin, ...(window ? { window } : {}) });

describe('connectionPause (ROUT-1277)', () => {
  it('is null without entries', () => {
    expect(connectionPause(snap([]), 'c1', ['m1'], NOW)).toBeNull();
  });

  it('reports a connection pause with window and source', () => {
    const p = connectionPause(snap([conn('c1', limit(NOW + 60_000, 'unified-5h'))]), 'c1', ['m1'], NOW);
    expect(p).toEqual({ until: new Date(NOW + 60_000).toISOString(), window: 'unified-5h', source: 'provider', scope: 'connection' });
  });

  it('models only: sorted ids, farthest end with its window and source', () => {
    const p = connectionPause(snap([
      model('m2', limit(NOW + 900_000, 'unified-7d_opus')),
      model('m1', limit(NOW + 60_000, undefined, 'retry-after')),
    ]), 'c1', ['m2', 'm1'], NOW);
    expect(p).toEqual({ until: new Date(NOW + 900_000).toISOString(), window: 'unified-7d_opus', source: 'provider', scope: 'models', modelIds: ['m1', 'm2'] });
  });

  it('an expired pause is null', () => {
    expect(connectionPause(snap([conn('c1', limit(NOW - 1)), model('m1', limit(NOW))]), 'c1', ['m1'], NOW)).toBeNull();
  });

  it('a cooldown without reason, a lockout or an open breaker are not quota pauses', () => {
    expect(connectionPause(snap([
      conn('c1', { cooldownUntil: NOW + 60_000, state: 'open' }),
      model('m1', { lockoutUntil: NOW + 60_000 }),
    ]), 'c1', ['m1'], NOW)).toBeNull();
  });

  it('connection and models together: scope connection', () => {
    const p = connectionPause(snap([conn('c1', limit(NOW + 60_000, undefined, 'backoff')), model('m1', limit(NOW + 900_000, 'unified-7d_opus'))]), 'c1', ['m1'], NOW);
    expect(p).toEqual({ until: new Date(NOW + 60_000).toISOString(), source: 'backoff', scope: 'connection' });
  });

  it('ignores models and connections that are not this one', () => {
    expect(connectionPause(snap([conn('c2', limit(NOW + 60_000)), model('other', limit(NOW + 60_000))]), 'c1', ['m1'], NOW)).toBeNull();
  });
});
