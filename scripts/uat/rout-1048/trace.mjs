// Prints, for every call of the two ROUT-1048 routers (oldest first), the compat and fallback trace
// entries read back from GET /api/usage/:id, plus the routerly_fallbacks_total metric lines.
import fs from 'node:fs';

const s = JSON.parse(fs.readFileSync(process.env.STATE ?? '/tmp/rout1048-e2e.json', 'utf8'));
const h = { authorization: 'Bearer ' + s.admin };
for (const router of [s.ds.id, s.quota.id]) {
  const list = await (await fetch(`${s.url}/api/usage?routerId=${router}&period=custom&from=2020-01-01T00:00:00Z&pageSize=50`, { headers: h })).json();
  for (const r of (list.records ?? []).slice().reverse()) {
    const d = await (await fetch(`${s.url}/api/usage/${r.id}`, { headers: h })).json();
    const entries = (d.trace ?? []).filter((e) => /compat|fallback/.test(e.message ?? '')).map((e) => ({ m: e.message, d: e.details }));
    console.log(r.id, r.modelId, r.outcome, JSON.stringify(entries));
  }
}
const metrics = await (await fetch(`${s.url}/metrics`, { headers: { authorization: 'Bearer ' + (process.env.METRICS_TOKEN ?? s.admin) } })).text();
console.log(metrics.split('\n').filter((l) => l.startsWith('routerly_fallbacks_total')).join('\n') || 'routerly_fallbacks_total: not exposed at /metrics');
