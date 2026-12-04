import type { FastifyReply, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import type { AppliedCallConfig, CallSettings, CompactorCallStat, ModelConfig } from '@routerly/shared';
import { protocolError, upstreamErrorBodyFor } from '../../../lib/protocol-errors.js';
import { buildUpstreamUrl, WEB_RESPONSE_HEADERS } from '../../api-reverse-proxy/passthrough.js';
import { trackUsage } from '../../usage/tracker.js';
import { createUsageTap, type TappedUsage } from './usageTap.js';
import { createAnthropicScrubTransform } from './anthropicScrub.js';
import type { EffectivePii } from '../../pii/piiScrubber.js';
import type { TraceEntry } from '@routerly/shared';
import { calculateCost, ratesFor } from '../../../lib/cost.js';
import { handleProviderResult } from '../execute.js';
import { classifyUpstreamError } from '../../resilience/classifier.js';
import { hasTools } from '../../routing/request-content.js';
import type { FastifyBaseLogger } from 'fastify';

/**
 * Tool flags of a pass-through usage record (ROUT-1128): the request body is the client's own, so
 * `tools` is read from it; `requestRejected` is the upstream's 400 on a request with tools.
 */
function toolRecordFlags(requestBody: unknown, ok: boolean, status?: number, responseBody?: unknown): { withTools?: true; requestRejected?: true } {
  if (!requestBody || typeof requestBody !== 'object' || !hasTools(requestBody)) return {};
  const rejected = !ok && status !== undefined
    && classifyUpstreamError(new Error(`Upstream returned ${status}`), { status, body: responseBody }).category === 'invalid-request';
  return rejected ? { withTools: true, requestRejected: true } : { withTools: true };
}

/** Breaker/event bookkeeping shared with the adapter lane: success closes it, a 429/5xx/401 or network fault feeds it. */
function reportHealth(model: ModelConfig, routerId: string, log: FastifyBaseLogger, ok: boolean, err?: unknown, status?: number, body?: unknown): { moderationRefusal?: true } {
  const fault = ok ? undefined : classifyUpstreamError(err ?? new Error(`Upstream returned ${status}`), status !== undefined ? { status, body } : undefined);
  handleProviderResult(model, ok, fault, routerId, log);
  return fault?.category === 'content-safety' ? { moderationRefusal: true } : {};
}

/** Output-PII scrub applied to the pass-through response (set when the router has an output policy). */
export interface PassthroughScrub { effective: EffectivePii; emit?: (entry: TraceEntry) => void }

/** Trace hooks of the request: lets the verbatim lane report the call it forwards. */
export interface PassthroughTrace { traceId: string; emit?: (entry: TraceEntry) => void; captureContent?: boolean; compactor?: CompactorCallStat }

/** `model:success` / `model:error`, the entries the trace recap counts; a verbatim forward has no other emitter. */
function emitOutcome(trace: PassthroughTrace | undefined, model: ModelConfig, u: TappedUsage, latencyMs: number, ok: boolean, errorMessage?: string): void {
  if (!trace?.emit) return;
  if (!ok) {
    trace.emit({ panel: 'response', message: 'model:error', details: { modelId: model.id, error: errorMessage ?? 'upstream error', latencyMs } });
    return;
  }
  const totalCostUsd = calculateCost(u.inputTokens, u.outputTokens, model, u.cachedInputTokens, u.cacheCreationInputTokens);
  const rates = model.cost && ratesFor(model.cost, u.inputTokens);
  trace.emit({
    panel: 'response',
    message: 'model:success',
    details: {
      modelId: model.id, inputTokens: u.inputTokens, cachedInputTokens: u.cachedInputTokens, outputTokens: u.outputTokens,
      latencyMs, totalCostUsd, inputPerMillion: rates?.inputPerMillion, outputPerMillion: rates?.outputPerMillion,
    },
    ...(u.text ? { content: { responseText: u.text } } : {}),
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

/**
 * The bare model name the provider knows.
 *
 * Instance ids are namespaced (`anthropic/claude-haiku-4-5`) and `upstreamModelId`
 * is stored namespaced too — both the connections migration and POST /api/models
 * default it to the full instance id — so the prefix has to come off before the
 * name goes upstream, or Anthropic answers 404 `model: anthropic/claude-haiku-4-5`.
 * Only the model's own provider prefix is stripped: a name that legitimately
 * contains a slash (`fauxpaslife/arch-router:1.5b`) is left alone.
 */
export function upstreamModelName(model: ModelConfig): string {
  const raw = model.upstreamModelId ?? model.id;
  const prefix = `${model.id.split('/')[0]}/`;
  const stripped = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
  return stripped || model.id;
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
  return JSON.stringify({
    ...body,
    model: upstreamModel,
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

/** A non-2xx upstream answer, drained so it can be recorded and, when another candidate remains, skipped. */
export interface UpstreamFailure { status: number; body: unknown; message: string }

const ZERO_USAGE: TappedUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0 };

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
  return { status: upstream.status, body, text, message: `Upstream returned ${upstream.status}${detail ? `: ${detail}` : ''}` };
}

/**
 * Forward the current request verbatim to the model's upstream endpoint using
 * the stored OAuth credential, then stream the response back to the client.
 */
export async function forwardAnthropicOAuth(
  request: FastifyRequest,
  reply: FastifyReply,
  model: ModelConfig,
  scrub?: PassthroughScrub,
  /** More candidates remain: a non-2xx answer is returned (nothing sent to the client) so the caller can fall back. */
  deferFailure = false,
  /** Call configuration resolved for this candidate (the router's effort / output cap). */
  callSettings?: AppliedCallConfig,
  /** Set when a passthrough exception rule picked this model (usage attribution only). */
  routedBy?: 'exception',
  /** The request's trace: the forward is reported to it and the call returns once the response is complete. */
  trace?: PassthroughTrace,
): Promise<unknown> {
  const startMs = Date.now();
  const routerId = request.router?.id ?? '';
  const tokenId = request.token?.id;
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
    if (routerId) {
      void trackUsage({ routerId, model, inputTokens: 0, outputTokens: 0, latencyMs: Date.now() - startMs, outcome: 'error', callType: 'completion', errorMessage: failure.message, ...toolRecordFlags(request.body, false), ...(trace ? { traceId: trace.traceId } : {}), ...(tokenId ? { tokenId } : {}), ...(callSettings ? { callConfig: callSettings } : {}), ...(routedBy ? { routedBy } : {}) }).catch(() => {});
    }
    reportHealth(model, routerId, request.log, false, err);
    emitOutcome(trace, model, ZERO_USAGE, Date.now() - startMs, false, failure.message);
    if (deferFailure) return failure;
    return reply.code(502).send(failure.body);
  }

  request.log.info(
    {
      oauth: true,
      provider: model.provider,
      modelId: model.id,
      path: url,
      upstreamHost: new URL(targetUrl).host,
      status: upstream.status,
      routerId: request.router ? request.router.id : undefined,
    },
    'oauth pass-through',
  );

  let release!: () => void;
  const finished = new Promise<void>((resolve) => { release = resolve; });
  let failureBody: unknown;
  const record = (u: TappedUsage, errorMessage?: string): void => {
    emitOutcome(trace, model, u, Date.now() - startMs, upstream.ok, errorMessage);
    const refusal = reportHealth(model, routerId, request.log, upstream.ok, undefined, upstream.status, failureBody);
    release();
    if (!routerId) return;
    void trackUsage({
      routerId, model, inputTokens: u.inputTokens, outputTokens: u.outputTokens, ...refusal,
      ...toolRecordFlags(request.body, upstream.ok, upstream.status, failureBody),
      ...(u.cachedInputTokens > 0 ? { cachedInputTokens: u.cachedInputTokens } : {}),
      ...(u.cacheCreationInputTokens > 0 ? { cacheCreationInputTokens: u.cacheCreationInputTokens } : {}),
      latencyMs: Date.now() - startMs, outcome: upstream.ok ? 'success' : 'error', callType: 'completion',
      ...(reply.raw.destroyed ? { clientAborted: true as const } : {}),
      ...(trace ? { traceId: trace.traceId } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(tokenId ? { tokenId } : {}),
      ...(callSettings ? { callConfig: callSettings } : {}),
      ...(routedBy ? { routedBy } : {}),
      ...(trace?.compactor ? { compactor: trace.compactor } : {}),
    }).catch(() => {});
  };

  if (!upstream.ok) {
    const failure = await drainFailure(upstream, model);
    failureBody = failure.body;
    record(ZERO_USAGE, failure.message);
    if (deferFailure) return failure;
    upstream.headers.forEach((value, key) => {
      if (!HOP_BY_HOP_RESPONSE.has(key.toLowerCase())) reply.header(key, value);
    });
    return reply.code(failure.status).send(failure.text);
  }

  upstream.headers.forEach((value, key) => {
    if (!HOP_BY_HOP_RESPONSE.has(key.toLowerCase())) reply.header(key, value);
  });
  reply.code(upstream.status);
  if (upstream.body) {
    const ct = upstream.headers.get('content-type');
    const src = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    // Client gone mid-stream: cancel the upstream body so the provider stops generating (ROUT-809).
    reply.raw.once('close', () => { if (!reply.raw.writableFinished) src.destroy(); });
    reply.send(
      (scrub ? src.pipe(createAnthropicScrubTransform(ct, scrub.effective, scrub.emit)) : src)
        .pipe(createUsageTap(ct, record, trace?.captureContent === true)),
    );
    // The trace closes when the pipeline does: hold it until the response has been fully relayed.
    if (trace) await finished;
    return reply;
  }
  record({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0 });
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
  scrub?: PassthroughScrub,
  /** More candidates remain: a non-2xx answer is returned (nothing sent to the client) so the caller can fall back. */
  deferFailure = false,
  /** Call configuration resolved for this candidate (the router's effort / output cap). */
  callSettings?: AppliedCallConfig,
  /** Set when a passthrough exception rule picked this model (usage attribution only). */
  routedBy?: 'exception',
  /** The request's trace: the forward is reported to it and the call returns once the response is complete. */
  trace?: PassthroughTrace,
): Promise<unknown> {
  const startMs = Date.now();
  const routerId = request.router?.id ?? '';
  const tokenId = request.token?.id;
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
    if (routerId) {
      void trackUsage({ routerId, model, inputTokens: 0, outputTokens: 0, latencyMs: Date.now() - startMs, outcome: 'error', callType: 'completion', errorMessage: failure.message, ...toolRecordFlags(request.body, false), ...(trace ? { traceId: trace.traceId } : {}), ...(tokenId ? { tokenId } : {}), ...(callSettings ? { callConfig: callSettings } : {}), ...(routedBy ? { routedBy } : {}) }).catch(() => {});
    }
    reportHealth(model, routerId, request.log, false, err);
    emitOutcome(trace, model, ZERO_USAGE, Date.now() - startMs, false, failure.message);
    if (deferFailure) return failure;
    return reply.code(502).send(failure.body);
  }

  request.log.info(
    { provider: model.provider, modelId: model.id, path: url, upstreamHost: new URL(targetUrl).host, status: upstream.status, routerId },
    'api-key pass-through',
  );

  let release!: () => void;
  const finished = new Promise<void>((resolve) => { release = resolve; });
  let failureBody: unknown;
  const record = (u: TappedUsage, errorMessage?: string): void => {
    emitOutcome(trace, model, u, Date.now() - startMs, upstream.ok, errorMessage);
    const refusal = reportHealth(model, routerId, request.log, upstream.ok, undefined, upstream.status, failureBody);
    release();
    if (!routerId) return;
    void trackUsage({
      routerId, model, inputTokens: u.inputTokens, outputTokens: u.outputTokens, ...refusal,
      ...toolRecordFlags(request.body, upstream.ok, upstream.status, failureBody),
      ...(u.cachedInputTokens > 0 ? { cachedInputTokens: u.cachedInputTokens } : {}),
      ...(u.cacheCreationInputTokens > 0 ? { cacheCreationInputTokens: u.cacheCreationInputTokens } : {}),
      latencyMs: Date.now() - startMs, outcome: upstream.ok ? 'success' : 'error', callType: 'completion',
      ...(reply.raw.destroyed ? { clientAborted: true as const } : {}),
      ...(trace ? { traceId: trace.traceId } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(tokenId ? { tokenId } : {}),
      ...(callSettings ? { callConfig: callSettings } : {}),
      ...(routedBy ? { routedBy } : {}),
      ...(trace?.compactor ? { compactor: trace.compactor } : {}),
    }).catch(() => {});
  };

  // A non-2xx answer is small: drain it so usage carries the reason and, when another candidate
  // remains, the caller can fall back instead of the client receiving this error.
  if (!upstream.ok && model.provider !== 'anthropic-web') {
    const failure = await drainFailure(upstream, model);
    failureBody = failure.body;
    record(ZERO_USAGE, failure.message);
    if (deferFailure) return failure;
    upstream.headers.forEach((value, key) => {
      if (!HOP_BY_HOP_RESPONSE.has(key.toLowerCase())) reply.header(key, value);
    });
    return reply.code(failure.status).send(failure.text);
  }

  // anthropic-web talks to claude.ai, a website: its Cloudflare headers and cookies are not
  // the Anthropic API's and must not reach the client, and its non-JSON errors (empty 404
  // on a bad session key) are rebuilt as an Anthropic error.
  const web = model.provider === 'anthropic-web';
  upstream.headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if (HOP_BY_HOP_RESPONSE.has(k)) return;
    if (web && !WEB_RESPONSE_HEADERS.has(k)) return;
    reply.header(key, value);
  });

  if (web && !upstream.ok && !(upstream.headers.get('content-type') ?? '').includes('json')) {
    const text = (await upstream.text().catch(() => '')).trim().slice(0, 200);
    record({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0 });
    return reply.code(upstream.status).header('content-type', 'application/json')
      .send(protocolError('anthropic', upstream.status, text || `anthropic-web: upstream responded HTTP ${upstream.status}`));
  }

  reply.code(upstream.status);
  if (upstream.body) {
    const ct = upstream.headers.get('content-type');
    const src = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    // Client gone mid-stream: cancel the upstream body so the provider stops generating (ROUT-809).
    reply.raw.once('close', () => { if (!reply.raw.writableFinished) src.destroy(); });
    reply.send(
      (scrub ? src.pipe(createAnthropicScrubTransform(ct, scrub.effective, scrub.emit)) : src)
        .pipe(createUsageTap(ct, record, trace?.captureContent === true)),
    );
    // The trace closes when the pipeline does: hold it until the response has been fully relayed.
    if (trace) await finished;
    return reply;
  }
  record({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0 });
  return reply.send();
}
