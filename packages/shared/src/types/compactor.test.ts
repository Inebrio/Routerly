import { describe, it, expect } from 'vitest';
import { activeCompactor, type CompactorConfig } from './compactor.js';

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
