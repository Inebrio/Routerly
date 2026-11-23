import { describe, it, expect } from 'vitest';
// @ts-expect-error plain .mjs script
import { verifyCatalog } from '../scripts/catalog-verify.mjs';

const res = (status: number) => ({ ok: status >= 200 && status < 300, status }) as Response;

describe('catalog-verify (ROUT-870)', () => {
  const mk = () => ({
    openai: { endpoint: 'https://x/v1', models: [
      { id: 'gpt-ok' }, { id: 'gpt-ghost' }, { id: 'old', deprecated: true }, { id: 'emb', capabilities: { embedding: true } },
    ] },
    nokey: { endpoint: 'https://y', models: [{ id: 'm' }] },
  });
  const fetchImpl = async (url: string, init: { body: string }) => {
    const m = JSON.parse(init.body).model;
    return res(m === 'gpt-ghost' ? 404 : 200);
  };

  it('lists the models that do not answer, skips deprecated and providers without key', async () => {
    const out = await verifyCatalog(mk(), { env: { OPENAI_API_KEY: 'k' }, fetchImpl });
    expect(out.checked).toBe(3);
    expect(out.failed).toEqual([{ provider: 'openai', id: 'gpt-ghost', status: 404 }]);
    expect(out.skipped).toEqual(['nokey']);
  });

  it('--write stamps responders with call+type and drops the stamp of the ones that stopped answering; keeps price', async () => {
    const cat = mk();
    (cat.openai.models[0] as Record<string, unknown>).verified = { at: '2026-01-01', how: ['call', 'price'] };
    (cat.openai.models[1] as Record<string, unknown>).verified = { at: '2026-01-01', how: ['call'] };
    await verifyCatalog(cat, { env: { OPENAI_API_KEY: 'k' }, fetchImpl, write: true, now: new Date('2026-11-23T10:00:00Z') });
    expect((cat.openai.models[0] as Record<string, unknown>).verified).toEqual({ at: '2026-11-23', how: ['call', 'type', 'price'] });
    expect((cat.openai.models[1] as Record<string, unknown>).verified).toBeUndefined();
  });

  it('a network error counts as not answering', async () => {
    const out = await verifyCatalog(mk(), { env: { OPENAI_API_KEY: 'k' }, fetchImpl: async () => { throw new Error('boom'); } });
    expect(out.failed).toHaveLength(3);
  });
});
