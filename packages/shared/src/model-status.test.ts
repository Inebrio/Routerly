import { describe, it, expect } from 'vitest';
import { isEmbeddingModel, isModelRoutable, modelStatus } from './types/config.js';

describe('modelStatus / isModelRoutable', () => {
  it.each([
    [{}, 'enabled'],
    [{ enabled: true, connectionEnabled: true }, 'enabled'],
    [{ enabled: false }, 'disabled'],
    [{ enabled: false, isNew: true }, 'new'],
    [{ connectionEnabled: false }, 'connection_disabled'],
    [{ connectionEnabled: false, enabled: false }, 'connection_disabled'],
    [{ unavailable: 'removed', connectionEnabled: false }, 'unavailable'],
    [{ orphan: true, unavailable: 'removed', enabled: false }, 'orphan'],
  ])('%j is %s, routable only when enabled', (model, status) => {
    expect(modelStatus(model)).toBe(status);
    expect(isModelRoutable(model)).toBe(status === 'enabled');
  });
});

describe('isEmbeddingModel (ROUT-899)', () => {
  it('reads the flag routing reads, nothing else', () => {
    expect(isEmbeddingModel({ capabilities: { embedding: true } })).toBe(true);
    expect(isEmbeddingModel({ capabilities: {} })).toBe(false);
    expect(isEmbeddingModel(undefined)).toBe(false);
  });
});
