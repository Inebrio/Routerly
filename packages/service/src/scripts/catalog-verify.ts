/**
 * Repeatable verification of the provider catalog (ROUT-870).
 *
 * For every model of a provider it checks: the type (`modelKind`), a real call (`testModelConfig`, the one model test of
 * the product; a strict 404 means the provider does not serve the model) and the price against the official list.
 * It writes nothing in the Routerly configuration and never renews an OAuth token.
 *
 *   npm run verify:catalog --workspace=packages/service -- --catalog <providers.json> --credentials <json provider→file>
 *     [--provider p,q] [--prices <official.json>] [--registry <registry.json>] [--write <catalog-to-publish.json>]
 *     [--report <prefix>]
 *
 * A stamp in the catalog written by `--write` comes only from the resulting registry: every `verified` of the input is
 * dropped (ROUT-884). Exit code: 0 ok, 1 a verified model stopped answering, 3 a key is invalid or missing for a provider
 * that had one, or a stamp expired without a new verification, 2 the script failed. 3 wins over 1.
 * `--report` is always written and carries every case.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { modelKind, type ModelInstance, type ModelTestResult, type ProviderConnection, type EffectiveModel, type ModelKind } from '@routerly/shared';
import { resolveEffectiveModel } from '../modules/provider/resolve.js';
import { testModelConfig } from '../modules/provider/model-test.js';
import { mapLimit } from '../lib/map-limit.js';
import type { ProviderCatalog } from '../modules/catalog/fetcher.js';

// The published stamp (`verified`) is written by this script only; the catalog type of the product no longer carries it (ROUT-938).
type Entry = ProviderCatalog[string]['models'][number] & { verified?: unknown };
export type Catalog = Record<string, { endpoint: string; models: Entry[] }>;

/**
 * What a verification run measured for one model (ROUT-870). The stamp is valid only for these values:
 * it applies to a catalog entry of the same type and the same prices, never to anything else.
 */
export interface VerificationRecord {
  at: string;
  how: string[];
  kind: ModelKind;
  inputPerMillion: number;
  outputPerMillion: number;
  /** URL of the official price list the prices were read from. */
  priceSource: string;
  /** Day the price was last read on that page (absent on records written before ROUT-884). */
  priceRead?: string;
}
export interface ProviderRegistry {
  verified: Record<string, VerificationRecord>;
  /** Models the provider no longer serves: 404 on a real call AND absent from the provider's own list. */
  removed: Record<string, { at: string; reason: string }>;
}
export type Registry = Record<string, ProviderRegistry>;
/** Facts read on the provider's official list: `source` is the URL of the page, `at` the day it was read. */
export type OfficialPrices = Record<string, Record<string, { input: number; output: number; source: string; at?: string; read?: string }>>;

export interface VerifyDeps {
  test: (m: EffectiveModel) => Promise<ModelTestResult>;
}
const realDeps: VerifyDeps = { test: m => testModelConfig(m) };

const TRANSIENT = new Set(['rate_limited', 'unreachable', 'upstream_error']);
/** Days a stamp survives without a new confirmation. */
export const GRACE_DAYS = 7;
/** Days an official price read stays good enough to confirm a model. */
export const PRICE_MAX_AGE_DAYS = 7;
/** Version of the report: the daily run refuses to publish with a script that does not write it. */
export const REPORT_VERSION = 2;
const CONCURRENCY = 4;
const TIMEOUT_MS = 30_000;

export type State = 'verified' | 'removed' | 'stale' | 'retry' | 'expired' | 'price_expired' | 'access_denied' | 'not_testable' | 'unverified';
export interface Row { provider: string; id: string; state: State; reason?: string; }
export interface ProviderReport {
  provider: string;
  /** `no_key`: never had one. `bad_key` / `missing_key`: it had stamps and the key no longer works. `unreachable`: no answer today. */
  status?: 'no_key' | 'bad_key' | 'missing_key' | 'unreachable';
  /** Stamps kept without a new verification (bad or missing key), and the last day the oldest one is valid. */
  kept?: number;
  keptUntil?: string;
  rows: Row[];
}
export interface VerifyResult { today: string; providers: ProviderReport[]; registry: Registry; catalog: Catalog; }

const sortKeys = <T>(o: Record<string, T>): Record<string, T> => Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]!]));

function withTimeout<T>(p: Promise<T>): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'unreachable' })), TIMEOUT_MS); })]).finally(() => clearTimeout(t));
}

const addDays = (day: string, n: number): string => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);
const fresh = (day: string | undefined, today: string, max: number): boolean => !!day && addDays(day, max) >= today;

/** The call and nothing else. Never throws. */
async function callModel(entry: Entry, provider: string, conn: ProviderConnection, deps: VerifyDeps): Promise<ModelTestResult> {
  const instance: ModelInstance = {
    id: `${provider}/${entry.id}`, connectionId: conn.id, upstreamModelId: entry.id,
    ...(entry.input !== undefined && entry.output !== undefined ? { cost: { inputPerMillion: entry.input, outputPerMillion: entry.output } } : {}), contextWindow: 0,
    ...(entry.capabilities ? { capabilities: entry.capabilities } : {}),
  };
  try { return await withTimeout(deps.test(resolveEffectiveModel(instance, conn))); }
  catch { return { ok: false, latencyMs: 0, code: 'unreachable' }; }
}

const isTransient = (r: ModelTestResult): boolean => !r.ok && TRANSIENT.has(r.code ?? 'upstream_error');
/** The provider answered about this model: the key is accepted (`not_testable` never calls). */
const answered = (r: ModelTestResult): boolean => r.ok || (!isTransient(r) && r.code !== 'auth_failed' && r.code !== 'not_testable');

export interface VerifyOptions {
  catalog: Catalog;
  /** provider → API key. */
  keys: Record<string, string>;
  prices: OfficialPrices;
  previous: Registry;
  providers?: string[];
  today: string;
  deps?: VerifyDeps;
}

/** The stamps of `prev` that survive without a new confirmation: young enough and still describing the catalog entry. */
function carryOver(prev: ProviderRegistry, models: Entry[], today: string, ids: Iterable<string> = Object.keys(prev.verified)): { kept: ProviderRegistry['verified']; expired: Array<{ id: string; reason: string }> } {
  const kept: ProviderRegistry['verified'] = {};
  const expired: Array<{ id: string; reason: string }> = [];
  for (const id of ids) {
    const rec = Object.hasOwn(prev.verified, id) ? prev.verified[id] : undefined;
    const m = models.find(x => x.id === id);
    if (!rec || !m || m.deprecated) continue;
    if (!fresh(rec.at, today, GRACE_DAYS)) expired.push({ id, reason: `last_verified:${rec.at}` });
    else if (rec.kind !== modelKind(m) || rec.inputPerMillion !== m.input || rec.outputPerMillion !== m.output) expired.push({ id, reason: 'record_mismatch' });
    else kept[id] = rec;
  }
  return { kept, expired };
}

/** The entry to publish: removed models out, stamps only from the registry (whatever the input said). */
function publishable(entry: Catalog[string], reg: ProviderRegistry | undefined): Catalog[string] {
  return { ...entry, models: (entry.models ?? []).filter(m => !(reg && Object.hasOwn(reg.removed, m.id))).map(m => {
    const { verified: _v, ...rest } = m;
    const rec = reg && Object.hasOwn(reg.verified, m.id) ? reg.verified[m.id] : undefined;
    return rec ? { ...rest, input: rec.inputPerMillion, output: rec.outputPerMillion, verified: { at: rec.at, how: rec.how } } : rest;
  }) };
}

export async function verifyCatalog(o: VerifyOptions): Promise<VerifyResult> {
  const deps = o.deps ?? realDeps;
  const registry: Registry = structuredClone(o.previous);
  const providers: ProviderReport[] = [];

  for (const [provider, entry] of Object.entries(o.catalog)) {
    const prev = registry[provider] ?? { verified: {}, removed: {} };
    // Earlier removals stay while the published catalog still lists the model; models not in the catalog any more need no entry.
    const stillListed = Object.fromEntries(Object.entries(prev.removed).filter(([id]) => entry.models.some(m => m.id === id)));

    if (o.providers && !o.providers.includes(provider)) {
      // Not checked in this run: its registry is not rewritten, but only stamps still valid reach the catalog.
      if (registry[provider]) registry[provider] = { verified: carryOver(prev, entry.models, o.today).kept, removed: prev.removed };
      continue;
    }

    const report: ProviderReport = { provider, rows: [] };
    const row = (id: string, state: State, reason?: string): void => { report.rows.push({ provider, id, state, ...(reason ? { reason } : {}) }); };
    const next: ProviderRegistry = { verified: {}, removed: {} };
    /** Bad or missing key: the previous stamps live until the grace period ends. */
    const keepPrevious = (status: 'bad_key' | 'missing_key'): void => {
      const { kept, expired } = carryOver(prev, entry.models, o.today);
      next.verified = kept; next.removed = stillListed;
      for (const x of expired) row(x.id, 'expired', x.reason);
      const dates = Object.values(kept).map(r => r.at).sort();
      Object.assign(report, { status, kept: dates.length, ...(dates[0] ? { keptUntil: addDays(dates[0], GRACE_DAYS) } : {}) });
    };

    const key = o.keys[provider];
    if (!key) {
      if (Object.keys(prev.verified).length || Object.keys(prev.removed).length) keepPrevious('missing_key');
      else report.status = 'no_key';
    } else {
      const conn: ProviderConnection = { id: `verify-${provider}`, providerId: provider as ProviderConnection['providerId'], label: provider, credentials: { apiKey: key }, endpoint: entry.endpoint, enabled: true };
      const checked = await mapLimit(entry.models.filter(m => !m.deprecated), CONCURRENCY, async m => ({ m, res: await callModel(m, provider, conn, deps) }));
      const anyAnswer = checked.some(c => answered(c.res));
      if (!anyAnswer && checked.some(c => c.res.code === 'auth_failed')) keepPrevious('bad_key');
      else {
        if (!anyAnswer && checked.some(c => isTransient(c.res))) report.status = 'unreachable';
        for (const { m, res } of checked) {
          const was = Object.hasOwn(prev.verified, m.id);
          const kind = modelKind(m);
          const broke = (reason: string): void => row(m.id, was ? 'stale' : 'unverified', reason);
          if (res.ok) {
            if (res.kind !== undefined && res.kind !== kind) { broke(`type_differs:${res.kind}`); continue; }
            const fact = o.prices[provider]?.[m.id];
            const read = fact?.read ?? fact?.at;
            if (!fact || !fresh(read, o.today, PRICE_MAX_AGE_DAYS)) { row(m.id, was ? 'price_expired' : 'unverified', was ? undefined : 'price_unchecked'); continue; }
            // The official list wins: the registry and the catalog to publish carry its price.
            next.verified[m.id] = { at: o.today, how: ['call', 'type', 'price'], kind, inputPerMillion: fact.input, outputPerMillion: fact.output, priceSource: fact.source, priceRead: read! };
            row(m.id, 'verified', fact.input !== m.input || fact.output !== m.output ? `price_corrected:${m.input}/${m.output}->${fact.input}/${fact.output}` : undefined);
          } else if (res.code === 'not_testable') row(m.id, 'not_testable', `not_testable:${res.kind ?? kind}`);
          else if (res.code === 'auth_failed') row(m.id, 'access_denied');
          else if (isTransient(res)) {
            const { kept, expired } = carryOver(prev, entry.models, o.today, [m.id]);
            Object.assign(next.verified, kept);
            if (expired.length) row(m.id, 'expired', expired[0]!.reason);
            else row(m.id, 'retry', res.code ?? 'upstream_error');
          } else if (res.code === 'model_not_offered') {
            next.removed[m.id] = { at: o.today, reason: 'model_not_offered' };
            row(m.id, was ? 'stale' : 'removed', 'model_not_offered');
          } else broke(`call_failed:${res.code}`);
        }
        next.removed = { ...stillListed, ...next.removed };
      }
    }
    if (report.status !== 'no_key') registry[provider] = { verified: sortKeys(next.verified), removed: sortKeys(next.removed) };
    providers.push(report);
  }

  const catalog: Catalog = Object.fromEntries(Object.entries(structuredClone(o.catalog)).map(([p, e]) => [p, publishable(e, registry[p])]));
  return { today: o.today, providers, registry: sortKeys(registry), catalog };
}

export function failing(r: VerifyResult): Row[] { return r.providers.flatMap(p => p.rows.filter(x => x.state === 'stale')); }

export function exitCode(r: VerifyResult): 0 | 1 | 3 {
  if (r.providers.some(p => p.status === 'bad_key' || p.status === 'missing_key' || p.rows.some(x => x.state === 'expired'))) return 3;
  return failing(r).length ? 1 : 0;
}

export function renderReport(r: VerifyResult): string {
  const rows = r.providers.flatMap(p => p.rows);
  const sect = (title: string, items: string[]): string[] => [`## ${title} (${items.length})`, ...(items.length ? items.map(i => `- ${i}`) : ['- nessuno']), ''];
  const line = (x: Row): string => `${x.provider}/${x.id}${x.reason ? ` — ${x.reason}` : ''}`;
  const of = (state: State): string[] => rows.filter(x => x.state === state).map(line);
  const providersIn = (...status: Array<ProviderReport['status']>): string[] => r.providers.filter(p => status.includes(p.status))
    .map(p => `${p.provider} — ${p.status}${p.kept !== undefined ? `, ${p.kept} timbri mantenuti${p.keptUntil ? ` fino al ${p.keptUntil}` : ''}` : ''}`);
  return [
    `# Verifica del catalogo, ${r.today}`, '',
    ...sect('Non risponde più', of('stale')),
    ...sect('Chiave non valida o assente', providersIn('bad_key', 'missing_key')),
    ...sect('Timbro scaduto senza nuova verifica', of('expired')),
    ...sect('Prezzo non più confermato', of('price_expired')),
    ...sect('Da riprovare (errore transitorio, timbro precedente mantenuto)', of('retry')),
    ...sect("Accesso negato dall'account", of('access_denied')),
    ...sect('Non provabile col test', of('not_testable')),
    ...sect('Tolti dal catalogo (il provider non li serve)', of('removed')),
    ...sect('Mai verificati', of('unverified')),
    ...sect('Verificati', of('verified')),
    ...sect('Provider non raggiungibili oggi', providersIn('unreachable')),
    ...sect('Provider non verificabili oggi', providersIn('no_key')),
  ].join('\n');
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf-8')) as T;

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const { values: a } = parseArgs({ args: argv, options: {
    catalog: { type: 'string' }, credentials: { type: 'string' }, provider: { type: 'string' }, prices: { type: 'string' },
    registry: { type: 'string' }, write: { type: 'string' }, report: { type: 'string' },
  } });
  if (!a.catalog || !a.credentials) {
    process.stderr.write('Usage: verify:catalog --catalog <providers.json> --credentials <json provider→file> [--provider p,q] [--prices file] [--registry registry.json] [--write file] [--report prefix]\n');
    process.exit(2);
  }
  const files = readJson<Record<string, string>>(a.credentials);
  // Keys are read from the files and never printed or written anywhere.
  const keys = Object.fromEntries(Object.entries(files).map(([p, f]) => [p, readFileSync(f, 'utf-8').trim()]));
  // A registry that does not exist yet is empty; a broken one is an error.
  const previous = a.registry && existsSync(a.registry) ? readJson<Registry>(a.registry) : {};
  const result = await verifyCatalog({
    catalog: readJson<Catalog>(a.catalog), keys, previous,
    prices: a.prices ? readJson<OfficialPrices>(a.prices) : {},
    ...(a.provider ? { providers: a.provider.split(',') } : {}),
    today: new Date().toISOString().slice(0, 10),
  });
  const md = renderReport(result);
  const code = exitCode(result);
  process.stdout.write(md + '\n');
  if (a.report) {
    writeFileSync(`${a.report}.md`, md + '\n');
    writeFileSync(`${a.report}.json`, JSON.stringify({ version: REPORT_VERSION, today: result.today, exit: code, providers: result.providers }, null, 2) + '\n');
  }
  if (a.registry) writeFileSync(a.registry, JSON.stringify(result.registry, null, 2) + '\n');
  if (a.write) writeFileSync(a.write, JSON.stringify(result.catalog, null, 2) + '\n');
  if (code) process.exit(code);
}

/* v8 ignore start -- entrypoint guard, only exercised when run as `node dist/scripts/catalog-verify.js` */
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => { process.stderr.write(`${(err as Error).message}\n`); process.exit(2); });
}
/* v8 ignore stop */
