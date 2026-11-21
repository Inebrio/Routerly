#!/usr/bin/env node
/**
 * Response rewrite benchmark (ROUT-562 AC7): sends known texts through a real Routerly
 * instance with the rewrite postprocessor on, and measures what the operator pays for it.
 *
 * The upstream model is a local echo server (a `custom` model pointing at it), so the text the
 * rewrite receives is exactly the input text: the corpus, or a watermarked sample from
 * `synthid.py generate`. Everything after the upstream is the real pipeline: eligibility, the
 * `llm` backend on a real rewriter model, the deterministic checks, the trace and the usage record.
 *
 * Usage:
 *   ROUTERLY_EVAL_ADMIN_TOKEN=<session token of an admin> node scripts/rewrite-eval/run.mjs \
 *     --base http://127.0.0.1:3000 --rewriter openai/gpt-5-nano --rewriter anthropic/claude-haiku-4-5 \
 *     --input scripts/rewrite-eval/corpus.jsonl [--input samples.jsonl] [--intensity light] --out <dir>
 *
 * Input: JSONL, one `{ "id", "group", "text" }` per line. Output in <dir>: `results.jsonl`
 * (one line per text, rewriter and mode) and `summary.json`. The script creates a temporary
 * echo model and one router per rewriter, and deletes them at the end.
 */
import http from 'node:http';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    base: { type: 'string', default: 'http://127.0.0.1:3000' },
    rewriter: { type: 'string', multiple: true },
    input: { type: 'string', multiple: true },
    intensity: { type: 'string', default: 'light' },
    out: { type: 'string' },
    modes: { type: 'string', default: 'json,stream' },
  },
});
const ADMIN = process.env.ROUTERLY_EVAL_ADMIN_TOKEN;
if (!ADMIN || !args.rewriter?.length || !args.input?.length || !args.out) {
  console.error('needs ROUTERLY_EVAL_ADMIN_TOKEN, --rewriter, --input and --out');
  process.exit(2);
}

// ── echo upstream: the assistant answer is the last user message, verbatim ──
const echo = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const body = JSON.parse(raw || '{}');
  const text = String(body.messages?.at(-1)?.content ?? '');
  const base = { id: 'echo', created: Math.floor(Date.now() / 1000), model: 'echo' };
  const usage = { prompt_tokens: Math.ceil(text.length / 4), completion_tokens: Math.ceil(text.length / 4) };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (o) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...o })}\n\n`);
  send({ choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
  for (const part of text.match(/\S+\s*|\s+/g) ?? []) send({ choices: [{ index: 0, delta: { content: part }, finish_reason: null }] });
  send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  send({ choices: [], usage });
  res.end('data: [DONE]\n\n');
});
await new Promise((r) => echo.listen(0, '127.0.0.1', r));
const echoUrl = `http://127.0.0.1:${echo.address().port}/v1`;

async function api(method, path, body, token = ADMIN) {
  const res = await fetch(`${args.base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : undefined;
}

const ECHO_MODEL = `custom/rewrite-eval-echo-${process.pid}`;
const routers = [];
const results = [];
const seenTraces = new Set();
try {
  await api('POST', '/api/models', { id: ECHO_MODEL, provider: 'custom', endpoint: echoUrl, apiKey: 'echo', inputPerMillion: 0, outputPerMillion: 0 });
  await api('POST', '/api/models/state', { ids: [ECHO_MODEL], enabled: true }).catch(() => undefined);
  for (const rewriter of args.rewriter) {
    const r = await api('POST', '/api/routers', {
      name: `rewrite-eval-${rewriter.replace(/\W+/g, '-')}-${process.pid}`,
      models: [{ modelId: ECHO_MODEL }],
      rewrite: { enabled: true, modelId: rewriter, intensity: args.intensity },
    });
    routers.push({ id: r.id, rewriter, token: r.tokens[0].token });
  }

  const samples = args.input.flatMap((f) => readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  const modes = args.modes.split(',');
  for (const router of routers) {
    for (const s of samples) {
      for (const mode of modes) {
        const t0 = Date.now();
        const res = await fetch(`${args.base}/v1/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${router.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'rewrite-eval', stream: mode === 'stream', messages: [{ role: 'user', content: s.text }] }),
        });
        const raw = await res.text();
        const totalMs = Date.now() - t0;
        const output = mode === 'stream'
          ? raw.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? '').join('')
          : JSON.parse(raw).choices?.[0]?.message?.content ?? '';
        // The trace of this request: its completion usage record carries the trace id.
        // The usage record is written after the response: wait for one this script has not seen yet.
        let traceId;
        for (let i = 0; i < 25 && !traceId; i++) {
          const usage = await api('GET', `/api/usage?routerId=${router.id}&callType=completion&pageSize=1`);
          const id = usage.records?.[0]?.traceId;
          if (id && !seenTraces.has(id)) traceId = id;
          else await new Promise((r) => setTimeout(r, 200));
        }
        if (traceId) seenTraces.add(traceId);
        const trace = traceId ? (await api('GET', `/api/traces/${traceId}`)).trace : [];
        const entries = Array.isArray(trace) ? trace : trace.entries ?? trace.events ?? [];
        const ev = entries.find((e) => String(e.message).startsWith('rewrite:'));
        results.push({
          id: s.id, group: s.group, rewriter: router.rewriter, mode, status: res.status, totalMs,
          outcome: ev ? ev.message.slice('rewrite:'.length) : 'none', details: ev?.details ?? null,
          input: s.text, output,
        });
        process.stderr.write(`${router.rewriter} ${mode} ${s.id}: ${results.at(-1).outcome}${ev?.details?.reason ? ` (${ev.details.reason})` : ''}\n`);
      }
    }
  }
} finally {
  for (const r of routers) await api('DELETE', `/api/routers/${r.id}`).catch((e) => console.error(String(e)));
  await api('DELETE', `/api/models/${encodeURIComponent(ECHO_MODEL)}`).catch((e) => console.error(String(e)));
  echo.close();
}

// ── summary ──
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const words = (t) => new Set(t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
// Share of the input words that no longer appear: 0 = identical wording, 1 = all words changed.
const changed = (a, b) => { const A = words(a), B = words(b); if (!A.size) return 0; let kept = 0; for (const w of A) if (B.has(w)) kept++; return 1 - kept / A.size; };
const summary = {};
for (const rewriter of args.rewriter) {
  for (const group of [...new Set(results.map((r) => r.group))]) {
    const rs = results.filter((r) => r.rewriter === rewriter && r.group === group);
    const applied = rs.filter((r) => r.outcome === 'applied');
    const fallback = rs.filter((r) => r.outcome === 'fallback');
    const count = (list) => Object.fromEntries([...new Set(list.map((r) => r.details?.reason))].map((k) => [k, list.filter((r) => r.details?.reason === k).length]));
    const lat = [...applied, ...fallback].map((r) => r.details?.latencyMs).filter((v) => typeof v === 'number');
    const costs = [...applied, ...fallback].map((r) => r.details?.costUsd).filter((v) => typeof v === 'number');
    summary[`${rewriter} | ${group}`] = {
      requests: rs.length,
      http200: rs.filter((r) => r.status === 200).length,
      applied: applied.length,
      fallback: fallback.length,
      fallbackRate: rs.length ? +(fallback.length / rs.length).toFixed(3) : null,
      fallbackReasons: count(fallback),
      skipped: count(rs.filter((r) => r.outcome === 'skipped')),
      originalDeliveredWhenNotApplied: rs.filter((r) => r.outcome !== 'applied').every((r) => r.output === r.input),
      rewriteLatencyMs: { p50: pct(lat, 50), p95: pct(lat, 95) },
      endToEndMs: { p50: pct(rs.map((r) => r.totalMs), 50), p95: pct(rs.map((r) => r.totalMs), 95) },
      costUsd: { total: +costs.reduce((a, b) => a + b, 0).toFixed(6), perRewrite: costs.length ? +(costs.reduce((a, b) => a + b, 0) / costs.length).toFixed(6) : null },
      wordsChanged: applied.length ? +(applied.reduce((a, r) => a + changed(r.input, r.output), 0) / applied.length).toFixed(3) : null,
      lengthRatio: applied.length ? +(applied.reduce((a, r) => a + r.output.length / r.input.length, 0) / applied.length).toFixed(3) : null,
    };
  }
}
mkdirSync(args.out, { recursive: true });
writeFileSync(`${args.out}/results.jsonl`, results.map((r) => JSON.stringify(r)).join('\n') + '\n');
writeFileSync(`${args.out}/summary.json`, JSON.stringify({ intensity: args.intensity, rewriters: args.rewriter, date: new Date().toISOString(), summary }, null, 2));
console.log(JSON.stringify(summary, null, 2));
