import { describe, expect, it } from 'vitest';
import { capabilitiesForKind, classifyById, kindConflict, modelKind, servingKind } from './model-kind.js';
import { isEmbeddingModel, type ModelCapabilities } from './config.js';

const caps = (c: ModelCapabilities): ModelCapabilities => c;

describe('modelKind (ROUT-1106)', () => {
  it('an embedding id without declared flag is an embedding model', () => {
    expect(modelKind({ id: 'text-embedding-3-small' })).toBe('embedding');
    expect(modelKind({ id: 'text-embedding-3-small', capabilities: {} })).toBe('embedding');
  });

  it('a declared embedding:false is respected: the model is chat', () => {
    expect(modelKind({ id: 'text-embedding-3-small', capabilities: { embedding: false } })).toBe('chat');
  });

  it('decision wins over the id', () => {
    expect(modelKind({ id: 'text-embedding-3-small', capabilities: { decision: true } })).toBe('decision');
  });
});

describe('isEmbeddingModel', () => {
  it('reads the flag, then the id unless the flag says false', () => {
    expect(isEmbeddingModel({ id: 'text-embedding-3-small' })).toBe(true);
    expect(isEmbeddingModel({ id: 'text-embedding-3-small', capabilities: { embedding: false } })).toBe(false);
    expect(isEmbeddingModel({ id: 'gpt-4o', capabilities: { embedding: true } })).toBe(true);
    expect(isEmbeddingModel({ id: 'gpt-4o' })).toBe(false);
    expect(isEmbeddingModel({ capabilities: { embedding: true } })).toBe(true);
    expect(isEmbeddingModel({ id: 'text-embedding-3-small', capabilities: { decision: true } })).toBe(false);
  });
});

describe('capabilitiesForKind', () => {
  it('chat drops decision and embedding; on an embedding id it declares embedding:false', () => {
    expect(capabilitiesForKind({ tools: true, decision: true, embedding: true }, 'chat', 'gpt-4o')).toEqual({ tools: true });
    expect(capabilitiesForKind(undefined, 'chat', 'text-embedding-3-small')).toEqual({ embedding: false });
    expect(capabilitiesForKind(undefined, 'chat', 'gpt-4o')).toBeUndefined();
  });

  it('embedding sets embedding:true and drops decision', () => {
    expect(capabilitiesForKind({ decision: true, tools: true }, 'embedding', 'x')).toEqual({ tools: true, embedding: true });
  });

  it('decision sets decision:true and drops embedding', () => {
    expect(capabilitiesForKind({ embedding: true }, 'decision', 'x')).toEqual({ decision: true });
  });

  it('the result has the kind it was asked for', () => {
    for (const id of ['gpt-4o', 'text-embedding-3-small', 'unknown-model']) {
      for (const kind of ['chat', 'embedding', 'decision'] as const) {
        const caps = capabilitiesForKind({ embedding: true, decision: true }, kind, id);
        const k = modelKind({ id, capabilities: caps });
        expect(kind === 'chat' ? ['chat', 'unknown'] : [kind]).toContain(k);
      }
    }
  });
});

describe('kindConflict', () => {
  it('flags declared capabilities opposite to the kind', () => {
    expect(kindConflict('chat', { embedding: true })).toBe(true);
    expect(kindConflict('chat', { decision: true })).toBe(true);
    expect(kindConflict('chat', caps({ embedding: false, tools: true }))).toBe(false);
    expect(kindConflict('embedding', { embedding: false })).toBe(true);
    expect(kindConflict('embedding', { decision: true })).toBe(true);
    expect(kindConflict('embedding', { embedding: true })).toBe(false);
    expect(kindConflict('decision', { embedding: true })).toBe(true);
    expect(kindConflict('decision', { decision: false })).toBe(true);
    expect(kindConflict('decision', undefined)).toBe(false);
  });
});

describe('classifyById', () => {
  it('declares embedding only for an embedding id with no declared flag', () => {
    expect(classifyById(undefined, 'text-embedding-3-small')).toEqual({ embedding: true });
    expect(classifyById(caps({ tools: false }), 'nomic-embed-text')).toEqual({ tools: false, embedding: true });
    expect(classifyById({ embedding: false }, 'text-embedding-3-small')).toEqual({ embedding: false });
    expect(classifyById({ decision: true }, 'text-embedding-3-small')).toEqual({ decision: true });
    expect(classifyById(undefined, 'gpt-4o')).toBeUndefined();
    expect(classifyById(caps({ tools: true }), 'gpt-4o')).toEqual({ tools: true });
  });
});

describe('servingKind', () => {
  it('answers chat for every kind that is not decision or embedding', () => {
    expect(servingKind({ id: 'my-model' })).toBe('chat');
    expect(servingKind({ id: 'gpt-4o' })).toBe('chat');
    expect(servingKind({ id: 'text-embedding-3-small' })).toBe('embedding');
    expect(servingKind({ id: 'x', capabilities: { decision: true } })).toBe('decision');
  });
});
