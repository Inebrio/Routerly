#!/usr/bin/env node
// Repeatable check of a provider catalog (ROUT-870).
//   node scripts/catalog-verify.mjs <catalog.json|URL> [--provider p] [--prices official.json] [--registry file] [--write] [--timeout ms]
// Sends one minimal real call per model (chat completion, or embeddings when capabilities.embedding) to the provider
// endpoint of the catalog, with the key from <PROVIDER>_API_KEY (OPENAI_API_KEY, ANTHROPIC_API_KEY, DEEPSEEK_API_KEY...).
// A model passes `call`+`type` only with a 2xx answer on the endpoint of its type (chat or embeddings).
// `price` is added when --prices (prices read on the provider's official list: {provider: {id: {input, output, source}}})
// prints the same input/output prices as the catalog; without --prices a previous `price` is kept.
// Prints the models that do not answer (and the price differences) and exits 1 if any model does not answer.
// A provider without a key is skipped, never failed. Models with `deprecated: true` are not called.
//   --write            stamps `verified: { at, how }` in the catalog file (the copy to publish on Routerly-Providers);
//   --registry <file>  rewrites, for the providers checked, the product registry
//                      (packages/service/src/modules/catalog/verified.json) with the models that passed.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

/** One real call for a model. Returns { ok, status, error? }. Never throws. */
export async function probeModel(provider, endpoint, model, key, { fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  const base = endpoint.replace(/\/+$/, '');
  const embedding = model.capabilities?.embedding === true;
  let url, headers, body;
  if (provider === 'anthropic') {
    url = `${base}/v1/messages`;
    headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
    body = { model: model.id, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] };
  } else {
    url = `${base}/${embedding ? 'embeddings' : 'chat/completions'}`;
    headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
    // OpenAI reasoning models reject max_tokens; max_completion_tokens is accepted by every OpenAI chat model.
    const limit = provider === 'openai' ? { max_completion_tokens: 256 } : { max_tokens: 16 };
    body = embedding ? { model: model.id, input: 'ping' } : { model: model.id, ...limit, messages: [{ role: 'user', content: 'ping' }] };
  }
  try {
    const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) return { ok: true, status: res.status };
    let error;
    try { error = String((await res.json())?.error?.message ?? '').slice(0, 160) || undefined; } catch { /* no body */ }
    return { ok: false, status: res.status, ...(error ? { error } : {}) };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

const samePrice = (a, b) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 1e-9;

/**
 * Runs probeModel on every model. Returns { checked, failed, skipped, priceDiffs, records } where
 * records = { provider: { id: { at, how } } } for the models that passed. Mutates the catalog when write is on.
 */
export async function verifyCatalog(catalog, { only, write = false, env = process.env, fetchImpl, now = new Date(), timeoutMs, prices } = {}) {
  const failed = [], skipped = [], priceDiffs = [], records = {};
  let checked = 0;
  const at = now.toISOString().slice(0, 10);
  for (const [provider, entry] of Object.entries(catalog)) {
    if (only && provider !== only) continue;
    const key = env[`${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`];
    if (!key || !entry.endpoint) { skipped.push(provider); continue; }
    records[provider] = {};
    for (const model of entry.models) {
      if (model.deprecated) continue;
      checked++;
      const r = await probeModel(provider, entry.endpoint, model, key, { fetchImpl, timeoutMs });
      if (!r.ok) {
        failed.push({ provider, id: model.id, status: r.status, ...(r.error ? { error: r.error } : {}) });
        if (write) delete model.verified;
        continue;
      }
      const how = ['call', 'type'];
      const official = prices?.[provider]?.[model.id];
      if (prices?.[provider]) {
        if (official && samePrice(official.input, model.input) && samePrice(official.output, model.output)) how.push('price');
        else priceDiffs.push({ provider, id: model.id, catalog: [model.input, model.output], official: official ? [official.input, official.output] : null });
      } else if (model.verified?.how?.includes('price')) {
        how.push('price');
      }
      records[provider][model.id] = { at, how };
      if (write) model.verified = { at, how };
    }
  }
  return { checked, failed, skipped, priceDiffs, records };
}

/** Registry with the providers checked replaced by their records; the other providers are kept. */
export function mergeRegistry(registry, records) {
  const out = { ...registry, ...records };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => Object.keys(v).length > 0).sort(([a], [b]) => a.localeCompare(b)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    provider: { type: 'string' }, write: { type: 'boolean' }, timeout: { type: 'string' }, prices: { type: 'string' }, registry: { type: 'string' },
  } });
  const src = positionals[0];
  if (!src) { process.stderr.write('usage: catalog-verify.mjs <catalog.json|URL> [--provider p] [--prices official.json] [--registry file] [--write] [--timeout ms]\n'); process.exit(2); }
  const remote = /^https?:\/\//.test(src);
  if (remote && values.write) { process.stderr.write('--write needs a local catalog file\n'); process.exit(2); }
  const catalog = remote ? await (await fetch(src)).json() : JSON.parse(readFileSync(src, 'utf8'));
  const prices = values.prices ? JSON.parse(readFileSync(values.prices, 'utf8')) : undefined;
  const res = await verifyCatalog(catalog, { only: values.provider, write: values.write, prices, timeoutMs: values.timeout ? Number(values.timeout) : undefined });
  if (values.write) writeFileSync(src, JSON.stringify(catalog, null, 2) + '\n');
  if (values.registry) {
    const prev = existsSync(values.registry) ? JSON.parse(readFileSync(values.registry, 'utf8')) : {};
    writeFileSync(values.registry, JSON.stringify(mergeRegistry(prev, res.records), null, 2) + '\n');
  }
  const passed = Object.values(res.records).reduce((n, r) => n + Object.values(r).length, 0);
  const full = Object.values(res.records).reduce((n, r) => n + Object.values(r).filter(v => v.how.includes('price')).length, 0);
  process.stdout.write(`checked ${res.checked} models; answering: ${passed} (prices matching the official list: ${full}); not answering: ${res.failed.length}; providers without key: ${res.skipped.join(', ') || '-'}\n`);
  for (const f of res.failed) process.stdout.write(`  not answering  ${f.provider}/${f.id}  ${f.status || ''} ${f.error ?? ''}\n`);
  for (const d of res.priceDiffs) process.stdout.write(`  price differs  ${d.provider}/${d.id}  catalog ${d.catalog.join('/')}  official ${d.official ? d.official.join('/') : 'not listed'}\n`);
  process.exit(res.failed.length ? 1 : 0);
}
