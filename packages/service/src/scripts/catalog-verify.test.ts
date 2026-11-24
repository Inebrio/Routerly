import { describe, it, expect } from 'vitest';
import { verifyCatalog, failing, renderReport, type VerifyDeps, type OfficialPrices, type Registry } from './catalog-verify.js';
import type { ProviderCatalog } from '../modules/catalog/fetcher.js';

const SRC = 'https://developers.openai.com/api/docs/pricing';
const catalog = (): ProviderCatalog => ({
  openai: { endpoint: 'https://api.openai.com/v1', models: [
    { id: 'gpt-ok', input: 1, output: 2 },
    { id: 'gpt-dear', input: 1, output: 2 },
    { id: 'gpt-5-pro', input: 15, output: 120 },
    { id: 'gpt-gone', input: 1, output: 2 },
    { id: 'gpt-reserved', input: 1, output: 2 },
    { id: 'gpt-slow', input: 1, output: 2 },
  ] },
  gemini: { endpoint: 'https://x', models: [{ id: 'gemini-a', input: 1, output: 1 }] },
});
const prices: OfficialPrices = { openai: {
  'gpt-ok': { input: 1, output: 2, source: SRC }, 'gpt-dear': { input: 9, output: 9, source: SRC },
  'gpt-5-pro': { input: 15, output: 120, source: SRC }, 'gpt-gone': { input: 1, output: 2, source: SRC },
  'gpt-reserved': { input: 1, output: 2, source: SRC }, 'gpt-slow': { input: 1, output: 2, source: SRC },
} };
const notOffered = { ok: false, latencyMs: 0, code: 'model_not_offered' as const };

function deps(over: { list?: string[] | Error; fail?: Record<string, object> } = {}): VerifyDeps {
  return {
    list: async () => { if (over.list instanceof Error) throw over.list; return (over.list ?? ['gpt-ok', 'gpt-dear', 'gpt-5-pro', 'gpt-reserved', 'gpt-slow']).map(id => ({ id, kind: undefined })); },
    test: async m => (over.fail?.[m.upstreamModelId!] ?? { ok: true, latencyMs: 1, kind: 'chat' }) as never,
  };
}
const fail = { 'gpt-gone': notOffered, 'gpt-reserved': notOffered, 'gpt-5-pro': { ok: false, latencyMs: 0, code: 'not_testable', kind: 'responses_only' } };
const run = (d: VerifyDeps, previous: Registry = {}, today = '2026-11-24') =>
  verifyCatalog({ catalog: catalog(), keys: { openai: 'k' }, prices, previous, today, deps: d });
const rows = (r: Awaited<ReturnType<typeof run>>) => Object.fromEntries(r.providers.flatMap(p => p.rows).map(x => [x.id, `${x.state}${x.reason ? ':' + x.reason : ''}`]));

describe('catalog verify (ROUT-870)', () => {
  it('verified, price corrected to the official list, responses-only is not testable, gone model is removed only when the provider does not list it', async () => {
    const r = await run(deps({ fail }));
    expect(rows(r)).toMatchObject({
      'gpt-ok': 'verified', 'gpt-dear': 'verified:price_corrected:1/2->9/9', 'gpt-5-pro': 'unverified:not_testable:responses_only',
      'gpt-gone': 'removed:model_not_offered', 'gpt-reserved': 'unverified:call_failed:model_not_offered',
    });
    expect(r.registry.openai!.verified['gpt-ok']).toEqual({ at: '2026-11-24', how: ['call', 'type', 'price'], kind: 'chat', inputPerMillion: 1, outputPerMillion: 2, priceSource: SRC });
    expect(r.registry.openai!.verified['gpt-dear']).toMatchObject({ inputPerMillion: 9, outputPerMillion: 9 });
    expect(r.catalog.openai!.models.find(m => m.id === 'gpt-dear')).toMatchObject({ input: 9, output: 9 });
    expect(Object.keys(r.registry.openai!.removed)).toEqual(['gpt-gone']);
    expect(r.catalog.openai!.models.some(m => m.id === 'gpt-gone')).toBe(false);
    expect(r.catalog.openai!.models.find(m => m.id === 'gpt-ok')!.verified).toEqual({ at: '2026-11-24', how: ['call', 'type', 'price'] });
    expect(failing(r)).toEqual([]);
  });

  it('a provider without a list removes nothing', async () => {
    const r = await run(deps({ fail, list: Object.assign(new Error('x'), { code: 'connection_listing_unsupported' }) }));
    expect(rows(r)['gpt-gone']).toBe('unverified:call_failed:model_not_offered');
    expect(r.registry.openai!.removed).toEqual({});
  });

  it('a verified model that stops answering is listed and the run is a failure; two runs with the same outcome give the same registry', async () => {
    const first = await run(deps({ fail }));
    const again = await run(deps({ fail }), first.registry);
    expect(JSON.stringify(again.registry)).toBe(JSON.stringify(first.registry));
    const broken = await run(deps({ fail: { ...fail, 'gpt-ok': { ok: false, latencyMs: 0, code: 'upstream_error' } } }), first.registry);
    expect(failing(broken).map(x => x.id)).toEqual(['gpt-ok']);
    expect(renderReport(broken)).toMatch(/## Non risponde più \(1\)\n- openai\/gpt-ok/);
    expect(broken.registry.openai!.verified['gpt-ok']).toBeUndefined();
  });

  it('a model that vanishes from the provider after being verified is both removed and reported', async () => {
    const first = await run(deps({ fail }));
    const gone = await run(deps({ fail: { ...fail, 'gpt-ok': notOffered }, list: ['gpt-dear', 'gpt-5-pro', 'gpt-reserved', 'gpt-slow'] }), first.registry);
    expect(failing(gone).map(x => x.id)).toEqual(['gpt-ok']);
    expect(gone.registry.openai!.removed['gpt-ok']).toBeDefined();
  });

  it('a transient error keeps the previous stamp and is not a failure', async () => {
    const first = await run(deps({ fail }));
    const slow = await run(deps({ fail: { ...fail, 'gpt-ok': { ok: false, latencyMs: 0, code: 'rate_limited' } } }), first.registry, '2026-11-25');
    expect(rows(slow)['gpt-ok']).toBe('retry:rate_limited');
    expect(slow.registry.openai!.verified['gpt-ok']!.at).toBe('2026-11-24');
    expect(failing(slow)).toEqual([]);
  });

  it('a bad key makes the whole provider unverifiable and touches nothing', async () => {
    const first = await run(deps({ fail }));
    const bad = await run(deps({ fail: { 'gpt-ok': { ok: false, latencyMs: 0, code: 'auth_failed' } } }), first.registry);
    expect(bad.providers.find(p => p.provider === 'openai')).toMatchObject({ unverifiable: 'auth_failed', rows: [] });
    expect(bad.registry).toEqual(first.registry);
    expect(failing(bad)).toEqual([]);
  });

  it('a provider without a key is reported and not verified; the second run sees a changed provider list', async () => {
    const r = await run(deps({ fail }));
    expect(r.providers.find(p => p.provider === 'gemini')).toMatchObject({ unverifiable: 'no_key' });
    const second = await run(deps({ fail, list: ['gpt-ok', 'gpt-dear', 'gpt-5-pro', 'gpt-reserved', 'gpt-slow', 'gpt-gone'] }), r.registry);
    expect(rows(second)['gpt-gone']).toBe('unverified:call_failed:model_not_offered');
    expect(second.registry.openai!.removed).toEqual({});
  });
});
