#!/usr/bin/env node
// Repeatable check of a provider catalog file (ROUT-870).
//   node scripts/catalog-verify.mjs <catalog.json> [--provider openai] [--write] [--timeout ms]
// Sends one minimal real call per model (chat completion, or embeddings when capabilities.embedding)
// to the provider endpoint of the catalog, with the key from <PROVIDER>_API_KEY (ANTHROPIC_API_KEY, OPENAI_API_KEY...).
// Prints the models that do not answer and exits 1 if there are any. A provider without a key is skipped, never failed.
//   --write  stamps `verified: { at, how: ["call","type"] }` on the models that answered (the file is rewritten);
//            "price" is added only by a person who checked the official price list: this script cannot know it.
// Models with `deprecated: true` are not called. Anthropic uses /v1/messages, every other provider the OpenAI-compatible API.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

/** One real call for a model. Returns { ok, status, how }. Never throws. */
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
    body = embedding ? { model: model.id, input: 'ping' } : { model: model.id, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] };
  }
  try {
    const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    // 400 on max_tokens/params: the model exists and answers; only 401/403/404/5xx/network mean "not usable".
    const ok = res.ok || res.status === 400 || res.status === 429;
    return { ok, status: res.status, how: ['call', 'type'] };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e), how: [] };
  }
}

/** Runs probeModel on every model; mutates the catalog with `verified` when write is on. Returns the list of failures. */
export async function verifyCatalog(catalog, { only, write = false, env = process.env, fetchImpl, now = new Date(), timeoutMs } = {}) {
  const failed = [], skipped = [];
  let checked = 0;
  for (const [provider, entry] of Object.entries(catalog)) {
    if (only && provider !== only) continue;
    const key = env[`${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`];
    if (!key || !entry.endpoint) { skipped.push(provider); continue; }
    for (const model of entry.models) {
      if (model.deprecated) continue;
      checked++;
      const r = await probeModel(provider, entry.endpoint, model, key, { fetchImpl, timeoutMs });
      if (r.ok) {
        if (write) {
          const prev = Array.isArray(model.verified?.how) ? model.verified.how : [];
          model.verified = { at: now.toISOString().slice(0, 10), how: [...new Set([...r.how, ...prev.filter(h => h === 'price')])] };
        }
      } else {
        failed.push({ provider, id: model.id, status: r.status, ...(r.error ? { error: r.error } : {}) });
        if (write) delete model.verified;
      }
    }
  }
  return { checked, failed, skipped };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { provider: { type: 'string' }, write: { type: 'boolean' }, timeout: { type: 'string' } } });
  if (!positionals[0]) { process.stderr.write('usage: catalog-verify.mjs <catalog.json> [--provider p] [--write] [--timeout ms]\n'); process.exit(2); }
  const catalog = JSON.parse(readFileSync(positionals[0], 'utf8'));
  const res = await verifyCatalog(catalog, { only: values.provider, write: values.write, timeoutMs: values.timeout ? Number(values.timeout) : undefined });
  if (values.write) writeFileSync(positionals[0], JSON.stringify(catalog, null, 2) + '\n');
  process.stdout.write(`checked ${res.checked} models; not answering: ${res.failed.length}; providers without key: ${res.skipped.join(', ') || '-'}\n`);
  for (const f of res.failed) process.stdout.write(`  ${f.provider}/${f.id}  ${f.status || f.error}\n`);
  process.exit(res.failed.length ? 1 : 0);
}
