#!/usr/bin/env node
/**
 * Official provider mocks for UAT and automated tests (ROUT-401).
 *
 * One HTTP server, path-routed, imitating the upstream endpoints Routerly's adapters call:
 *   claude.ai (anthropic-web), chatgpt.com (openai-web), Azure OpenAI, AWS Bedrock Converse, Vertex AI (OpenAI-compatible),
 *   Ollama Cloud (`/v1/chat/completions`, `/api/embed`, ROUT-649), Anthropic Messages (`/v1/messages`, API key and
 *   OAuth token) and the Codex backend of openai-oauth (`/backend-api/codex/responses`) (ROUT-948),
 *   with their cache fields (ROUT-1135).
 * Point a connection at it with `--endpoint http://127.0.0.1:4010` and a credential starting with `mock-`
 * (Ollama Cloud: `--endpoint http://127.0.0.1:4010/v1`, the endpoint its default ends with).
 * openai-oauth takes a static token shaped like a JWT: `--credentials-json '{"oauthPlain":"mock-ok.mock.jwt"}'`.
 *
 * The behaviour is picked by the credential, so each connection selects its own mode:
 *   mock-*        success          mock-429  rate limit (Retry-After: 30)
 *   mock-403      forbidden (Cloudflare challenge page for chatgpt.com)   mock-401  unauthorized
 *   mock-500      server error     mock-503  service unavailable (Retry-After: 30)
 *   mock-cut      stream interrupted after the first chunk
 *   mock-refuse   content-policy refusal as a 400 error (Azure/Vertex shape, code content_filter; Anthropic Messages: same code in its error)
 *   mock-refusal  refusal as a 200 answer: finish_reason content_filter, no content (stream and non-stream)
 *   mock-refusal-late  stream only: one content chunk, then finish_reason content_filter
 * Anthropic Messages quota headers (ROUT-1277), stream and non-stream:
 *   mock-unified      200 with `anthropic-ratelimit-unified-5h-*` (42%, reset in 2h) and `-7d-*` (18%, reset in 3 days)
 *   mock-unified-429  429 with `unified-status: rejected`, `representative-claim: five_hour`, reset in 10 min, no retry-after
 *   mock-ratelimit    200 with `anthropic-ratelimit-requests-*` (38/50 left) and `-tokens-*` (38500/40000 left), reset in 60s
 * `POST /__mock/unified {pct5h, resetInSec, reject}` (ROUT-1091) drives what `mock-unified` declares, all fields optional:
 * pct5h 0-1 is the 5h utilization; resetInSec > 0 fixes the 5h reset instant ONCE, at the POST, so every later read
 * belongs to the same window until another resetInSec; reject true answers 429 with the 5h window rejected and that
 * same reset. The 7d window is fixed at the first POST too. Bad values: 400, state unchanged. `GET` shows the state
 * (`{}` before any POST, when `mock-unified` keeps the canned 42% / 2h answers above).
 * Anthropic subscription usage (ROUT-1377): `GET /api/oauth/usage` answers `five_hour` and `seven_day` (42% / 18%,
 * reset in 2h / 3 days). `POST /__mock/usage {fiveHour, sevenDay, sevenDayOpus, status, body}` changes the percentages (0-100; `sevenDayOpus`
 * adds the `seven_day_opus` family window), or
 * answers that status with that body (a string is sent as it is) until `status` is posted back to 200.
 * Any credential not starting with `mock-` gets 401, so a real key can never be mistaken for a pass.
 *
 * `POST /__mock/reply {model, content, finishReason}` (RLY-614) programs the answer of the OpenAI-shaped chat routes
 * (Azure, Vertex, Ollama Cloud) for that model name, stream and non-stream: the text and its `finish_reason`
 * (default `stop`), e.g. a judge reply cut at `length`. Only successful calls use it. `GET` shows the programmed
 * answers, `DELETE` clears them, a bad body answers 400.
 *
 * `mock-cache` (Anthropic Messages only, ROUT-1076, used by tools/cache-bench --dry-run): the answer carries the
 * usage of the simulated prompt cache (anthropic-cache.mjs) and, when the request offers a Glob, Grep or Read tool,
 * asks for it twice before the final text, so a coding client runs a tool loop. `POST /__mock/clock {advanceMs}`
 * moves the cache clock forward (to expire entries without waiting). `GET /__mock/cache?since=<n>` answers the
 * number of requests served and the prefix violations among those from position n on.
 *
 * Limits: replies are canned; real credentials, sessions and anti-bot defences are NOT validated.
 * GitHub Copilot (ROUT-655): device flow, token exchange, `/models` and `/chat/completions`. Point the connection at the
 * mock with `--endpoint`, and start the service with `--import tools/provider-mocks/github-fetch.mjs` so the
 * GitHub calls land here. `POST /__mock/github {device,exchange,ttl}` changes the behaviour
 * (device: ok|pending|denied|expired, exchange: ok|401|403|429|500, ttl in seconds);
 * a model id containing `mock-429` or `mock-401` answers that error.
 *
 * `GET /__mock/requests` lists the recorded requests (secrets masked), `DELETE` clears them. Each carries
 * `bodyBytes` and `bodySha256` of the body as received.
 *
 * The forwarded OpenAI paths (RLY-636: completions, embeddings, rerank, moderations, responses/compact,
 * images, audio, files) answer fixed bodies; headers `x-mock-text` and `x-mock-content-type` change the
 * text and the content type of the answer.
 */
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createPromptCache, prefixViolations } from './anthropic-cache.mjs';

const REPLY = ['Hello', ' from', ' the', ' provider', ' mock'];
const TEXT = REPLY.join('');
const CLOUDFLARE_HTML =
  '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Enable JavaScript and cookies to continue (Cloudflare challenge, provider-mock)</body></html>';

// ── helpers ────────────────────────────────────────────────────────────────

const mode = (cred) => {
  if (!cred.startsWith('mock-')) return 'unauthorized';
  for (const m of ['429', '403', '401', '500', '503', 'cut', 'refusal-late', 'refusal', 'refuse']) if (cred.includes(`mock-${m}`)) return m;
  return 'ok';
};

const mask = (v) => (typeof v === 'string' && v.length > 8 ? `${v.slice(0, 9)}***` : v);
const SECRET_HEADERS = new Set(['authorization', 'cookie', 'api-key', 'x-amz-security-token']);

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const text = raw.toString('utf8');
  try { return { raw, body: text ? JSON.parse(text) : undefined }; } catch { return { raw, body: text }; }
}

// ── forwarded paths (RLY-636) ────────────────────────────────────────────────

const FORWARDED_PATHS = new Set([
  '/v1/completions', '/v1/embeddings', '/v1/rerank', '/v1/moderations', '/v1/responses/compact',
  '/v1/images/generations', '/v1/images/edits', '/v1/images/variations',
  '/v1/audio/speech', '/v1/audio/transcriptions', '/v1/audio/translations', '/v1/files',
]);

/**
 * The OpenAI paths the gateway forwards as they are, with fixed answers (no id, no date), so their
 * digest can be compared. `x-mock-text` is the text of the answer (with `n` above 1, of every
 * choice but the first), `x-mock-content-type` a content type to answer with.
 */
function forwarded(req, res, path, raw, body) {
  const cred = bearer(req);
  if (mode(cred) !== 'ok') return openAIError(res, mode(cred));
  const text = String(req.headers['x-mock-text'] ?? TEXT);
  const override = req.headers['x-mock-content-type'];
  const send = (type, payload) => {
    res.writeHead(200, { 'content-type': override ?? type });
    res.end(payload);
  };
  const reply = (value) => send('application/json', JSON.stringify(value));
  const sse = (events) => send('text/event-stream', events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''));
  const usage = { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 };

  switch (path) {
    case '/v1/completions': {
      const n = Number(body?.n ?? 1);
      const texts = Array.from({ length: n }, (_, i) => (n > 1 && i === 0 ? TEXT : text));
      const base = { id: 'cmpl-mock', object: 'text_completion', created: 0, model: 'mock' };
      if (!body?.stream) return reply({ ...base, choices: texts.map((t, index) => ({ index, text: t, logprobs: null, finish_reason: 'stop' })), usage });
      const pieces = texts.flatMap((t, index) => (t.match(/[\s\S]{1,4}/g) ?? []).map((p) => ({ index, p })));
      return sse([
        ...pieces.map(({ index, p }) => ({ ...base, choices: [{ index, text: p, finish_reason: null }] })),
        ...texts.map((_, index) => ({ ...base, choices: [{ index, text: '', finish_reason: 'stop' }] })),
        '[DONE]',
      ]);
    }
    case '/v1/embeddings':
      return reply({ object: 'list', model: 'mock', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }], usage });
    case '/v1/rerank':
      return reply({ results: [{ index: 0, relevance_score: 0.9, document: { text } }] });
    case '/v1/moderations':
      return reply({ id: 'modr-mock', model: 'mock', results: [{ flagged: false }] });
    case '/v1/responses/compact':
      return reply({ object: 'response.compaction', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
        { type: 'compaction', encrypted_content: 'bW9jaw==' },
      ] });
    case '/v1/images/generations':
    case '/v1/images/edits':
    case '/v1/images/variations':
      return reply({ created: 0, data: [{ url: 'https://example.invalid/mock.png', revised_prompt: text }] });
    case '/v1/audio/speech':
      return send('audio/mpeg', Buffer.from([0x49, 0x44, 0x33, 0, 255, 1, 2, 3]));
    case '/v1/audio/transcriptions':
    case '/v1/audio/translations': {
      const form = raw.toString('latin1');
      const field = (name) => new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(form)?.[1];
      const words = text.split(' ').map((word, i) => ({ word, start: i, end: i + 1 }));
      if (field('stream') === 'true') {
        return sse([...words.map((w, i) => ({ type: 'transcript.text.delta', delta: i ? ` ${w.word}` : w.word })), { type: 'transcript.text.done', text }]);
      }
      switch (field('response_format')) {
        case 'text': return send('text/plain; charset=utf-8', `${text}\n`);
        case 'srt': return send('text/plain; charset=utf-8', `1\n00:00:00,000 --> 00:00:01,000\n${text}\n\n`);
        case 'vtt': return send('text/vtt; charset=utf-8', `WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n${text}\n\n`);
        case 'verbose_json': return reply({ task: 'transcribe', duration: words.length, text, segments: [{ id: 0, start: 0, end: words.length, text }], words });
        default: return reply({ text });
      }
    }
    default:
      return reply({ id: 'file-mock', object: 'file' });
  }
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function sseStart(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
}

/** Write one chunk, then (mock-cut) drop the connection so the client sees an interrupted stream. */
function cut(res) {
  setTimeout(() => res.destroy(), 30);
}

// ── CRC32 + Amazon event-stream frames (Bedrock ConverseStream) ───────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function eventFrame(eventType, payload) {
  const hdr = (name, value) => {
    const n = Buffer.from(name), v = Buffer.from(value);
    const len = Buffer.alloc(2); len.writeUInt16BE(v.length);
    return Buffer.concat([Buffer.from([n.length]), n, Buffer.from([7]), len, v]);
  };
  const headers = Buffer.concat([
    hdr(':event-type', eventType), hdr(':content-type', 'application/json'), hdr(':message-type', 'event'),
  ]);
  const body = Buffer.from(JSON.stringify(payload));
  const total = 12 + headers.length + body.length + 4;
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(total, 0); prelude.writeUInt32BE(headers.length, 4);
  const preludeCrc = Buffer.alloc(4); preludeCrc.writeUInt32BE(crc32(prelude));
  const msg = Buffer.concat([prelude, preludeCrc, headers, body]);
  const msgCrc = Buffer.alloc(4); msgCrc.writeUInt32BE(crc32(msg));
  return Buffer.concat([msg, msgCrc]);
}

// ── per-provider handlers ─────────────────────────────────────────────────

/**
 * Token usage of a chat answer. A model name with `usage-<prompt>[-<cached>]` (ROUT-974, pricing tiers) answers
 * exactly that usage, so tests can place a call above or below a tier; any other name gets 7 in / 5 out.
 */
function chatUsage(name) {
  // `cache-deepseek` (ROUT-1135): DeepSeek's cache fields, no `prompt_tokens_details`.
  if (String(name ?? '').includes('cache-deepseek')) {
    return { prompt_tokens: 1000, completion_tokens: 5, total_tokens: 1005, prompt_cache_hit_tokens: 600, prompt_cache_miss_tokens: 400 };
  }
  const u = /usage-(\d+)(?:-(\d+))?/.exec(String(name ?? ''));
  if (!u) return { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 };
  const prompt = Number(u[1]);
  return { prompt_tokens: prompt, completion_tokens: 5, total_tokens: prompt + 5, prompt_tokens_details: { cached_tokens: Number(u[2] ?? 0) } };
}

function openAIChat(res, body, m, model) {
  const id = `chatcmpl-${randomUUID()}`, created = Math.floor(Date.now() / 1000);
  const usage = chatUsage(body?.model ?? model);
  if (m === 'refusal' && !body?.stream) {
    return json(res, 200, {
      id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content: null }, finish_reason: 'content_filter' }],
      usage: { prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 },
    });
  }
  // Answer programmed for this model with POST /__mock/reply (RLY-614), for a successful call only.
  const programmed = m === 'ok' ? res.replies?.get(body?.model ?? model) : undefined;
  const content = programmed?.content ?? TEXT;
  const finishReason = programmed?.finishReason ?? 'stop';
  if (!body?.stream) {
    return json(res, 200, {
      id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finishReason }],
      usage,
    });
  }
  sseStart(res);
  const chunk = (delta, finish, extra = {}) => `data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta, finish_reason: finish }], ...extra,
  })}\n\n`;
  if (m === 'refusal') {
    res.write(chunk({ role: 'assistant' }, null));
    res.write(chunk({}, 'content_filter'));
    return res.end('data: [DONE]\n\n');
  }
  const pieces = programmed ? content.match(/[\s\S]{1,8}/g) ?? [''] : REPLY;
  res.write(chunk({ role: 'assistant', content: pieces[0] }, null));
  if (m === 'refusal-late') {
    res.write(chunk({}, 'content_filter'));
    return res.end('data: [DONE]\n\n');
  }
  if (m === 'cut') return cut(res);
  for (const t of pieces.slice(1)) res.write(chunk({ content: t }, null));
  res.write(chunk({}, finishReason, { usage }));
  res.end('data: [DONE]\n\n');
}

function openAIError(res, m) {
  const map = {
    '429': [429, 'rate_limit_exceeded', 'Rate limit reached. Retry later.', { 'retry-after': '30' }],
    '403': [403, 'permission_denied', 'Forbidden (provider-mock).', {}],
    '401': [401, 'invalid_api_key', 'Incorrect API key provided (provider-mock).', {}],
    '500': [500, 'server_error', 'The server had an error (provider-mock).', {}],
    '503': [503, 'service_unavailable', 'The service is unavailable (provider-mock).', { 'retry-after': '30' }],
    refuse: [400, 'content_filter', 'The response was filtered due to the prompt triggering the content management policy (provider-mock).', {}],
    unauthorized: [401, 'invalid_api_key', 'Incorrect API key provided: not a provider-mock credential.', {}],
  }[m];
  json(res, map[0], { error: { message: map[2], type: map[1], code: map[1] } }, map[3]);
}

const OPENAI_BODY_MODES = new Set(['ok', 'cut', 'refusal', 'refusal-late'])
const bearer = (req) => (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');

function claudeWeb(req, res, url, body) {
  const cookie = /(?:^|;\s*)sessionKey=([^;]*)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
  const m = mode(cookie);
  const err = (status, type, message, h = {}) => json(res, status, { type: 'error', error: { type, message } }, h);
  if (m === 'unauthorized' || m === '401') return err(401, 'authentication_error', 'Invalid authorization (provider-mock)');
  if (m === '403') return err(403, 'permission_error', 'Account blocked (provider-mock)');
  const p = url.pathname;
  if (req.method === 'GET' && p === '/api/organizations') return json(res, 200, [{ uuid: 'org-mock-0001', name: 'provider-mock' }]);
  const conv = /^\/api\/organizations\/([^/]+)\/chat_conversations(?:\/([^/]+)(\/completion)?)?$/.exec(p);
  if (!conv) return json(res, 404, { error: 'not found' });
  if (req.method === 'POST' && !conv[2]) return json(res, 201, { uuid: `conv-${randomUUID()}`, name: '' });
  if (req.method === 'DELETE' && conv[2] && !conv[3]) { res.writeHead(204); return res.end(); }
  if (req.method === 'POST' && conv[3]) {
    if (m === '429') return err(429, 'rate_limit_error', 'Rate limit exceeded (provider-mock)', { 'retry-after': '30' });
    if (m === '500') return err(500, 'api_error', 'Internal error (provider-mock)');
    if (m === '503') return err(503, 'overloaded_error', 'Service unavailable (provider-mock)', { 'retry-after': '30' });
    sseStart(res);
    const ev = (d) => `event: completion\ndata: ${JSON.stringify({ type: 'completion', completion: d, stop_reason: null, model: body?.model ?? 'claude-mock', log_id: 'mock' })}\n\n`;
    res.write(ev(REPLY[0]));
    if (m === 'cut') return cut(res);
    for (const t of REPLY.slice(1)) res.write(ev(t));
    return res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  }
  json(res, 405, { error: 'method not allowed' });
}

function chatgptWeb(req, res, url, body) {
  const m = mode(bearer(req));
  const blocked = () => { res.writeHead(403, { 'content-type': 'text/html; charset=UTF-8', 'cf-mitigated': 'challenge' }); res.end(CLOUDFLARE_HTML); };
  if (m === '403') return blocked();
  if (m === 'unauthorized' || m === '401') return json(res, 401, { detail: 'Could not parse your authentication token. Please try signing in again.' });
  if (req.method === 'GET' && url.pathname === '/backend-api/sentinel/chat-requirements') {
    return json(res, 200, { token: 'mock-sentinel-token', persona: 'chatgpt-freeaccount', proofofwork: { required: false } });
  }
  if (req.method === 'POST' && url.pathname === '/backend-api/conversation') {
    if (m === '429') return json(res, 429, { detail: 'Too many requests (provider-mock)' }, { 'retry-after': '30' });
    if (m === '500') return json(res, 500, { detail: 'Internal server error (provider-mock)' });
    if (m === '503') return json(res, 503, { detail: 'Service unavailable (provider-mock)' }, { 'retry-after': '30' });
    sseStart(res);
    const msgId = randomUUID();
    const ev = (text, status) => `data: ${JSON.stringify({
      message: { id: msgId, author: { role: 'assistant' }, status, content: { content_type: 'text', parts: [text] }, metadata: { model_slug: body?.model ?? 'gpt-mock' } },
      conversation_id: 'conv-mock',
    })}\n\n`;
    let acc = REPLY[0];
    res.write(ev(acc, 'in_progress'));
    if (m === 'cut') return cut(res);
    for (const t of REPLY.slice(1)) { acc += t; res.write(ev(acc, 'in_progress')); }
    res.write(ev(acc, 'finished_successfully'));
    return res.end('data: [DONE]\n\n');
  }
  json(res, 404, { detail: 'Not Found' });
}

function azure(req, res, url, body) {
  const dep = /^\/openai\/deployments\/([^/]+)\/chat\/completions$/.exec(url.pathname);
  if (req.method !== 'POST' || !dep) return json(res, 404, { error: { code: 'DeploymentNotFound', message: 'Not found (provider-mock)' } });
  if (!url.searchParams.get('api-version')) return json(res, 400, { error: { code: 'BadRequest', message: 'Missing required query parameter api-version' } });
  const cred = req.headers['api-key'] ?? '';
  const m = mode(cred);
  if (!OPENAI_BODY_MODES.has(m)) return openAIError(res, m);
  // `mock-quota`: success with provider quota headers (25 of 100 requests left, window resets in 1h)
  if (String(cred).includes('mock-quota')) {
    res.setHeader('x-ratelimit-limit-requests', '100');
    res.setHeader('x-ratelimit-remaining-requests', '25');
    res.setHeader('x-ratelimit-reset-requests', '1h');
  }
  openAIChat(res, body, m, dep[1]);
}

// Ollama Cloud (ROUT-649): OpenAI-compatible chat under /v1, Ollama's native embeddings under /api/embed.
// The adapter sends the connection key as Bearer; without it (or with a non-mock key) the answer is 401.
function ollamaCloud(req, res, url, body) {
  const m = mode(bearer(req));
  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    if (!OPENAI_BODY_MODES.has(m)) return openAIError(res, m);
    return openAIChat(res, body, m, body?.model ?? 'gpt-oss:120b');
  }
  if (req.method === 'POST' && url.pathname === '/api/embed') {
    const status = { '401': 401, unauthorized: 401, '429': 429, '500': 500, '503': 503 }[m] ?? 200;
    if (status !== 200) return json(res, status, { error: `provider-mock ${status}` });
    const inputs = Array.isArray(body?.input) ? body.input : [body?.input];
    return json(res, 200, { model: body?.model, embeddings: inputs.map(() => [0.1, 0.2, 0.3]) });
  }
  if (req.method === 'POST' && url.pathname === '/api/show') return ollamaShow(req, res, body);
  json(res, 404, { error: 'not found (provider-mock)' });
}

// Ollama /api/show (ROUT-1322): what the reasoning probe reads. A local Ollama sends no key, so only a key
// that is there and not a mock key is refused; an unknown model is a 404 like a model not pulled.
const OLLAMA_SHOW = {
  'gpt-oss:20b': { capabilities: ['completion', 'tools', 'thinking'], model_info: { 'general.architecture': 'gptoss' }, details: { family: 'gptoss' } },
  'qwen3:4b': { capabilities: ['completion', 'tools', 'thinking'], model_info: { 'general.architecture': 'qwen3' }, details: { family: 'qwen3' } },
  'llama3.2': { capabilities: ['completion', 'tools'], model_info: { 'general.architecture': 'llama' }, details: { family: 'llama' } },
  'old-ollama': { details: { family: 'llama' } },
};
function ollamaShow(req, res, body) {
  const key = bearer(req);
  if (key && !OPENAI_BODY_MODES.has(mode(key))) return json(res, 401, { error: 'unauthorized' });
  const show = OLLAMA_SHOW[body?.model];
  if (!show) return json(res, 404, { error: `model '${body?.model}' not found` });
  json(res, 200, show);
}

function vertex(req, res, url, body) {
  if (req.method !== 'POST' || !/^\/v1beta1\/projects\/[^/]+\/locations\/[^/]+\/endpoints\/openapi\/chat\/completions$/.test(url.pathname)) {
    return json(res, 404, { error: { code: 404, message: 'Not found (provider-mock)', status: 'NOT_FOUND' } });
  }
  const m = mode(bearer(req));
  if (!OPENAI_BODY_MODES.has(m)) return openAIError(res, m);
  openAIChat(res, body, m, body?.model ?? 'google/gemini-mock');
}

/** A Bedrock model id with `cache` reads 600 and writes 300 tokens, reported apart from `inputTokens`. */
const bedrockUsage = (id) => (decodeURIComponent(id).includes('cache')
  ? { inputTokens: 100, outputTokens: 5, totalTokens: 1005, cacheReadInputTokens: 600, cacheWriteInputTokens: 300 }
  : { inputTokens: 7, outputTokens: 5, totalTokens: 12 });

function bedrock(req, res, url, body) {
  const route = /^\/model\/([^/]+)\/(converse|converse-stream)$/.exec(url.pathname);
  if (req.method !== 'POST' || !route) return json(res, 404, { message: 'Not found (provider-mock)' });
  const akid = /Credential=([^/]+)\//.exec(req.headers.authorization ?? '')?.[1] ?? '';
  const m = mode(akid);
  const aws = (status, type, message, h = {}) => json(res, status, { message }, { 'x-amzn-errortype': type, ...h });
  if (m === 'unauthorized' || m === '401') return aws(403, 'UnrecognizedClientException', 'The security token included in the request is invalid.');
  if (m === '403') return aws(403, 'AccessDeniedException', 'You don\'t have access to the model with the specified model ID. (provider-mock)');
  if (m === '429') return aws(429, 'ThrottlingException', 'Too many requests, please wait before trying again. (provider-mock)', { 'retry-after': '30' });
  if (m === '500') return aws(500, 'InternalServerException', 'Internal server error (provider-mock)');
  if (m === '503') return aws(503, 'ServiceUnavailableException', 'Service unavailable (provider-mock)', { 'retry-after': '30' });
  if (!Array.isArray(body?.messages)) return aws(400, 'ValidationException', 'messages is required (provider-mock)');
  if (route[2] === 'converse') {
    return json(res, 200, {
      output: { message: { role: 'assistant', content: [{ text: TEXT }] } },
      stopReason: 'end_turn', usage: bedrockUsage(route[1]), metrics: { latencyMs: 12 },
    });
  }
  res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream', 'x-amzn-requestid': randomUUID() });
  res.write(eventFrame('messageStart', { role: 'assistant' }));
  res.write(eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: REPLY[0] } }));
  if (m === 'cut') {
    // half of a frame: the client sees a truncated event stream
    res.write(eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: REPLY[1] } }).subarray(0, 20));
    return cut(res);
  }
  for (const t of REPLY.slice(1)) res.write(eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: t } }));
  res.write(eventFrame('contentBlockStop', { contentBlockIndex: 0 }));
  res.write(eventFrame('messageStop', { stopReason: 'end_turn' }));
  res.end(eventFrame('metadata', { usage: bedrockUsage(route[1]), metrics: { latencyMs: 12 } }));
}

// ── Anthropic Messages and Codex (openai-oauth) ───────────────────────────

/** The tool calls a `mock-cache` task makes, in order of preference among the tools the client offers. */
const CACHE_TOOLS = { Glob: { pattern: 'src/*.js' }, Grep: { pattern: 'tokenize' }, Read: { file_path: 'src/parser.js' } };
const CACHE_TOOL_ROUNDS = 2;

/** Tool rounds already made since the user last wrote something that is not a tool result. */
function toolRounds(messages) {
  let rounds = 0;
  for (const message of messages ?? []) {
    const blocks = Array.isArray(message.content) ? message.content : [{ type: 'text' }];
    if (message.role === 'user' && !blocks.some((b) => b.type === 'tool_result')) rounds = 0;
    if (message.role === 'assistant' && blocks.some((b) => b.type === 'tool_use')) rounds += 1;
  }
  return rounds;
}

/** The answer of a `mock-cache` call: a tool call while the loop lasts, then the text; usage from the cache. */
function cacheAnswer(body, promptCache) {
  const name = Object.keys(CACHE_TOOLS).find((n) => body?.tools?.some((t) => t.name === n));
  const tool = name && toolRounds(body.messages) < CACHE_TOOL_ROUNDS;
  const block = tool
    ? { type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name, input: CACHE_TOOLS[name] }
    : { type: 'text', text: TEXT };
  const usage = promptCache(body);
  return {
    block,
    stopReason: tool ? 'tool_use' : 'end_turn',
    usage: { ...usage, cache_creation: { ephemeral_5m_input_tokens: usage.cache_creation_input_tokens, ephemeral_1h_input_tokens: 0 } },
    outputTokens: Math.ceil(JSON.stringify(block).length / 4),
  };
}

/**
 * Usage of a plain Anthropic answer (ROUT-1135): a model whose name holds `cache` reports 100 tokens outside the
 * cache plus, by name, `cache-zero` 0 reads and 0 writes, `cache-none` no cache field, otherwise 600 reads and 300 writes.
 * Any other model: 7 input tokens, no cache field.
 */
function fixedCacheUsage(model) {
  if (!model.includes('cache')) return { input_tokens: 7 };
  if (model.includes('cache-none')) return { input_tokens: 100 };
  if (model.includes('cache-zero')) return { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  return { input_tokens: 100, cache_read_input_tokens: 600, cache_creation_input_tokens: 300 };
}

function anthropicMessages(req, res, body, promptCache, unified) {
  const cred = String(req.headers['x-api-key'] ?? '') || bearer(req);
  const m = mode(cred);
  const err = (status, type, message, h = {}) => json(res, status, { type: 'error', error: { type, message } }, h);
  if (m === 'unauthorized' || m === '401') return err(401, 'authentication_error', 'invalid x-api-key (provider-mock)');
  if (m === '403') return err(403, 'permission_error', 'Forbidden (provider-mock)');
  if (m === '429') return err(429, 'rate_limit_error', 'Rate limit exceeded (provider-mock)', { 'retry-after': '30' });
  if (m === '500') return err(500, 'api_error', 'Internal error (provider-mock)');
  if (m === '503') return err(503, 'overloaded_error', 'Service unavailable (provider-mock)', { 'retry-after': '30' });
  // A policy refusal as an error: the code is what the resilience classifier reads as content-safety (ROUT-947).
  if (m === 'refuse') return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', code: 'content_filter', message: 'Content filtered by policy (provider-mock)' } });
  // Anthropic quota headers (ROUT-1277): subscription windows, a rejected 5h window, API-key requests/tokens.
  const nowS = Math.floor(Date.now() / 1000);
  if (cred.includes('mock-unified-429')) {
    return err(429, 'rate_limit_error', 'Usage limit reached (provider-mock)', {
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-reset': String(nowS + 600),
      'anthropic-ratelimit-unified-representative-claim': 'five_hour',
      'anthropic-ratelimit-unified-5h-status': 'rejected',
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': String(nowS + 600),
    });
  }
  if (cred.includes('mock-unified') && unified?.reject) {
    return err(429, 'rate_limit_error', 'Usage limit reached (provider-mock)', {
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-reset': String(unified.reset5hAt),
      'anthropic-ratelimit-unified-representative-claim': 'five_hour',
      'anthropic-ratelimit-unified-5h-status': 'rejected',
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': String(unified.reset5hAt),
    });
  }
  if (cred.includes('mock-unified')) {
    res.setHeader('anthropic-ratelimit-unified-5h-utilization', String(unified?.pct5h ?? 0.42));
    res.setHeader('anthropic-ratelimit-unified-5h-reset', String(unified?.reset5hAt ?? nowS + 2 * 3600));
    res.setHeader('anthropic-ratelimit-unified-7d-utilization', '0.18');
    res.setHeader('anthropic-ratelimit-unified-7d-reset', String(unified?.reset7dAt ?? nowS + 3 * 86400));
  } else if (cred.includes('mock-ratelimit')) {
    const reset = new Date((nowS + 60) * 1000).toISOString();
    for (const [k, limit, remaining] of [['requests', 50, 38], ['tokens', 40000, 38500]]) {
      res.setHeader(`anthropic-ratelimit-${k}-limit`, String(limit));
      res.setHeader(`anthropic-ratelimit-${k}-remaining`, String(remaining));
      res.setHeader(`anthropic-ratelimit-${k}-reset`, reset);
    }
  }
  const message = { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: body?.model ?? 'claude-mock', stop_sequence: null };
  if (cred.includes('mock-cache') && m === 'ok') {
    const { block, stopReason, usage, outputTokens } = cacheAnswer(body, promptCache);
    if (!body?.stream) return json(res, 200, { ...message, content: [block], stop_reason: stopReason, usage: { ...usage, output_tokens: outputTokens } });
    sseStart(res);
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const isTool = block.type === 'tool_use';
    send('message_start', { message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } });
    send('content_block_start', { index: 0, content_block: isTool ? { ...block, input: {} } : { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: isTool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outputTokens } });
    send('message_stop', {});
    return res.end();
  }
  const usage = fixedCacheUsage(String(message.model));
  if (!body?.stream) {
    return json(res, 200, { ...message, content: [{ type: 'text', text: TEXT }], stop_reason: 'end_turn', usage: { ...usage, output_tokens: 5 } });
  }
  sseStart(res);
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const delta = (text) => ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
  res.write(ev('message_start', { message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } }));
  res.write(ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }));
  res.write(delta(REPLY[0]));
  if (m === 'cut') return cut(res);
  for (const t of REPLY.slice(1)) res.write(delta(t));
  res.write(ev('content_block_stop', { index: 0 }));
  res.write(ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }));
  res.end(ev('message_stop', {}));
}

/**
 * The Responses stream of the Codex backend: it only streams, whatever the client asked of Routerly.
 * A model whose name holds `cache` reports 1000 input tokens, 600 of them cached (ROUT-1135).
 */
function codexResponses(req, res, body) {
  const m = mode(bearer(req));
  if (m !== 'ok' && m !== 'cut') return openAIError(res, m === 'refusal' || m === 'refusal-late' ? 'refuse' : m);
  sseStart(res);
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const delta = (text) => ev('response.output_text.delta', { delta: text, output_index: 0, content_index: 0 });
  res.write(ev('response.created', {}));
  res.write(delta(REPLY[0]));
  if (m === 'cut') return cut(res);
  for (const t of REPLY.slice(1)) res.write(delta(t));
  const usage = String(body?.model ?? '').includes('cache')
    ? { input_tokens: 1000, input_tokens_details: { cached_tokens: 600 }, output_tokens: 5 }
    : { input_tokens: 7, output_tokens: 5 };
  res.end(ev('response.completed', { response: { usage } }));
}

// ── GitHub Copilot ────────────────────────────────────────────────────────

function githubAuth(res, url, state) {
  if (url.pathname === '/login/device/code') {
    return json(res, 200, { device_code: 'mock-device', user_code: 'MOCK-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 });
  }
  if (url.pathname === '/login/oauth/access_token') {
    const error = { pending: 'authorization_pending', denied: 'access_denied', expired: 'expired_token' }[state.device];
    return json(res, 200, error ? { error } : { access_token: 'mock-gho-secret', token_type: 'bearer' });
  }
  if (state.exchange !== 'ok') return json(res, Number(state.exchange), { message: 'exchange refused (provider-mock)' }, state.exchange === '429' ? { 'retry-after': '30' } : {});
  state.exchanges += 1;
  json(res, 200, {
    token: `mock-cop-secret-${state.exchanges}`,
    expires_at: Math.floor(Date.now() / 1000) + state.ttl,
    endpoints: { api: 'https://api.business.githubcopilot.com' },
  });
}

function copilotModels(res, cred) {
  if (!cred.startsWith('mock-cop-')) return openAIError(res, 'unauthorized');
  const model = (id, name, type = 'chat', extra = {}) => ({
    id, name, ...extra,
    capabilities: { type, limits: { max_context_window_tokens: 128000 }, supports: { tool_calls: true, vision: true, streaming: true } },
  });
  json(res, 200, { object: 'list', data: [
    model('gpt-4.1', 'GPT-4.1'),
    model('claude-sonnet-4', 'Claude Sonnet 4'),
    model('blocked-by-policy', 'Disabled by the organization', 'chat', { policy: { state: 'disabled' } }),
    model('text-embedding-3-small', 'Embedding', 'embeddings'),
  ] });
}

function copilotChat(res, body, cred) {
  const model = String(body?.model ?? '');
  const forced = /mock-(429|401)/.exec(model)?.[1];
  if (forced) return openAIError(res, forced);
  if (!cred.startsWith('mock-cop-')) return openAIError(res, 'unauthorized');
  if (!body?.tools?.length) return openAIChat(res, body, 'ok', model);
  const call = { id: 'call_mock', type: 'function', function: { name: body.tools[0].function.name, arguments: '{}' } };
  const head = { id: `chatcmpl-${randomUUID()}`, created: Math.floor(Date.now() / 1000), model };
  if (!body.stream) {
    return json(res, 200, {
      ...head, object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
    });
  }
  sseStart(res);
  const chunk = (delta, finish) => `data: ${JSON.stringify({ ...head, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, ...call }] }, null));
  res.write(chunk({}, 'tool_calls'));
  res.end('data: [DONE]\n\n');
}

// ── server ────────────────────────────────────────────────────────────────

/** Next `/__mock/unified` state from a POST body, or the error message for a 400. */
function nextUnified(body, cur) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'body must be a JSON object';
  const { pct5h, resetInSec, reject } = body;
  if (pct5h !== undefined && !(typeof pct5h === 'number' && pct5h >= 0 && pct5h <= 1)) return 'pct5h must be a number from 0 to 1';
  if (resetInSec !== undefined && !(Number.isInteger(resetInSec) && resetInSec > 0)) return 'resetInSec must be an integer above 0';
  if (reject !== undefined && typeof reject !== 'boolean') return 'reject must be a boolean';
  const nowS = Math.floor(Date.now() / 1000);
  const base = cur ?? { pct5h: 0.42, reset5hAt: nowS + 2 * 3600, reset7dAt: nowS + 3 * 86400, reject: false };
  return {
    pct5h: pct5h ?? base.pct5h,
    reset5hAt: resetInSec !== undefined ? nowS + resetInSec : base.reset5hAt,
    reset7dAt: base.reset7dAt,
    reject: reject ?? base.reject,
  };
}

/** The subscription usage endpoint as public sources describe it (see the header). */
function oauthUsage(res, key, { fiveHour, sevenDay, sevenDayOpus, status, body }, startS) {
  if (!key.startsWith('mock-')) return json(res, 401, { error: { message: 'invalid credential' } });
  if (status !== 200) {
    res.writeHead(status);
    return res.end(typeof body === 'string' ? body : JSON.stringify(body));
  }
  const window = (utilization, inSec) => ({ utilization, resets_at: new Date((startS + inSec) * 1000).toISOString() });
  return json(res, 200, {
    five_hour: window(fiveHour, 2 * 3600), seven_day: window(sevenDay, 3 * 86400),
    ...(sevenDayOpus !== undefined ? { seven_day_opus: window(sevenDayOpus, 3 * 86400) } : {}),
  });
}

export async function startMocks({ port = 0, host = '127.0.0.1' } = {}) {
  const log = [];
  const github = { device: 'ok', exchange: 'ok', ttl: 1800, exchanges: 0 };
  const cache = createPromptCache();
  const cacheSeen = [];
  let clockOffset = 0;
  let unified = null; // set by POST /__mock/unified; null keeps the canned mock-unified answers
  const replies = new Map(); // model -> {content, finishReason}, set by POST /__mock/reply
  const startS = Math.floor(Date.now() / 1000);
  const usage = { fiveHour: 42, sevenDay: 18, status: 200, body: '' };
  const promptCache = (body) => {
    const { units, keys, breakpoint, usage } = cache.use(body ?? {}, Date.now() + clockOffset);
    cacheSeen.push({ model: String(body?.model), units, keys, breakpoint });
    return usage;
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    if (url.pathname === '/__mock/requests') {
      if (req.method === 'DELETE') { log.length = 0; res.writeHead(204); return res.end(); }
      return json(res, 200, log);
    }
    const { raw, body } = await readBody(req);
    if (url.pathname === '/__mock/reply') {
      if (req.method === 'DELETE') { replies.clear(); res.writeHead(204); return res.end(); }
      if (req.method === 'POST') {
        const { model, content, finishReason = 'stop' } = body ?? {};
        if (typeof model !== 'string' || !model || typeof content !== 'string' || typeof finishReason !== 'string') {
          return json(res, 400, { error: 'expected {model: string, content: string, finishReason?: string}' });
        }
        replies.set(model, { content, finishReason });
      }
      return json(res, 200, Object.fromEntries(replies));
    }
    res.replies = replies;
    if (url.pathname === '/__mock/github') {
      Object.assign(github, typeof body === 'object' ? body : {});
      return json(res, 200, github);
    }
    if (url.pathname === '/__mock/clock') {
      clockOffset += Number(body?.advanceMs ?? 0);
      return json(res, 200, { offsetMs: clockOffset });
    }
    if (url.pathname === '/__mock/unified') {
      if (req.method === 'POST') {
        const next = nextUnified(body, unified);
        if (typeof next === 'string') return json(res, 400, { error: next });
        unified = next;
      }
      return json(res, 200, unified ?? {});
    }
    if (url.pathname === '/__mock/usage') {
      Object.assign(usage, typeof body === 'object' ? body : {});
      return json(res, 200, usage);
    }
    if (url.pathname === '/__mock/cache') {
      const since = Number(url.searchParams.get('since') ?? 0);
      return json(res, 200, { count: cacheSeen.length, violations: prefixViolations(cacheSeen.slice(since)) });
    }
    const entry = {
      method: req.method, path: url.pathname + url.search, body,
      // Of the bytes as received, before any conversion: what "forwarded unchanged" is checked on.
      bodyBytes: raw.length, bodySha256: createHash('sha256').update(raw).digest('hex'),
      headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, SECRET_HEADERS.has(k) ? mask(String(v)) : v])),
    };
    log.push(entry);
    res.on('finish', () => { entry.status = res.statusCode; });
    const p = url.pathname;
    try {
      if (p.startsWith('/login/') || p === '/copilot_internal/v2/token') return githubAuth(res, url, github);
      if (p === '/models') return copilotModels(res, bearer(req));
      if (p === '/chat/completions') return copilotChat(res, body, bearer(req));
      if (p === '/api/oauth/usage') return oauthUsage(res, bearer(req), usage, startS);
      if (p.startsWith('/api/organizations')) return claudeWeb(req, res, url, body);
      if (req.method === 'POST' && p === '/v1/messages') return anthropicMessages(req, res, body, promptCache, unified);
      if (req.method === 'POST' && p === '/backend-api/codex/responses') return codexResponses(req, res, body);
      if (p.startsWith('/backend-api/')) return chatgptWeb(req, res, url, body);
      if (p.startsWith('/openai/deployments/')) return azure(req, res, url, body);
      if (p.startsWith('/model/')) return bedrock(req, res, url, body);
      if (p.startsWith('/v1beta1/projects/')) return vertex(req, res, url, body);
      if (p === '/v1/chat/completions' || p === '/api/embed' || p === '/api/show') return ollamaCloud(req, res, url, body);
      if (req.method === 'POST' && FORWARDED_PATHS.has(p)) return forwarded(req, res, p, raw, body);
      json(res, 404, { error: 'unknown provider-mock route' });
    } catch (e) {
      json(res, 500, { error: String(e) });
    }
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  return {
    url: `http://${host}:${addr.port}`,
    requests: log,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const i = process.argv.indexOf('--port');
  const h = process.argv.indexOf('--host');
  const mocks = await startMocks({
    port: i > 0 ? Number(process.argv[i + 1]) : 4010,
    host: h > 0 ? process.argv[h + 1] : '127.0.0.1',
  });
  process.stdout.write(`provider-mocks listening on ${mocks.url}\n` +
    '  claude.ai   anthropic-web  --endpoint <url>  --api-key mock-ok\n' +
    '  chatgpt.com openai-web     --endpoint <url>  --api-key mock-ok\n' +
    '  azure / bedrock / vertex   --endpoint <url>  (azure api-key, aws access key id, vertex api key = mock-ok)\n' +
    '  ollama-cloud               --endpoint <url>/v1  --api-key mock-ok\n' +
    '  ollama (local, no key)     --endpoint <url>/v1  (/api/show: gpt-oss:20b, qwen3:4b, llama3.2, old-ollama)\n' +
    '  anthropic, anthropic-oauth --endpoint <url>     --api-key mock-ok\n' +
    '  openai-oauth               --endpoint <url>     --credentials-json \'{"oauthPlain":"mock-ok.mock.jwt"}\'\n' +
    '  modes: mock-429 mock-403 mock-401 mock-500 mock-503 mock-cut mock-refuse mock-refusal mock-refusal-late\n' +
    '  anthropic usage: GET /api/oauth/usage (POST /__mock/usage {fiveHour,sevenDay,sevenDayOpus,status,body})\n' +
    '  anthropic quota: mock-unified mock-unified-429 mock-ratelimit (POST /__mock/unified {pct5h,resetInSec,reject})\n');
  process.on('SIGINT', () => mocks.close().then(() => process.exit(0)));
}
