import { describe, it, expect } from 'vitest';
import { modelsOfKind, modelOptions } from './models';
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
});
