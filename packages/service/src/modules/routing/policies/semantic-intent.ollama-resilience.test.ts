import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { clearIntentCache } from '../intent/cache.js';
import { splitModelsIntoInstancesConnections } from '../../../test-support/effective-models.js';
import type { PolicyInput } from './types.js';
import type { SemanticIntentConfig } from '@routerly/shared';

// Real path (ROUT-1086): the policy calls the real Ollama embedding provider; only fetch is fake.
// The fault recorded in the store must be the one a completion with the same response would record.

vi.mock('../../usage/tracker.js', () => ({ trackUsage: vi.fn().mockResolvedValue(undefined) }));
const mockReadConfig = vi.fn();
vi.mock('../../config/loader.js', () => ({ readConfig: (...args: unknown[]) => mockReadConfig(...args) }));

import { semanticIntentPolicy } from './semantic-intent.js';
import { setResilienceStore } from '../../resilience/index.js';
import { InMemoryResilienceStore } from '../../resilience/store.js';

const { instances, connections } = splitModelsIntoInstancesConnections([
  { id: 'nomic-embed-text', name: 'nomic-embed-text', provider: 'ollama' as const, endpoint: 'http://ollama.test:11434/v1', cost: { inputPerMillion: 0, outputPerMillion: 0 } },
]);

const config: SemanticIntentConfig = {
  embedding_provider: 'ollama',
  embedding_model: 'nomic-embed-text',
  absolute_threshold: 0.6,
  ambiguity_threshold: 0.08,
  intents: {
    coding: { examples: ['write a python function'], candidate_models: ['coder'] },
    chat: { examples: ['hello'], candidate_models: ['chat'] },
  },
};

const candidate = (id: string): PolicyInput['candidates'][0] => ({
  model: { id, name: id, provider: 'ollama', endpoint: 'http://ollama.test:11434/v1', cost: { inputPerMillion: 0, outputPerMillion: 0 } },
});

let store: InMemoryResilienceStore;

async function callWith(response: () => Response): Promise<void> {
  vi.stubGlobal('fetch', vi.fn(async () => response()));
  clearIntentCache();
  const out = await semanticIntentPolicy({
    request: { model: 'auto', messages: [{ role: 'user', content: 'write a python function' }] } as PolicyInput['request'],
    candidates: [candidate('coder'), candidate('chat')],
    config,
  });
  // The policy degrades: candidates pass unscored.
  expect(out.routing.map(r => r.point)).toEqual([1, 1]);
}

const entries = () => store.snapshot().entries;
const connection = () => entries().find(e => e.key.level === 'connection');

describe('semanticIntentPolicy + Ollama embedding: upstream errors classified like a completion (ROUT-1086)', () => {
  beforeEach(() => {
    store = new InMemoryResilienceStore();
    setResilienceStore(store);
    mockReadConfig.mockImplementation(async (key: string) => (key === 'connections' ? connections : key === 'instances' ? instances : []));
  });
  afterEach(() => {
    setResilienceStore(undefined);
    vi.unstubAllGlobals();
  });

  it('a 400 (input too long) repeated five times never opens the connection breaker', async () => {
    for (let i = 0; i < 5; i++) {
      await callWith(() => new Response(JSON.stringify({ error: 'input length exceeds the context length' }), { status: 400, headers: { 'content-type': 'application/json' } }));
    }
    const conn = connection();
    expect(conn?.state ?? 'closed').toBe('closed');
    expect(conn?.failureCount ?? 0).toBe(0);
    expect(store.isAvailable(connection()?.key ?? { level: 'connection', id: 'none' })).toBe(true);
  });

  it('a 429 with retry-after 120 cools the connection down for 120 s, not the 30 s default', async () => {
    const before = Date.now();
    await callWith(() => new Response('{"error":"too many requests"}', { status: 429, headers: { 'retry-after': '120' } }));
    const until = connection()?.cooldownUntil ?? 0;
    expect(until).toBeGreaterThanOrEqual(before + 119_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 120_000);
  });

  it('a 404 locks out the embedding model only: the connection keeps no fault', async () => {
    await callWith(() => new Response('{"error":"model \\"nomic-embed-text\\" not found"}', { status: 404 }));
    const model = entries().find(e => e.key.level !== 'connection');
    expect(model?.lockoutUntil).toBeGreaterThan(Date.now());
    expect(connection()?.failureCount ?? 0).toBe(0);
  });

  it('a 500 still counts as a server fault for the connection breaker', async () => {
    await callWith(() => new Response('internal error', { status: 500 }));
    expect(connection()?.failureCount).toBe(1);
  });
});
