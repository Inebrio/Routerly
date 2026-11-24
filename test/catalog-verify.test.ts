import { describe, it, expect } from 'vitest';
// @ts-expect-error plain .mjs script
import { verifyCatalog, mergeRegistry } from '../scripts/catalog-verify.mjs';

const res = (status: number) => ({ ok: status >= 200 && status < 300, status, json: async () => ({ error: { message: `status ${status}` } }) }) as unknown as Response;

describe('catalog-verify (ROUT-870)', () => {
  const mk = () => ({
    openai: { endpoint: 'https://x/v1', models: [
      { id: 'gpt-ok', input: 1, output: 2 }, { id: 'gpt-ghost', input: 1, output: 2 }, { id: 'old', deprecated: true },
      { id: 'emb', input: 0.1, output: 0, capabilities: { embedding: true } }, { id: 'gpt-audio', input: 1, output: 2 },
    ] as Array<Record<string, unknown>> },
    nokey: { endpoint: 'https://y', models: [{ id: 'm' }] },
  });
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    return res(body.model === 'gpt-ghost' ? 404 : body.model === 'gpt-audio' ? 400 : 200);
  };

  it('lists the models that do not answer (404, and 400 = wrong type), skips deprecated and providers without key', async () => {
    calls.length = 0;
    const out = await verifyCatalog(mk(), { env: { OPENAI_API_KEY: 'k' }, fetchImpl });
    expect(out.checked).toBe(4);
    expect(out.failed.map((f: { id: string; status: number }) => [f.id, f.status])).toEqual([['gpt-ghost', 404], ['gpt-audio', 400]]);
    expect(out.skipped).toEqual(['nokey']);
    expect(calls.find(c => c.body.model === 'emb')!.url).toBe('https://x/v1/embeddings');
    expect(calls.find(c => c.body.model === 'gpt-ok')!.body).toHaveProperty('max_completion_tokens');
  });

  it('adds price only when the official list prints the catalog price; lists the differences', async () => {
    const prices = { openai: { 'gpt-ok': { input: 1, output: 2 }, emb: { input: 0.2, output: 0 } } };
    const out = await verifyCatalog(mk(), { env: { OPENAI_API_KEY: 'k' }, fetchImpl, prices, now: new Date('2026-11-24T10:00:00Z') });
    expect(out.records.openai).toEqual({
      'gpt-ok': { at: '2026-11-24', how: ['call', 'type', 'price'] },
      emb: { at: '2026-11-24', how: ['call', 'type'] },
    });
    expect(out.priceDiffs).toEqual([{ provider: 'openai', id: 'emb', catalog: [0.1, 0], official: [0.2, 0] }]);
  });

  it('--write stamps responders and drops the stamp of the ones that stopped answering; without prices keeps price', async () => {
    const cat = mk();
    cat.openai.models[0]!.verified = { at: '2026-01-01', how: ['call', 'price'] };
    cat.openai.models[1]!.verified = { at: '2026-01-01', how: ['call'] };
    await verifyCatalog(cat, { env: { OPENAI_API_KEY: 'k' }, fetchImpl, write: true, now: new Date('2026-11-23T10:00:00Z') });
    expect(cat.openai.models[0]!.verified).toEqual({ at: '2026-11-23', how: ['call', 'type', 'price'] });
    expect(cat.openai.models[1]!.verified).toBeUndefined();
  });

  it('a network error counts as not answering', async () => {
    const out = await verifyCatalog(mk(), { env: { OPENAI_API_KEY: 'k' }, fetchImpl: async () => { throw new Error('boom'); } });
    expect(out.failed).toHaveLength(4);
  });

  it('mergeRegistry replaces the providers checked, keeps the others, drops empty ones', () => {
    const prev = { anthropic: { a: { at: '2026-01-01', how: ['call'] } }, openai: { old: { at: '2026-01-01', how: ['call'] } } };
    expect(mergeRegistry(prev, { openai: { n: { at: '2026-11-24', how: ['call'] } }, deepseek: {} })).toEqual({
      anthropic: { a: { at: '2026-01-01', how: ['call'] } }, openai: { n: { at: '2026-11-24', how: ['call'] } },
    });
  });
});
