// Creates, on a running Routerly, the objects for the ROUT-1048 checks against mock.mjs:
// - router "rout1048-ds": one DeepSeek model on the mock (thinking, tools);
// - router "rout1048-quota": a DeepSeek model that always fails (500) then a model of a connection
//   flagged quotaBased (a quota model), to see router:fallback with quotaModel: true.
// Env: ROUTERLY_URL (default http://127.0.0.1:3000), ROUTERLY_TOKEN (admin session token;
// when absent, creates the first admin on an empty home), MOCK_URL (default http://127.0.0.1:47821).
// Writes the ids to $STATE (default /tmp/rout1048-e2e.json).
import fs from 'node:fs';

const U = process.env.ROUTERLY_URL ?? 'http://127.0.0.1:3000';
const MOCK = process.env.MOCK_URL ?? 'http://127.0.0.1:47821';
const STATE = process.env.STATE ?? '/tmp/rout1048-e2e.json';
const call = async (method, path, body, token) => {
  const r = await fetch(U + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
};

const admin = process.env.ROUTERLY_TOKEN
  ?? (await call('POST', '/api/setup/first-admin', { email: 'admin@example.test', password: 'Passw0rd!Passw0rd' })).token;
const model = async (label, endpoint, extra = {}) => {
  const conn = await call('POST', '/api/connections', { providerId: 'deepseek', label, credentials: { apiKey: 'sk-mock' }, endpoint, enabled: true, catalogSync: false, ...extra }, admin);
  return call('POST', '/api/instances', { connectionId: conn.id, upstreamModelId: 'deepseek-chat', contextWindow: 128000, capabilities: { thinking: true, reasoningEffort: true, tools: true }, cost: { inputPerMillion: 0.3, outputPerMillion: 1 } }, admin);
};
const ok = await model('rout1048-mock', `${MOCK}/v1`);
const broken = await model('rout1048-mock-fail', `${MOCK}/fail/v1`);
const quota = await model('rout1048-mock-quota', `${MOCK}/v1`, { quotaBased: true });
const ds = await call('POST', '/api/routers', { name: 'rout1048-ds', models: [{ modelId: ok.id }] }, admin);
const qr = await call('POST', '/api/routers', { name: 'rout1048-quota', models: [{ modelId: broken.id }, { modelId: quota.id }] }, admin);
fs.writeFileSync(STATE, JSON.stringify({ url: U, admin, ds: { id: ds.id, token: ds.token }, quota: { id: qr.id, token: qr.token } }, null, 2), { mode: 0o600 });
console.log(`ready: routers ${ds.id} (deepseek mock), ${qr.id} (fail -> quota model); state in ${STATE}`);
