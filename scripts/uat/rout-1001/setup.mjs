// Creates, on a running Routerly with an empty home, the objects for the ROUT-1001 checks against mock.mjs:
// - router "rout1001-cool": model "cool" (always 429, retry-after 90) and models "tiny" and "tiny2" (context window 64; two, since a single remaining candidate skips the policies),
//   context policy on: after one call "cool" is in cooldown and both are excluded by context for a long prompt;
// - router "rout1001-ctx": two models with context window 64, context policy on: excluded for a long prompt.
// Env: ROUTERLY_URL, MOCK_URL, STATE (default /tmp/rout1001-e2e.json).
import fs from 'node:fs';

const U = process.env.ROUTERLY_URL ?? 'http://127.0.0.1:3000';
const MOCK = process.env.MOCK_URL ?? 'http://127.0.0.1:47831';
const STATE = process.env.STATE ?? '/tmp/rout1001-e2e.json';
const call = async (method, path, body, token) => {
  const r = await fetch(U + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
};
const admin = process.env.ROUTERLY_TOKEN
  ?? (await call('POST', '/api/setup/first-admin', { email: 'admin@example.test', password: 'Passw0rd!Passw0rd' })).token;
const model = async (label, endpoint, contextWindow) => {
  const conn = await call('POST', '/api/connections', { providerId: 'deepseek', label, credentials: { apiKey: 'sk-mock' }, endpoint, enabled: true, catalogSync: false }, admin);
  return call('POST', '/api/instances', { connectionId: conn.id, upstreamModelId: 'deepseek-chat', contextWindow, capabilities: { tools: true }, cost: { inputPerMillion: 0.3, outputPerMillion: 1 } }, admin);
};
const cool = await model('rout1001-cool', `${MOCK}/cool/v1`, 128000);
const tiny = await model('rout1001-tiny', `${MOCK}/v1`, 64);
const tiny2 = await model('rout1001-tiny2', `${MOCK}/v1`, 64);
const policies = [{ type: 'context', enabled: true }];
const cr = await call('POST', '/api/routers', { name: 'rout1001-cool', models: [{ modelId: cool.id }, { modelId: tiny.id }, { modelId: tiny2.id }], policies }, admin);
const xr = await call('POST', '/api/routers', { name: 'rout1001-ctx', models: [{ modelId: tiny.id }, { modelId: tiny2.id }], policies }, admin);
fs.writeFileSync(STATE, JSON.stringify({ url: U, admin, cool: { id: cr.id, token: cr.token }, ctx: { id: xr.id, token: xr.token } }, null, 2), { mode: 0o600 });
console.log(`ready: routers ${cr.id} (cooldown + context), ${xr.id} (context only); state in ${STATE}`);
