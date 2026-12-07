import { describe, it, expect } from 'vitest';
import { activeCompactor, compactorTriggerTokens, type CompactorConfig, type CompactorMode } from './compactor.js';

const cfg: CompactorConfig = { enabled: true, mode: 'always', policies: [] };

describe('activeCompactor (ROUT-926)', () => {
  it('returns the block only when enabled is true', () => {
    expect(activeCompactor(cfg)).toBe(cfg);
    expect(activeCompactor({ ...cfg, enabled: false })).toBeUndefined();
  });

  it('is undefined for a missing block', () => {
    expect(activeCompactor(undefined)).toBeUndefined();
    expect(activeCompactor(null)).toBeUndefined();
  });
});

describe('compactorTriggerTokens (ROUT-1069)', () => {
  const at = (mode: CompactorMode, window: number | undefined, cacheProtected: boolean, targetPercent?: number) =>
    compactorTriggerTokens({ mode, ...(targetPercent === undefined ? {} : { targetPercent }) }, window, cacheProtected);

  it('without cache protection keeps the plain modes', () => {
    expect(at('never', 1000, false)).toBeUndefined();
    expect(at('always', 1000, false)).toBe(-1);
    expect(at('always', undefined, false)).toBe(-1);
    expect(at('over-threshold', 1000, false)).toBe(800);
    expect(at('over-threshold', 1000, false, 50)).toBe(500);
    expect(at('if-needed', 1000, false)).toBe(1000);
  });

  it('with cache protection always and over-threshold wait for 90% of the window, or the target when higher', () => {
    expect(at('always', 1000, true)).toBe(900);
    expect(at('over-threshold', 1000, true, 50)).toBe(900);
    expect(at('over-threshold', 1000, true, 95)).toBe(950);
    expect(at('if-needed', 1000, true)).toBe(1000);
    expect(at('never', 1000, true)).toBeUndefined();
  });

  it('a threshold that needs an unknown window never triggers', () => {
    expect(at('always', undefined, true)).toBeUndefined();
    expect(at('over-threshold', undefined, false)).toBeUndefined();
    expect(at('if-needed', undefined, false)).toBeUndefined();
  });
});
