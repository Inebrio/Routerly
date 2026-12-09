import type { FastifyReply, FastifyRequest } from 'fastify';
import { billingOf } from '../../trace/billing.js';
import { Readable } from 'node:stream';
import type { AppliedCallConfig, CallSettings, ModelConfig } from '@routerly/shared';
import { outputTokensPerSec } from '@routerly/shared';
import { protocolError, retryAfterHeaders, upstreamErrorBodyFor } from '../../../lib/protocol-errors.js';
import { buildUpstreamUrl, WEB_RESPONSE_HEADERS } from '../../api-reverse-proxy/passthrough.js';
import { trackUsage } from '../../usage/tracker.js';
import { recordQuotaFromHeaders, withQuotaPause, pauseContext } from '../../budget/provider-quota.js';
import { createUsageTap, type TappedUsage } from './usageTap.js';
import { readCacheUsage } from '../../../lib/cache-usage.js';
import { createAnthropicScrubTransform } from './anthropicScrub.js';
import { createAnthropicHideTransform } from './anthropicHide.js';
import type { EffectivePii } from '../../pii/piiScrubber.js';
import type { TraceEntry } from '@routerly/shared';
import { calculateCost, ratesFor } from '../../../lib/cost.js';
import { handleProviderResult } from '../execute.js';
import type { UsageAttribution } from '../attribution.js';
import { classifyUpstreamError } from '../../resilience/classifier.js';
import { toolUsageFlags } from '../../routing/request-content.js';
import type { FastifyBaseLogger } from 'fastify';
import { bareUpstreamName } from '../../provider/model-name.js';

/** Classification of a pass-through answer that failed with an HTTP status, for the tool flags of its usage record (ROUT-1128). */
function refusalFault(ok: boolean, status: number, body: unknown) {
  return ok ? undefined : classifyUpstreamError(new Error(`Upstream returned ${status}`), { status, body });
}

/** Breaker/event bookkeeping shared with the adapter lane: success closes it, a 429/5xx/401 or network fault feeds it. */
function reportHealth(model: ModelConfig, routerId: string, log: FastifyBaseLogger, ok: boolean, err?: unknown, status?: number, body?: unknown, headers?: Headers): { moderationRefusal?: true } {
  const upstreamHeaders = headers ? Object.fromEntries(headers.entries()) : undefined;
  const fault = ok ? undefined : withQuotaPause(
    classifyUpstreamError(err ?? new Error(`Upstream returned ${status}`), status !== undefined ? { status, body, ...(upstreamHeaders ? { headers: upstreamHeaders } : {}) } : undefined),
    upstreamHeaders,
    pauseContext(model),
  );
  handleProviderResult(model, ok, fault, routerId, log);
  return fault?.category === 'content-safety' ? { moderationRefusal: true } : {};
}

/**
 * Response pipe: scrub, then the usage tap, then hide. The tap sees the thinking blocks (the trace keeps the
 * reasoning, PII-scrubbed like the rest); hide runs last and so cannot change the scrub's block indexes.
 */
function relay(src: Readable, ct: string | null, scrub: PassthroughScrub | undefined, hide: boolean | undefined, record: Parameters<typeof createUsageTap>[1], captureContent: boolean, startMs: number): Readable {
  const tapped = (scrub ? src.pipe(createAnthropicScrubTransform(ct, scrub.effective, scrub.emit)) : src)
    .pipe(createUsageTap(ct, record, captureContent, startMs));
  return hide ? tapped.pipe(createAnthropicHideTransform(ct)) : tapped;
}

/** Output-PII scrub applied to the pass-through response (set when the router has an output policy). */
export interface PassthroughScrub { effective: EffectivePii; emit?: (entry: TraceEntry) => void }

/** Trace hooks of the request: lets the verbatim lane report the call it forwards. */
export interface PassthroughTrace { traceId: string; emit?: (entry: TraceEntry) => void; captureContent?: boolean }

export interface PassthroughOptions {
  /** Who the usage record and the model health report belong to (`usageAttribution(ctx)`): never read from the request. */
  attribution: UsageAttribution;
  scrub?: PassthroughScrub | undefined;
  /** `reasoningOutput: 'hide'` applies to this call: thinking blocks are dropped from the answer (ROUT-1341). */
  hide?: boolean | undefined;
  /** Call configuration resolved for this candidate (the router's effort / output cap). */
  callSettings?: AppliedCallConfig | undefined;
  /** The request's trace: the forward is reported to it and the call returns once the response is complete. */
  trace?: PassthroughTrace | undefined;
  /**
   * Called once the provider accepted the request (2xx), before any byte reaches the client: the
   * lane remembers the prefix it sent there, so a client that sends its next turn as soon as this
   * answer ends always finds it (ROUT-1069).
   */
  onAccepted?: (() => void) | undefined;
}

/** First output event and output events of a streamed answer, as the tap measured them (ROUT-1297). */
const streamedOf = (u: TappedUsage) => (u.ttftMs !== undefined ? { ttftMs: u.ttftMs, outputChunks: u.outputChunks ?? 0 } : {});
const cacheOf = (u: TappedUsage) => readCacheUsage({ cache_read_input_tokens: u.cachedInputTokens, cache_creation_input_tokens: u.cacheCreationInputTokens });

/** `model:success` / `model:error`, the entries the trace recap counts; a verbatim forward has no other emitter. */
function emitOutcome(trace: PassthroughTrace | undefined, model: ModelConfig, u: TappedUsage, startMs: number, ok: boolean, errorMessage?: string): void {
  const latencyMs = Date.now() - startMs;
  if (!trace?.emit) return;
  if (!ok) {
    trace.emit({ panel: 'response', message: 'model:error', details: { modelId: model.id, ...billingOf(model), error: errorMessage ?? 'upstream error', latencyMs } });
    return;
  }
  const totalCostUsd = calculateCost(u.inputTokens, u.outputTokens, model, new Date(startMs), u.cachedInputTokens, u.cacheCreationInputTokens);
  const rates = model.cost && ratesFor(model.cost, u.inputTokens, new Date(startMs));
  const speed = outputTokensPerSec({ ...u, latencyMs, outcome: 'success' });
  trace.emit({
    panel: 'response',
    message: 'model:success',
    details: {
      modelId: model.id, ...billingOf(model), inputTokens: u.inputTokens, ...cacheOf(u), outputTokens: u.outputTokens,
      latencyMs, totalCostUsd, inputPerMillion: rates?.inputPerMillion, outputPerMillion: rates?.outputPerMillion,
      ...streamedOf(u),
      ...('value' in speed ? { tokensPerSec: speed.value } : {}),
      ...(u.stopReason !== undefined ? { stopReason: u.stopReason } : {}),
      ...(u.toolCalls !== undefined ? { toolCalls: u.toolCalls } : {}),
    },
    // Dropped by publishTrace unless the router opted in.
    ...(u.response ? { content: { ...(u.text ? { responseText: u.text } : {}), responseJSON: u.response, ...(u.chunks ? { chunks: u.chunks } : {}), ...(u.chunksTotal ? { chunksTotal: u.chunksTotal } : {}) } } : {}),
  });
}

/**
 * Faithful pass-through for subscription / OAuth models (Flow A).
 *
 * When a model's credential is a subscription OAuth token (e.g. a Claude
 * Pro/Max token from `claude setup-token`) the request must be forwarded to the
 * provider **verbatim** — bypassing the SDK adapter, which reconstructs the body
 * and would corrupt the `system` block / tool-use content. The client (real
 * Claude Code, pointed at Routerly) supplies its own system block; Routerly only
 * swaps the inbound tenant `Authorization` for the stored OAuth token and adds
 * the headers Anthropic expects for OAuth credentials. Nothing in the body is
 * altered and no identity is injected.
 */

/** Anthropic OAuth beta header value required for `sk-ant-oat…` credentials. */
const ANTHROPIC_OAUTH_BETA = 'oauth-2025-04-20';

/**
 * Betas a subscription credential cannot use. Claude Code always asks for the
 * 1M-context beta; on a Pro/Max token Anthropic answers
 * `400 The long context beta is not yet available for this subscription.`, so
 * the request fails before it starts. Dropping the beta is the only way the
 * client works at all — everything else in the header is forwarded untouched.
 */
const SUBSCRIPTION_UNSUPPORTED_BETA = /^context-1m-/;

/** The name this lane sends upstream (the rule lives in `provider/model-name.ts`). */
export const upstreamModelName: (model: ModelConfig) => string = bareUpstreamName;

/**
 * Blocks a gateway-made answer leaves in the history that Anthropic refuses (ROUT-1334): `thinking` with an
 * empty or missing signature (the gateway signs nothing) and empty `text`. Signed thinking and
 * `redacted_thinking` stay. An assistant message left empty keeps one minimal text block. Messages with
 * nothing to drop are returned as they are (same array when none changes).
 */
export function dropUnsignedThinking(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const out = messages.map((m: { role?: unknown; content?: unknown }) => {
    if (m?.role !== 'assistant' || !Array.isArray(m.content)) return m;
    const kept = m.content.filter((b: { type?: unknown; signature?: unknown; text?: unknown }) =>
      !(b?.type === 'thinking' && !(typeof b.signature === 'string' && b.signature)) && !(b?.type === 'text' && b.text === ''));
    if (kept.length === m.content.length) return m;
    changed = true;
    return { ...m, content: kept.length ? kept : [{ type: 'text', text: '(no content)' }] };
  });
  return changed ? out : messages;
}

/**
 * Serialize the outbound body, replacing the `model` field with the upstream
 * model id (OAuth/API-key scopes don't always cover the client-supplied id).
 * Everything else is forwarded verbatim.
 *
 * If the body is a string that is not valid JSON, there is no `model` field to
 * rewrite — forward it byte-verbatim (wire-transparency contract). This is a
 * deliberate pass-through, not a catch-all that hides serialization bugs.
 */
function rewriteBodyModel(rawBody: unknown, model: ModelConfig, settings?: CallSettings): string {
  const upstreamModel = upstreamModelName(model);
  let parsed: unknown = rawBody;
  if (typeof rawBody === 'string') {
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return rawBody; // not JSON, nothing to rewrite — pass through as-is
    }
  }
  const body = parsed as Record<string, unknown>;
  // Router-chosen call settings (already gated for this model); with none, the output is unchanged.
  const outputConfig = body.output_config as Record<string, unknown> | undefined;
  const messages = dropUnsignedThinking(body.messages);
  return JSON.stringify({
    ...body,
    model: upstreamModel,
    ...(messages !== body.messages ? { messages } : {}),
    ...(settings?.effort ? { output_config: { ...outputConfig, effort: settings.effort } } : {}),
    ...(settings?.maxOutputTokens !== undefined ? { max_tokens: settings.maxOutputTokens } : {}),
  });
}

/**
 * Request headers we never forward upstream: true hop-by-hop headers plus the
 * inbound tenant-auth headers (the Routerly router token), which we replace
 * with the stored OAuth credential.
 */
const DROP_REQUEST = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'authorization',
  'x-api-key',
]);

/** Response headers that must not be copied back when re-streaming. */
const HOP_BY_HOP_RESPONSE = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
]);

/**
 * Clone the incoming headers, drop hop-by-hop + inbound tenant auth, and inject
 * the stored OAuth credential as `Authorization: Bearer`. Ensures the Anthropic
 * OAuth beta is present (merged with the client's `anthropic-beta`, never
 * clobbering it) and defaults `anthropic-version` when the client omitted it.
 */
export function buildOAuthForwardHeaders(
  model: ModelConfig,
  incoming: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (DROP_REQUEST.has(lower)) continue;
    out[lower] = Array.isArray(value) ? value.join(', ') : value;
  }

  out['authorization'] = `Bearer ${model.apiKey ?? ''}`;
  out['anthropic-dangerous-direct-browser-access'] = 'true';

  const betas = out['anthropic-beta']
    ? out['anthropic-beta'].split(',').map((s) => s.trim()).filter(Boolean).filter((b) => !SUBSCRIPTION_UNSUPPORTED_BETA.test(b))
    : [];
  if (!betas.includes(ANTHROPIC_OAUTH_BETA)) betas.push(ANTHROPIC_OAUTH_BETA);
  out['anthropic-beta'] = betas.join(',');

  if (!out['anthropic-version']) out['anthropic-version'] = '2023-06-01';

  return out;
}

/** A non-2xx upstream answer, drained so it can be recorded and skipped. The caller (the lane) decides what the client gets: nothing is sent here (ROUT-1002). */
export interface UpstreamFailure { status: number; body: unknown; message: string; headers?: Record<string, string> }

/** No answer was measured: no tokens, and no cache fields rather than an invented 0. */
const ZERO_USAGE: TappedUsage = { inputTokens: 0, outputTokens: 0 };

/** A fetch that rejected (DNS, refused, TLS): the same shape as an HTTP failure, so the loop can skip to the next candidate. */
function networkFailure(err: unknown): UpstreamFailure {
  const message = err instanceof Error ? err.message : 'upstream request failed';
  return { status: 502, body: { type: 'error', error: { type: 'api_error', message } }, message };
}

async function drainFailure(upstream: Response, model?: { provider: string; connectionLabel?: string }): Promise<UpstreamFailure & { text: string }> {
  let text = await upstream.text().catch(() => '');
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* not JSON: keep the raw text */ }
  // A 401 on an OAuth connection names the connection (ROUT-935): the client gets the same shape as any other failure.
  if (upstream.status === 401 && model?.connectionLabel) {
    body = upstreamErrorBodyFor(model.provider === 'anthropic-oauth' ? 'anthropic' : 'openai', model, 401, body);
    text = JSON.stringify(body);
  }
  const inner = (body as { error?: { message?: unknown } } | null)?.error?.message;
  const detail = typeof inner === 'string' ? inner : text.trim().slice(0, 500);
  const headers = retryAfterHeaders(upstream.headers);
  return { status: upstream.status, body, text, message: `Upstream returned ${upstream.status}${detail ? `: ${detail}` : ''}`, ...(headers ? { headers } : {}) };
}

/**
 * Forward the current request verbatim to the model's upstream endpoint using
 * the stored OAuth credential, then stream the response back to the client.
 */
export async function forwardAnthropicOAuth(
  request: FastifyRequest,
  reply: FastifyReply,
  model: ModelConfig,
  { attribution, scrub, hide, callSettings, trace, onAccepted }: PassthroughOptions,
): Promise<unknown> {
  const startMs = Date.now();
  const { method, url } = request;
  const targetUrl = buildUpstreamUrl(model, url);
  const headers = buildOAuthForwardHeaders(model, request.headers);

  let body: string | undefined;
  if (method !== 'GET' && method !== 'HEAD' && request.body != null) {
    body = rewriteBodyModel(request.body, model, callSettings?.applied);
  }

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, {
      method,
      headers,
      ...(body !== undefined ? { body, duplex: 'half' } : {}),
    } as RequestInit);
  } catch (err) {
    request.log.error({ err, url: targetUrl }, 'oauth pass-through upstream error');
    const failure = networkFailure(err);
    void trackUsage({
      ...attribution, model, inputTokens: 0, outputTokens: 0, latencyMs: Date.now() - startMs, startedAt: startMs,
      outcome: 'error', callType: 'completion', errorMessage: failure.message,
      ...toolUsageFlags(request.body),
      ...(trace ? { traceId: trace.traceId } : {}),
      ...(callSettings ? { callConfig: callSettings } : {}),
    }).catch(() => {});
    reportHealth(model, attribution.routerId, request.log, false, err);
    emitOutcome(trace, model, ZERO_USAGE, startMs, false, failure.message);
    return failure;
  }

  recordQuotaFromHeaders((model as { connectionId?: string }).connectionId, upstream.headers, model.id);
  request.log.info(
    {
      oauth: true,
      provider: model.provider,
      modelId: model.id,
      path: url,
      upstreamHost: new URL(targetUrl).host,
      status: upstream.status,
      routerId: attribution.routerId,
    },
    'oauth pass-through',
  );

  let release!: () => void;
  const finished = new Promise<void>((resolve) => { release = resolve; });
  let failureBody: unknown;
  const record = (u: TappedUsage, errorMessage?: string): void => {
    emitOutcome(trace, model, u, startMs, upstream.ok, errorMessage);
    const refusal = reportHealth(model, attribution.routerId, request.log, upstream.ok, undefined, upstream.status, failureBody, upstream.headers);
    release();
    void trackUsage({
      ...attribution, model, inputTokens: u.inputTokens, outputTokens: u.outputTokens, ...refusal,
      ...toolUsageFlags(request.body, refusalFault(upstream.ok, upstream.status, failureBody)),
      ...cacheOf(u),
      latencyMs: Date.now() - startMs, startedAt: startMs, outcome: upstream.ok ? 'success' : 'error', callType: 'completion',
      ...(reply.raw.destroyed ? { clientAborted: true as const } : {}),
      ...(trace ? { traceId: trace.traceId } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(upstream.ok ? {} : { errorStatus: upstream.status }),
      ...(callSettings ? { callConfig: callSettings } : {}),
      ...(u.stopReason !== undefined ? { stopReason: u.stopReason } : {}),
      ...(u.toolCalls !== undefined ? { toolCalls: u.toolCalls } : {}),
      ...streamedOf(u),
    }).catch(() => {});
  };

  if (!upstream.ok) {
    const failure = await drainFailure(upstream, model);
    failureBody = failure.body;
    record(ZERO_USAGE, failure.message);
    return failure;
  }
  onAccepted?.();

  upstream.headers.forEach((value, key) => {
    if (!HOP_BY_HOP_RESPONSE.has(key.toLowerCase())) reply.header(key, value);
  });
  reply.code(upstream.status);
  if (upstream.body) {
    const ct = upstream.headers.get('content-type');
    const src = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    // Client gone mid-stream: cancel the upstream body so the provider stops generating (ROUT-809).
    reply.raw.once('close', () => { if (!reply.raw.writableFinished) src.destroy(); });
    reply.send(relay(src, ct, scrub, hide, record, trace?.captureContent === true, startMs));
    // The trace closes when the pipeline does: hold it until the response has been fully relayed.
    if (trace) await finished;
    return reply;
  }
  record(ZERO_USAGE);
  return reply.send();
}

const DROP_API_KEY_REQUEST = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding', 'authorization', 'x-api-key',
]);

/**
 * Verbatim pass-through for standard Anthropic API-key models.
 * Swaps the inbound router token for the model's x-api-key, replaces the
 * model field in the body with the upstream model id, and pipes the response
 * back as-is — preserving streaming, betas, and all client-specific fields.
 */
export async function forwardAnthropicApiKey(
  request: FastifyRequest,
  reply: FastifyReply,
  model: ModelConfig,
  { attribution, scrub, hide, callSettings, trace, onAccepted }: PassthroughOptions,
): Promise<unknown> {
  const startMs = Date.now();
  const { method, url } = request;
  const targetUrl = buildUpstreamUrl(model, url);

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (DROP_API_KEY_REQUEST.has(lower)) continue;
    headers[lower] = Array.isArray(value) ? value.join(', ') : value;
  }
  headers['x-api-key'] = model.apiKey ?? '';
  if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';

  let body: string | undefined;
  if (method !== 'GET' && method !== 'HEAD' && request.body != null) {
    body = rewriteBodyModel(request.body, model, callSettings?.applied);
  }

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, {
      method, headers, ...(body !== undefined ? { body, duplex: 'half' } : {}),
    } as RequestInit);
  } catch (err) {
    request.log.error({ err, url: targetUrl }, 'api-key pass-through upstream error');
    const failure = networkFailure(err);
    void trackUsage({
      ...attribution, model, inputTokens: 0, outputTokens: 0, latencyMs: Date.now() - startMs, startedAt: startMs,
      outcome: 'error', callType: 'completion', errorMessage: failure.message,
      ...toolUsageFlags(request.body),
      ...(trace ? { traceId: trace.traceId } : {}),
      ...(callSettings ? { callConfig: callSettings } : {}),
    }).catch(() => {});
    reportHealth(model, attribution.routerId, request.log, false, err);
    emitOutcome(trace, model, ZERO_USAGE, startMs, false, failure.message);
    return failure;
  }

  recordQuotaFromHeaders((model as { connectionId?: string }).connectionId, upstream.headers, model.id);
  request.log.info(
    { provider: model.provider, modelId: model.id, path: url, upstreamHost: new URL(targetUrl).host, status: upstream.status, routerId: attribution.routerId },
    'api-key pass-through',
  );

  let release!: () => void;
  const finished = new Promise<void>((resolve) => { release = resolve; });
  let failureBody: unknown;
  const record = (u: TappedUsage, errorMessage?: string): void => {
    emitOutcome(trace, model, u, startMs, upstream.ok, errorMessage);
    const refusal = reportHealth(model, attribution.routerId, request.log, upstream.ok, undefined, upstream.status, failureBody, upstream.headers);
    release();
    void trackUsage({
      ...attribution, model, inputTokens: u.inputTokens, outputTokens: u.outputTokens, ...refusal,
      ...toolUsageFlags(request.body, refusalFault(upstream.ok, upstream.status, failureBody)),
      ...cacheOf(u),
      latencyMs: Date.now() - startMs, startedAt: startMs, outcome: upstream.ok ? 'success' : 'error', callType: 'completion',
      ...(reply.raw.destroyed ? { clientAborted: true as const } : {}),
      ...(trace ? { traceId: trace.traceId } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(upstream.ok ? {} : { errorStatus: upstream.status }),
      ...(callSettings ? { callConfig: callSettings } : {}),
      ...(u.stopReason !== undefined ? { stopReason: u.stopReason } : {}),
      ...(u.toolCalls !== undefined ? { toolCalls: u.toolCalls } : {}),
      ...streamedOf(u),
    }).catch(() => {});
  };

  // A non-2xx answer is small: drain it so usage carries the reason; the lane tries the next
  // candidate or decides the answer of the exhausted request.
  if (!upstream.ok && model.provider !== 'anthropic-web') {
    const failure = await drainFailure(upstream, model);
    failureBody = failure.body;
    record(ZERO_USAGE, failure.message);
    return failure;
  }

  // anthropic-web talks to claude.ai, a website: its Cloudflare headers and cookies are not
  // the Anthropic API's and must not reach the client, and its non-JSON errors (empty 404
  // on a bad session key) are rebuilt as an Anthropic error.
  const web = model.provider === 'anthropic-web';
  if (upstream.ok) onAccepted?.();
  upstream.headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if (HOP_BY_HOP_RESPONSE.has(k)) return;
    if (web && !WEB_RESPONSE_HEADERS.has(k)) return;
    reply.header(key, value);
  });

  if (web && !upstream.ok && !(upstream.headers.get('content-type') ?? '').includes('json')) {
    const text = (await upstream.text().catch(() => '')).trim().slice(0, 200);
    record(ZERO_USAGE);
    return reply.code(upstream.status).header('content-type', 'application/json')
      .send(protocolError('anthropic', upstream.status, text || `anthropic-web: upstream responded HTTP ${upstream.status}`));
  }

  reply.code(upstream.status);
  if (upstream.body) {
    const ct = upstream.headers.get('content-type');
    const src = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    // Client gone mid-stream: cancel the upstream body so the provider stops generating (ROUT-809).
    reply.raw.once('close', () => { if (!reply.raw.writableFinished) src.destroy(); });
    reply.send(relay(src, ct, scrub, hide, record, trace?.captureContent === true, startMs));
    // The trace closes when the pipeline does: hold it until the response has been fully relayed.
    if (trace) await finished;
    return reply;
  }
  record(ZERO_USAGE);
  return reply.send();
}
