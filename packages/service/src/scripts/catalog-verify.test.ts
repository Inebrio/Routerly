import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyCatalog, failing, renderReport, exitCode, main, type VerifyDeps, type OfficialPrices, type Registry } from './catalog-verify.js';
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
for (const f of Object.values(prices.openai!)) f.read = '2026-11-24';
const notOffered = { ok: false, latencyMs: 0, code: 'model_not_offered' as const };

function deps(over: { fail?: Record<string, object> } = {}): VerifyDeps {
  return {
    test: async m => (over.fail?.[m.upstreamModelId!] ?? { ok: true, latencyMs: 1, kind: 'chat' }) as never,
  };
}
const fail = { 'gpt-gone': notOffered, 'gpt-5-pro': { ok: false, latencyMs: 0, code: 'not_testable', kind: 'responses_only' } };
const run = (d: VerifyDeps, previous: Registry = {}, today = '2026-11-24') =>
  verifyCatalog({ catalog: catalog(), keys: { openai: 'k' }, prices, previous, today, deps: d });
const rows = (r: Awaited<ReturnType<typeof run>>) => Object.fromEntries(r.providers.flatMap(p => p.rows).map(x => [x.id, `${x.state}${x.reason ? ':' + x.reason : ''}`]));

describe('catalog verify (ROUT-870)', () => {
  it('verified, price corrected to the official list, responses-only is not testable, a model the provider does not serve (strict 404) is removed', async () => {
    const r = await run(deps({ fail }));
    expect(rows(r)).toMatchObject({
      'gpt-ok': 'verified', 'gpt-dear': 'verified:price_corrected:1/2->9/9', 'gpt-5-pro': 'not_testable:not_testable:responses_only',
      'gpt-gone': 'removed:model_not_offered', 'gpt-reserved': 'verified',
    });
    expect(r.registry.openai!.verified['gpt-ok']).toEqual({ at: '2026-11-24', how: ['call', 'type', 'price'], kind: 'chat', inputPerMillion: 1, outputPerMillion: 2, priceSource: SRC, priceRead: '2026-11-24' });
    expect(r.registry.openai!.verified['gpt-dear']).toMatchObject({ inputPerMillion: 9, outputPerMillion: 9 });
    expect(r.catalog.openai!.models.find(m => m.id === 'gpt-dear')).toMatchObject({ input: 9, output: 9 });
    expect(Object.keys(r.registry.openai!.removed)).toEqual(['gpt-gone']);
    expect(r.catalog.openai!.models.some(m => m.id === 'gpt-gone')).toBe(false);
    expect(r.catalog.openai!.models.find(m => m.id === 'gpt-ok')!.verified).toEqual({ at: '2026-11-24', how: ['call', 'type', 'price'] });
    expect(failing(r)).toEqual([]);
  });

  it('a verified model that stops answering is listed and the run is a failure; two runs with the same outcome give the same registry', async () => {
    const first = await run(deps({ fail }));
    const again = await run(deps({ fail }), first.registry);
    expect(JSON.stringify(again.registry)).toBe(JSON.stringify(first.registry));
    const broken = await run(deps({ fail: { ...fail, 'gpt-ok': { ok: false, latencyMs: 0, code: 'unsupported_parameter' } } }), first.registry);
    expect(failing(broken).map(x => x.id)).toEqual(['gpt-ok']);
    expect(renderReport(broken)).toMatch(/## Non risponde più \(1\)\n- openai\/gpt-ok/);
    expect(broken.registry.openai!.verified['gpt-ok']).toBeUndefined();
  });

  it('a model that vanishes from the provider after being verified is both removed and reported', async () => {
    const first = await run(deps({ fail }));
    const gone = await run(deps({ fail: { ...fail, 'gpt-ok': notOffered } }), first.registry);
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

  const err = (code: string) => ({ ok: false, latencyMs: 0, code });
  const allFail = (code: string) => Object.fromEntries(catalog().openai!.models.map(m => [m.id, err(code)]));
  const ID = 'gpt-ok';

  // In a published catalog the corrected price is already in the entry; the fixture is never rewritten, so drop that record.
  const settled = (r: Registry): Registry => { const c = structuredClone(r); delete c.openai!.verified['gpt-dear']; return c; };

  it('a record that no longer describes the catalog entry (price changed) is not carried over', async () => {
    const first = await run(deps({ fail }));
    const r = await run(deps({ fail: { ...fail, 'gpt-dear': err('unreachable') } }), first.registry, '2026-11-25');
    expect(rows(r)['gpt-dear']).toBe('expired:record_mismatch');
    expect(exitCode(r)).toBe(3);
  });

  // One row of the rule table per case: what a never-verified and an already-verified model become.
  it.each([
    ['ok', { ok: true, latencyMs: 1, kind: 'chat' }, 'verified', 'verified', 0, true],
    ['type differs', { ok: true, latencyMs: 1, kind: 'embedding' }, 'unverified:type_differs:embedding', 'stale:type_differs:embedding', 1, false],
    ['not_chat_model', err('not_chat_model'), 'unverified:call_failed:not_chat_model', 'stale:call_failed:not_chat_model', 1, false],
    ['requires_audio', err('requires_audio'), 'unverified:call_failed:requires_audio', 'stale:call_failed:requires_audio', 1, false],
    ['unsupported_parameter', err('unsupported_parameter'), 'unverified:call_failed:unsupported_parameter', 'stale:call_failed:unsupported_parameter', 1, false],
    ['model_not_offered', notOffered, 'removed:model_not_offered', 'stale:model_not_offered', 1, false],
    ['not_testable', err('not_testable'), 'not_testable:not_testable:chat', 'not_testable:not_testable:chat', 0, false],
    ['rate_limited', err('rate_limited'), 'retry:rate_limited', 'retry:rate_limited', 0, true],
    ['unreachable', err('unreachable'), 'retry:unreachable', 'retry:unreachable', 0, true],
    ['upstream_error', err('upstream_error'), 'retry:upstream_error', 'retry:upstream_error', 0, true],
    ['auth_failed on one model', err('auth_failed'), 'access_denied', 'access_denied', 0, false],
  ])('%s: never verified and already verified', async (_n, res, never, was, code, stamped) => {
    const first = await run(deps({ fail }));
    const d = deps({ fail: { ...fail, [ID]: res } });
    const fresh = await run(d);
    expect(rows(fresh)[ID]).toBe(never);
    expect(exitCode(fresh)).toBe(0);
    const again = await run(d, first.registry, '2026-11-27');
    expect(rows(again)[ID]).toBe(was);
    expect(exitCode(again)).toBe(code);
    const model = again.catalog.openai!.models.find(m => m.id === ID);
    expect(!!model?.verified).toBe(stamped);
  });

  it('a transient error older than the grace period drops the stamp (exit 3), seven days keeps it', async () => {
    const first = await run(deps({ fail }));
    const d = deps({ fail: { ...fail, [ID]: err('upstream_error') } });
    const seventh = await run(d, first.registry, '2026-12-01');
    expect(seventh.registry.openai!.verified[ID]).toBeDefined();
    const eighth = await run(d, first.registry, '2026-12-02');
    expect(rows(eighth)[ID]).toBe('expired:last_verified:2026-11-24');
    expect(eighth.registry.openai!.verified[ID]).toBeUndefined();
    expect(exitCode(eighth)).toBe(3);
  });

  it('a price not read in the last seven days removes the stamp without failing the run', async () => {
    const first = await run(deps({ fail }));
    const later = await run(deps({ fail }), first.registry, '2026-12-02');
    expect(rows(later)[ID]).toBe('price_expired');
    expect(rows(await run(deps({ fail }), {}, '2026-12-02'))[ID]).toBe('unverified:price_unchecked');
    expect(later.catalog.openai!.models.find(m => m.id === ID)!.verified).toBeUndefined();
    expect(exitCode(later)).toBe(0);
  });

  it.each([
    ['all auth_failed', allFail('auth_failed')],
    ['401 on one and timeouts on the rest', { ...allFail('unreachable'), [ID]: err('auth_failed') }],
  ])('bad key (%s): previous stamps live seven days, the catalog is rebuilt from the registry, exit 3', async (_n, bad) => {
    const first = await run(deps({ fail }));
    const day3 = await run(deps({ fail: bad }), settled(first.registry), '2026-11-27');
    expect(day3.providers.find(p => p.provider === 'openai')).toMatchObject({ status: 'bad_key', kept: 3, keptUntil: '2026-12-01' });
    expect(day3.registry.openai).toEqual(settled(first.registry).openai);
    expect(day3.catalog.openai!.models.some(m => m.id === 'gpt-gone')).toBe(false);
    expect(day3.catalog.openai!.models.filter(m => m.verified)).toHaveLength(3);
    expect(exitCode(day3)).toBe(3);
    expect(renderReport(day3)).toMatch(/## Chiave non valida o assente \(1\)\n- openai — bad_key, 3 timbri mantenuti fino al 2026-12-01/);
    const day8 = await run(deps({ fail: bad }), settled(first.registry), '2026-12-02');
    expect(day8.catalog.openai!.models.filter(m => m.verified)).toHaveLength(0);
    expect(day8.providers.find(p => p.provider === 'openai')!.rows.map(r => r.state)).toEqual(['expired', 'expired', 'expired']);
  });

  it('a provider that answers nothing and no 401 is unreachable today', async () => {
    const first = await run(deps({ fail }));
    const down = await run(deps({ fail: allFail('unreachable') }), settled(first.registry), '2026-11-25');
    expect(down.providers.find(p => p.provider === 'openai')!.status).toBe('unreachable');
    expect(exitCode(down)).toBe(0);
  });

  it('missing key: with records it is a failure that keeps stamps, without records it is only reported', async () => {
    const first = await run(deps({ fail }));
    const r = await verifyCatalog({ catalog: catalog(), keys: {}, prices, previous: first.registry, today: '2026-11-25', deps: deps() });
    expect(r.providers.find(p => p.provider === 'openai')).toMatchObject({ status: 'missing_key', kept: 3 });
    expect(r.providers.find(p => p.provider === 'gemini')).toMatchObject({ status: 'no_key' });
    expect(r.registry.gemini).toBeUndefined();
    expect(exitCode(r)).toBe(3);
    expect(exitCode(await run(deps({ fail })))).toBe(0);
  });

  it('a stamp written by someone else in the input is dropped, for every provider, and is not a model that stopped answering', async () => {
    const input = catalog();
    const foreign = { at: '2026-11-20', how: ['call'] };
    input.openai!.models[0]!.verified = foreign;
    input.gemini!.models[0]!.verified = foreign;
    const r = await verifyCatalog({ catalog: input, keys: { openai: 'k' }, prices: {}, previous: {}, providers: ['openai'], today: '2026-11-24', deps: deps() });
    expect(r.catalog.openai!.models.some(m => m.verified)).toBe(false);
    expect(r.catalog.gemini!.models[0]!.verified).toBeUndefined();
    expect(failing(r)).toEqual([]);
  });

  it('exit 3 wins over exit 1 and the report holds both', async () => {
    const first = await run(deps({ fail }));
    const r = await run(deps({ fail: { ...fail, 'gpt-ok': notOffered, 'gpt-dear': err('unreachable') } }), first.registry, '2026-12-02');
    expect(failing(r).map(x => x.id)).toEqual(['gpt-ok']);
    expect(exitCode(r)).toBe(3);
  });

  it('a removal is kept by the next run', async () => {
    const r = await run(deps({ fail }));
    expect(r.providers.find(p => p.provider === 'gemini')).toMatchObject({ status: 'no_key' });
    const second = await run(deps({ fail }), r.registry);
    expect(Object.keys(second.registry.openai!.removed)).toEqual(['gpt-gone']);
  });

  it('command line: a missing registry is empty, a broken one throws (exit 2), the report is written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-'));
    const p = (n: string) => join(dir, n);
    writeFileSync(p('c.json'), JSON.stringify({ gemini: catalog().gemini }));
    writeFileSync(p('k.json'), '{}');
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const args = ['--catalog', p('c.json'), '--credentials', p('k.json'), '--registry', p('r.json'), '--report', p('rep'), '--write', p('w.json')];
    await main(args);
    expect(JSON.parse(readFileSync(p('rep.json'), 'utf-8'))).toMatchObject({ version: 2, exit: 0, providers: [{ provider: 'gemini', status: 'no_key' }] });
    expect(JSON.parse(readFileSync(p('r.json'), 'utf-8'))).toEqual({});
    writeFileSync(p('r.json'), '{broken');
    await expect(main(args)).rejects.toThrow();
    out.mockRestore();
    rmSync(dir, { recursive: true });
  });
});
