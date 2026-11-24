/**
 * Repeatable verification of the provider catalog (ROUT-870).
 *
 * For every model of a provider it checks: the provider lists it (`listUpstreamModels`), the type (`modelKind`),
 * a real call (`testModelConfig`, the one model test of the product) and the price against the official list.
 * It writes nothing in the Routerly configuration and never renews an OAuth token.
 *
 *   npm run verify:catalog --workspace=packages/service -- --catalog <providers.json> --credentials <json provider→file>
 *     [--provider p,q] [--prices <official.json>] [--registry <verified.json>] [--write <catalog-to-publish.json>]
 *     [--report <prefix>]
 *
 * Exit 1 when a model that was verified no longer answers ("Non risponde più").
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { modelKind, type ModelInstance, type ModelTestResult, type ProviderConnection, type EffectiveModel } from '@routerly/shared';
import { resolveEffectiveModel } from '../modules/provider/resolve.js';
import { testModelConfig } from '../modules/provider/model-test.js';
import { listUpstreamModels, normalizeUpstreamId, type UpstreamModel } from '../modules/provider/upstream-models.js';
import { mapLimit } from '../lib/map-limit.js';
import type { ProviderCatalog, ProviderRegistry, VerificationRecord } from '../modules/catalog/fetcher.js';

type Entry = ProviderCatalog[string]['models'][number];
export type Registry = Record<string, ProviderRegistry>;
/** Facts read on the provider's official list: `source` is the URL of the page, `at` the day it was read. */
export type OfficialPrices = Record<string, Record<string, { input: number; output: number; source: string; at?: string; read?: string }>>;

export interface VerifyDeps {
  test: (m: EffectiveModel) => Promise<ModelTestResult>;
  list: (c: ProviderConnection, o: { refresh: boolean }) => Promise<UpstreamModel[]>;
}
const realDeps: VerifyDeps = { test: m => testModelConfig(m), list: listUpstreamModels };

const TRANSIENT = new Set(['rate_limited', 'unreachable']);
const CONCURRENCY = 4;
const TIMEOUT_MS = 30_000;

export type State = 'verified' | 'removed' | 'stale' | 'retry' | 'unverified';
export interface Row { provider: string; id: string; state: State; reason?: string; }
export interface ProviderReport {
  provider: string;
  /** Set when nothing of the provider was touched (no key, bad key, ...). */
  unverifiable?: string;
  rows: Row[];
}
export interface VerifyResult { today: string; providers: ProviderReport[]; registry: Registry; catalog: ProviderCatalog; }

const sortKeys = <T>(o: Record<string, T>): Record<string, T> => Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]!]));

function withTimeout<T>(p: Promise<T>): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'unreachable' })), TIMEOUT_MS); })]).finally(() => clearTimeout(t));
}

/** One model: what the call, the type and the price say. Never throws. */
async function checkModel(provider: string, entry: Entry, conn: ProviderConnection, deps: VerifyDeps, official: OfficialPrices): Promise<{ row: Omit<Row, 'provider'>; notOffered?: true }> {
  const kind = modelKind(entry);
  const instance: ModelInstance = {
    id: `${provider}/${entry.id}`, connectionId: conn.id, upstreamModelId: entry.id,
    cost: { inputPerMillion: entry.input, outputPerMillion: entry.output }, contextWindow: 0,
    ...(entry.capabilities ? { capabilities: entry.capabilities } : {}),
  };
  let res: ModelTestResult;
  try { res = await withTimeout(deps.test(resolveEffectiveModel(instance, conn))); }
  catch { res = { ok: false, latencyMs: 0, code: 'unreachable' }; }
  if (!res.ok) {
    if (res.code === 'not_testable') return { row: { id: entry.id, state: 'unverified', reason: `not_testable:${res.kind ?? kind}` } };
    if (res.code === 'auth_failed') return { row: { id: entry.id, state: 'retry', reason: 'auth_failed' } };
    if (res.code && TRANSIENT.has(res.code)) return { row: { id: entry.id, state: 'retry', reason: res.code } };
    if (res.code === 'model_not_offered') return { row: { id: entry.id, state: 'unverified', reason: 'call_failed:model_not_offered' }, notOffered: true };
    return { row: { id: entry.id, state: 'unverified', reason: `call_failed:${res.code ?? 'upstream_error'}` } };
  }
  if (res.kind !== undefined && res.kind !== kind) return { row: { id: entry.id, state: 'unverified', reason: `type_differs:${res.kind}` } };
  const fact = official[provider]?.[entry.id];
  if (!fact) return { row: { id: entry.id, state: 'unverified', reason: 'price_unchecked' } };
  // The official list wins: the registry and the catalog to publish carry its price. The product stamps the model only when the
  // published catalog has the same price, so until it is published the entry stays unverified (fetcher: record does not match).
  const differs = fact.input !== entry.input || fact.output !== entry.output;
  return { row: { id: entry.id, state: 'verified', ...(differs ? { reason: `price_corrected:${entry.input}/${entry.output}->${fact.input}/${fact.output}` } : {}) } };
}

export interface VerifyOptions {
  catalog: ProviderCatalog;
  /** provider → API key. A provider without a key is reported `no_key` and not touched. */
  keys: Record<string, string>;
  prices: OfficialPrices;
  previous: Registry;
  providers?: string[];
  today: string;
  deps?: VerifyDeps;
}

export async function verifyCatalog(o: VerifyOptions): Promise<VerifyResult> {
  const deps = o.deps ?? realDeps;
  const registry: Registry = structuredClone(o.previous);
  const catalog: ProviderCatalog = structuredClone(o.catalog);
  const providers: ProviderReport[] = [];

  for (const provider of Object.keys(o.catalog).filter(p => !o.providers || o.providers.includes(p))) {
    const entry = o.catalog[provider]!;
    const key = o.keys[provider];
    if (!key) { providers.push({ provider, unverifiable: 'no_key', rows: [] }); continue; }
    if (!entry.models.length) continue;
    const conn: ProviderConnection = { id: `verify-${provider}`, providerId: provider as ProviderConnection['providerId'], label: provider, credentials: { apiKey: key }, endpoint: entry.endpoint, enabled: true };

    // The provider's own list. Unreadable list = never a reason to remove anything.
    let offered: Set<string> | undefined;
    try { offered = new Set((await deps.list(conn, { refresh: true })).map(m => normalizeUpstreamId(m.id))); }
    catch (e) { if ((e as { code?: string }).code === 'upstream_unauthorized') { providers.push({ provider, unverifiable: 'auth_failed', rows: [] }); continue; } }

    const live = entry.models.filter(m => !m.deprecated);
    const checked = await mapLimit(live, CONCURRENCY, async m => ({ m, ...(await checkModel(provider, m, conn, deps, o.prices)) }));
    if (checked.some(c => c.row.reason === 'auth_failed')) { providers.push({ provider, unverifiable: 'auth_failed', rows: [] }); continue; }

    const prev = registry[provider] ?? { verified: {}, removed: {} };
    const wasVerified = (m: Entry): boolean => !!m.verified || Object.hasOwn(prev.verified, m.id);
    const next: ProviderRegistry = { verified: {}, removed: {} };
    const rows: Row[] = [];
    for (const c of checked) {
      let { row } = c;
      const m = c.m;
      if (row.state === 'verified') {
        const fact = o.prices[provider]![m.id]!;
        const rec: VerificationRecord = { at: o.today, how: ['call', 'type', 'price'], kind: modelKind(m), inputPerMillion: fact.input, outputPerMillion: fact.output, priceSource: fact.source };
        next.verified[m.id] = rec;
      } else if (c.notOffered && offered && !offered.has(normalizeUpstreamId(m.id))) {
        row = { id: m.id, state: wasVerified(m) ? 'stale' : 'removed', reason: 'model_not_offered' };
        next.removed[m.id] = { at: o.today, reason: 'model_not_offered' };
      } else if (row.state === 'retry') {
        const rec = prev.verified[m.id];
        if (rec) next.verified[m.id] = rec; // transient failure: the previous stamp stays, the model is "to retry"
      } else if (wasVerified(m)) {
        row = { ...row, state: 'stale' };
      }
      rows.push({ provider, ...row });
    }
    // Earlier removals stay unless the provider lists the model again; models not in the catalog any more need no entry.
    for (const [id, r] of Object.entries(prev.removed)) if (!next.removed[id] && !offered?.has(normalizeUpstreamId(id)) && entry.models.some(m => m.id === id)) next.removed[id] = r;
    registry[provider] = { verified: sortKeys(next.verified), removed: sortKeys(next.removed) };

    // Catalog to publish: removed models out, verified ones stamped.
    catalog[provider] = { ...entry, models: entry.models.filter(m => !next.removed[m.id]).map(m => {
      const rec = next.verified[m.id];
      if (!rec) { const { verified: _v, ...rest } = m; return rest; }
      return { ...m, input: rec.inputPerMillion, output: rec.outputPerMillion, verified: { at: rec.at, how: rec.how } };
    }) };
    providers.push({ provider, rows });
  }
  return { today: o.today, providers, registry: Object.fromEntries(Object.keys(registry).sort().map(k => [k, registry[k]!])), catalog };
}

export function failing(r: VerifyResult): Row[] { return r.providers.flatMap(p => p.rows.filter(x => x.state === 'stale')); }

export function renderReport(r: VerifyResult): string {
  const rows = r.providers.flatMap(p => p.rows);
  const sect = (title: string, items: string[]): string[] => [`## ${title} (${items.length})`, ...(items.length ? items.map(i => `- ${i}`) : ['- nessuno']), ''];
  const line = (x: Row): string => `${x.provider}/${x.id}${x.reason ? ` — ${x.reason}` : ''}`;
  return [
    `# Verifica del catalogo, ${r.today}`, '',
    ...sect('Non risponde più', rows.filter(x => x.state === 'stale').map(line)),
    ...sect('Da riprovare (errore transitorio, timbro precedente mantenuto)', rows.filter(x => x.state === 'retry').map(line)),
    ...sect('Tolti dal catalogo (il provider non li serve)', rows.filter(x => x.state === 'removed').map(line)),
    ...sect('Mai verificati', rows.filter(x => x.state === 'unverified').map(line)),
    ...sect('Verificati', rows.filter(x => x.state === 'verified').map(line)),
    ...sect('Provider non verificabili oggi', r.providers.filter(p => p.unverifiable).map(p => `${p.provider} — ${p.unverifiable}`)),
  ].join('\n');
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf-8')) as T;

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const { values: a } = parseArgs({ args: argv, options: {
    catalog: { type: 'string' }, credentials: { type: 'string' }, provider: { type: 'string' }, prices: { type: 'string' },
    registry: { type: 'string' }, write: { type: 'string' }, report: { type: 'string' },
  } });
  if (!a.catalog || !a.credentials) {
    process.stderr.write('Usage: verify:catalog --catalog <providers.json> --credentials <json provider→file> [--provider p,q] [--prices file] [--registry verified.json] [--write file] [--report prefix]\n');
    process.exit(2);
  }
  const files = readJson<Record<string, string>>(a.credentials);
  // Keys are read from the files and never printed or written anywhere.
  const keys = Object.fromEntries(Object.entries(files).map(([p, f]) => [p, readFileSync(f, 'utf-8').trim()]));
  const previous = a.registry ? readJson<Registry>(a.registry) : {};
  const result = await verifyCatalog({
    catalog: readJson<ProviderCatalog>(a.catalog), keys, previous,
    prices: a.prices ? readJson<OfficialPrices>(a.prices) : {},
    ...(a.provider ? { providers: a.provider.split(',') } : {}),
    today: new Date().toISOString().slice(0, 10),
  });
  const md = renderReport(result);
  process.stdout.write(md + '\n');
  if (a.report) { writeFileSync(`${a.report}.md`, md + '\n'); writeFileSync(`${a.report}.json`, JSON.stringify(result.providers, null, 2) + '\n'); }
  if (a.registry) writeFileSync(a.registry, JSON.stringify(result.registry, null, 2) + '\n');
  if (a.write) writeFileSync(a.write, JSON.stringify(result.catalog, null, 2) + '\n');
  if (failing(result).length) process.exit(1);
}

/* v8 ignore start -- entrypoint guard, only exercised when run as `node dist/scripts/catalog-verify.js` */
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => { process.stderr.write(`${(err as Error).message}\n`); process.exit(2); });
}
/* v8 ignore stop */
