import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { ForwardedUnreadReason, ModelConfig, RouterConfig, TraceEntry } from '@routerly/shared';
import { FORWARDED_FORMATS, blocksResponseStreaming, forwardedFormat, isForwardedPathAlias, requestTypeFromPath } from '@routerly/shared';
import { checkGuardrails, type GuardrailResult, type GuardrailRouterCtx } from '../guardrails/guardrails.js';
import { activePolicies, type EffectivePii } from '../pii/piiScrubber.js';
import { responseSegments, type TextSegment } from '../guardrails/request-text.js';
import { REVERSIBLE_UNSUPPORTED_MESSAGE, reversiblePiiActive } from '../pii/reversible.js';
import { applyProfiles } from '../routing/profiles/store.js';
import { BudgetExceededError } from '../reverse-proxy/execute.js';
import { startTrace, correlationIdFrom } from '../trace/index.js';
import { getPersistableTrace } from '../trace/store.js';
import { protocolError, protocolForUrl } from '../../lib/protocol-errors.js';
import type { TrackUsageParams } from '../usage/tracker.js';
import {
  UNREADABLE_CODE,
  readRequest,
  readResponse,
  redactGroups,
  responseKind,
  sseReader,
  textChecks,
  textOf,
  judgedSegments,
  unreadableMessage,
  type TextGroup,
  type UnreadableReason,
} from './inspect.js';
import { upstreamModelName } from '../provider/compat/normalize.js';
import { matchesModelName } from '../provider/model-name.js';
import { listEffectiveModels } from '../provider/list-effective.js';
import { resolveRouterByToken, extractRouterToken } from '../auth/auth.js';
import { trackUsage } from '../usage/tracker.js';
import type { RequestToken } from '../auth/request-token.js';
import { evaluatePrivacy, isActive, privacyRefusal, resolvePrivacyRequirements } from '../routing/privacy.js';
import { appendActivity } from '../usage/activity.js';
import { turnTaskId } from '../routing/routingMemoryStore.js';

/**
 * Transparent pass-through proxy.
 *
 * Any path Routerly does not explicitly handle is forwarded to the router's
 * upstream provider with only the API key swapped, making Routerly a drop-in
 * replacement for provider endpoints beyond chat completions (embeddings,
 * audio, files, future APIs). Reserved namespaces (`/`, `/health`, `/api/*`,
 * `/dashboard*`) are never proxied.
 *
 * With security checks on (a guardrail or PII policy that reads text), only what can be read is
 * forwarded: the formats of `FORWARDED_FORMATS` are checked and redacted, everything else is
 * refused (RLY-636), unless it is one of the things the router authorises to go out unread
 * (`forwardUnreadableRequests`, RLY-702). Without the checks the request goes out as it came.
 */

declare module 'fastify' {
  interface FastifyRequest {
    /** A JSON body of an unmatched path that did not parse; the pass-through decides what it means. */
    bodyParseError?: Error;
  }
}

/**
 * The catch-all, encapsulated so that only its own JSON parser changes: a body that does not
 * parse reaches the handler (as bytes, with the error) instead of being refused before
 * authentication, so that with security checks on it is refused and recorded like any other
 * unreadable format (RLY-636). Valid JSON is the same object as everywhere else.
 */
export async function passthroughPlugin(scope: FastifyInstance): Promise<void> {
  const parseJson = scope.getDefaultJsonParser('error', 'error');
  scope.removeContentTypeParser('application/json');
  scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    void parseJson(request, body.toString(), (err, value) => {
      if (!err) return done(null, value);
      request.bodyParseError = err;
      done(null, body);
    });
  });
  scope.setNotFoundHandler(passthroughHandler);
}

/** Incoming request bodies may be parsed JSON, a raw Buffer, a string, or absent. */
type IncomingBody = { model?: unknown } | Buffer | string | undefined | null;

/**
 * Choose which configured model (and therefore provider/endpoint/key) to
 * forward to. If the request body names a `model` matching one of the
 * router's models, use it; otherwise fall back to the first configured model.
 * Returns null when the router has no resolvable models.
 */
export function pickUpstreamModel(
  router: RouterConfig,
  allModels: ModelConfig[],
  body: IncomingBody,
): ModelConfig | null {
  const resolved = router.models
    .map((ref) => allModels.find((m) => m.id === ref.modelId))
    .filter((m): m is ModelConfig => m !== undefined);

  if (resolved.length === 0) return null;

  const wanted =
    body && !Buffer.isBuffer(body) && typeof body === 'object' && typeof body.model === 'string'
      ? body.model
      : undefined;

  if (wanted) {
    const match = resolved.find((m) => matchesModelName(m, wanted));
    if (match) return match;
  }

  return resolved[0] ?? null;
}

/**
 * A body naming the model by its registered Routerly id (e.g. `vendor/name`)
 * gets the upstream model name instead (`upstreamModelId`, or the id without its
 * provider prefix): the provider does not know the id.
 * Any other body (bare name, unknown model, non-JSON) is returned untouched.
 */
export function withUpstreamModelName(body: IncomingBody, model: ModelConfig): IncomingBody {
  if (!body || Buffer.isBuffer(body) || typeof body !== 'object') return body;
  if (body.model !== model.id) return body;
  const name = upstreamModelName(model);
  return name === model.id ? body : { ...body, model: name };
}

/**
 * Build the upstream URL: the origin of the model's configured endpoint plus
 * the full incoming path and query. e.g. endpoint `https://api.openai.com/v1`
 * + `/v1/embeddings` → `https://api.openai.com/v1/embeddings`.
 */
export function buildUpstreamUrl(model: ModelConfig, requestUrl: string): string {
  // Callers must guard for a missing endpoint before invoking this (see pickUpstreamModel call sites).
  return new URL(model.endpoint!).origin + requestUrl;
}

const HOP_BY_HOP_REQUEST = new Set([
  'host',
  'content-length',
  'connection',
  'authorization',
  'x-api-key',
  // The body is already here: there is no `100 Continue` to wait for, and fetch refuses the header.
  'expect',
]);

/**
 * Clone the incoming headers, drop hop-by-hop and inbound auth headers, and
 * inject the upstream provider's API key in the right format (`x-api-key` for
 * Anthropic, `Authorization: Bearer` for everything else).
 */
export function buildUpstreamHeaders(
  model: ModelConfig,
  incoming: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQUEST.has(lower)) continue;
    out[lower] = Array.isArray(value) ? value.join(', ') : value;
  }

  const apiKey = model.apiKey ?? '';
  if (model.provider === 'anthropic' || model.provider === 'anthropic-web') {
    out['x-api-key'] = apiKey;
  } else {
    out['authorization'] = `Bearer ${apiKey}`;
  }
  return out;
}

/** Upstream response headers anthropic-web forwards (everything else is claude.ai/Cloudflare noise). Shared with the oauthForward lane. */
export const WEB_RESPONSE_HEADERS = new Set(['content-type', 'cache-control', 'retry-after', 'request-id']);

const HOP_BY_HOP_RESPONSE = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
]);

/**
 * Record a pass-through call in usage, so an embeddings or audio request shows
 * up next to the chat traffic instead of vanishing (T60). Only model API paths
 * are tracked: this handler also sees favicon probes and other noise.
 *
 * A path that is not a model call has no usage record (it would pollute the
 * Usage totals): it goes to the activity log instead, as method + path (no query
 * string, no body), so the timeline shows it (ROUT-563).
 *
 * ponytail: tokens and cost stay 0, the upstream body is piped to the client
 * and never parsed. Read the JSON `usage` block here if per-call cost for
 * pass-through embeddings ever matters.
 */
function trackPassthroughCall(
  routerId: string,
  model: ModelConfig,
  method: string,
  path: string,
  status: number,
  latencyMs: number,
  outcome: 'success' | 'error',
  errorMessage: string | undefined,
  token: RequestToken | undefined,
  taskId?: string,
  /** What the security checks did with the call. */
  checked: Partial<Pick<TrackUsageParams, 'blockedBy' | 'guardrailTriggered' | 'piiRedacted' | 'traceId' | 'callType' | 'forwardedUnread'>> = {},
): Promise<void> {
  const requestType = requestTypeFromPath(path);
  if (!requestType) {
    // The activity log holds what Usage does not, so a block or refusal of these paths is named
    // here, with the trace of its checks (RLY-636). Never captured text: the log records no bodies.
    const trace = checked.traceId
      ? getPersistableTrace(checked.traceId)?.map(({ content: _content, ...entry }) => entry)
      : undefined;
    return appendActivity({
      kind: 'proxy',
      outcome: checked.blockedBy ? 'blocked' : outcome === 'success' ? 'success' : 'error',
      durationMs: latencyMs,
      name: `${method} ${path}`,
      status,
      routerId,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(token?.id ? { tokenId: token.id } : {}),
      ...(checked.blockedBy ? { blockedBy: checked.blockedBy } : {}),
      ...(checked.forwardedUnread ? { forwardedUnread: checked.forwardedUnread } : {}),
      ...(trace?.length ? { trace } : {}),
    }).then(() => {}).catch(() => {}); // ponytail: activity logging never blocks the proxied response
  }
  return trackUsage({
    routerId,
    model,
    inputTokens: 0,
    outputTokens: 0,
    latencyMs,
    outcome: checked.blockedBy ? 'blocked' : outcome,
    requestType,
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    ...(outcome === 'error' && !checked.blockedBy ? { errorStatus: status } : {}),
    token,
    ...(taskId ? { taskId } : {}),
    ...checked,
  }).catch(() => {}); // ponytail: usage tracking never blocks the proxied response
}

function isReservedPath(path: string): boolean {
  return (
    path === '/' ||
    path === '/health' ||
    path === '/api' ||
    path.startsWith('/api/') ||
    path.startsWith('/dashboard') ||
    path.startsWith('/passthrough') // RTR-03: owned by router-passthrough.ts, never this generic proxy.
  );
}

/** Trace entry of what left unread: reason, method and path, never text of the client. */
const FORWARDED_UNREAD_TRACE = 'passthrough:forwarded-unread';

const isListedPath = (path: string): boolean => FORWARDED_FORMATS.some((f) => f.path === path);

function relayHeaders(reply: FastifyReply, upstream: Response, model: ModelConfig): void {
  upstream.headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if (HOP_BY_HOP_RESPONSE.has(k)) return;
    // claude.ai cookies and Cloudflare headers are not the gateway's (ROUT-454).
    if (model.provider === 'anthropic-web' && !WEB_RESPONSE_HEADERS.has(k)) return;
    reply.header(key, value);
  });
}

interface CheckedCall {
  router: RouterConfig;
  model: ModelConfig;
  token: RequestToken | undefined;
  checks: ReturnType<typeof textChecks>;
  path: string;
}

/**
 * The lane of a router with security checks on: read, redact, judge, forward what was read, then
 * the same on the answer. Whatever cannot be read is refused and nothing leaves.
 */
async function forwardChecked(request: FastifyRequest, reply: FastifyReply, call: CheckedCall): Promise<unknown> {
  const { method, url, log } = request;
  const { router, model, token, checks, path } = call;
  const startedAt = Date.now();
  const protocol = protocolForUrl(url);
  const taskId = turnTaskId(router.id, token?.id, request.body);

  // Not the proxy pipeline: this lane opens and closes its own trace, as the slug passthrough does.
  const events = request.server.kernel?.events;
  const correlationId = correlationIdFrom(request.headers);
  const trace = events
    ? startTrace(events, { routerId: router.id, phase: 'passthrough', ...(correlationId ? { correlationId } : {}) })
    : undefined;
  // Types, counts and codes only: the client's text never enters this trace.
  const emit = (panel: TraceEntry['panel'], message: string, details: Record<string, unknown>): void =>
    trace?.emit({ panel, message, details });
  emit('passthrough', 'passthrough:request', { method, path });

  let piiRedacted: string[] = [];
  let guardrailTriggered: string | undefined;
  // Set only when the unread content actually leaves, so a block before that never carries it (RLY-703).
  let forwardedUnread: ForwardedUnreadReason | undefined;
  const markUnread = (panel: TraceEntry['panel'], reason: ForwardedUnreadReason): void => {
    forwardedUnread = reason;
    emit(panel, FORWARDED_UNREAD_TRACE, { reason, method, path });
  };

  const record = (status: number, extra: { blockedBy?: string; errorMessage?: string; callType?: 'guardrail'; latencyMs?: number } = {}): void => {
    const { blockedBy, errorMessage, callType, latencyMs } = extra;
    const outcome = blockedBy ? 'blocked' : status < 400 ? 'success' : 'error';
    emit('passthrough', 'passthrough:outcome', { lane: 'connection', outcome, modelId: model.id, ...(blockedBy ? { blockedBy } : {}) });
    void trackPassthroughCall(router.id, model, method, path, status, latencyMs ?? Date.now() - startedAt,
      outcome === 'error' ? 'error' : 'success', errorMessage, token, taskId, {
        ...(blockedBy ? { blockedBy } : {}),
        ...(callType ? { callType } : {}),
        ...(guardrailTriggered ? { guardrailTriggered } : {}),
        ...(piiRedacted.length ? { piiRedacted } : {}),
        ...(forwardedUnread ? { forwardedUnread } : {}),
        ...(trace ? { traceId: trace.traceId } : {}),
      }).finally(() => trace?.finish());
  };

  const error = (status: number, code: string, message: string): unknown =>
    reply.code(status).type('application/json').send(protocolError(protocol, status,
      // The Anthropic error shape has no `code` field: the code opens the message.
      protocol === 'anthropic' ? `${code}: ${message}` : message, code));

  const unreadable = (reason: UnreadableReason): unknown => {
    emit('request', 'passthrough:unreadable', { reason, method, path });
    record(422, { blockedBy: UNREADABLE_CODE, errorMessage: UNREADABLE_CODE, ...(reason.startsWith('response_') ? {} : { callType: 'guardrail' }) });
    return error(422, UNREADABLE_CODE, unreadableMessage(method, path, reason));
  };

  /** A guardrail block: completions have a refusal of their own, the other formats only an error. */
  const blocked = (rule: string, message: string, stream: boolean, callType?: 'guardrail'): unknown => {
    guardrailTriggered = rule; // as the pipeline records a block
    record(path === '/v1/completions' ? 200 : 400, { blockedBy: rule, errorMessage: rule, ...(callType ? { callType } : {}) });
    if (path !== '/v1/completions') return error(400, 'content_filter', message);
    const completion = {
      id: `cmpl-${randomUUID()}`,
      object: 'text_completion',
      created: Math.floor(Date.now() / 1000),
      model: model.id,
      choices: [{ index: 0, text: '', logprobs: null, finish_reason: 'content_filter' }],
    };
    if (stream) {
      return reply.code(200).type('text/event-stream').send(`data: ${JSON.stringify(completion)}\n\ndata: [DONE]\n\n`);
    }
    return reply.code(200).send({ ...completion, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
  };

  const redact = (target: 'request' | 'response', groups: TextGroup[], pii: EffectivePii | undefined): void => {
    if (!pii) return;
    const policies = router.pii?.policies ?? [];
    const at = Date.now();
    const { found, counts } = redactGroups(groups, pii);
    emit(target, 'pii:evaluated', {
      target,
      policies: { configured: policies.length, active: activePolicies(policies, target === 'request' ? 'input' : 'output').length },
      entities: pii.entities ?? [],
      customPatterns: pii.customPatterns?.length ?? 0,
      scanned: groups.length,
      redacted: found,
      counts,
      ms: Date.now() - at,
    });
    if (found.length === 0) return;
    emit(target, 'pii:scrubbed', { entities: found, counts });
    piiRedacted = [...new Set([...piiRedacted, ...found])];
  };

  /** Runs the rules of one side. Returns the block, if any; a log-only match is kept for the record. */
  const judge = async (target: 'request' | 'response', segments: TextSegment[]): Promise<{ rule: string; message: string } | undefined> => {
    if (!router.guardrails || segments.length === 0) return undefined;
    const pctx: GuardrailRouterCtx = {
      routerId: router.id,
      router,
      ...(token ? { token } : {}),
      ...(trace ? { traceId: trace.traceId, emit: trace.emit } : {}),
    };
    const result: GuardrailResult = await checkGuardrails(target, segments, router.guardrails, pctx, log);
    if (result.evaluated.length > 0) emit(target, 'guardrail:evaluated', { target, rules: result.evaluated });
    if (!result.triggered) return undefined;
    const message = result.blockMessage
      ?? (target === 'request' ? 'This request was blocked by content guardrails.' : 'Response blocked by content guardrails.');
    emit(target, target === 'request' ? 'guardrail:triggered' : 'guardrail:response-triggered',
      { rule: result.triggered, target, block: result.block, log: result.log, blockMessage: message });
    if (result.block) return { rule: result.triggered, message };
    if (result.log) guardrailTriggered = result.triggered;
    return undefined;
  };

  /** The judge model has a budget of its own: over it, the call fails as the pipeline's does. */
  const overBudget = (err: unknown): unknown => {
    if (!(err instanceof BudgetExceededError)) throw err;
    record(429, { blockedBy: 'budget', errorMessage: 'budget' });
    return error(429, 'insufficient_quota', 'Usage limit exceeded by content-guardrail check.');
  };

  // ── Request ──
  if (reversiblePiiActive(router)) {
    record(422, { blockedBy: 'pii_reversible_unsupported', errorMessage: 'pii_reversible_unsupported', callType: 'guardrail' });
    return error(422, 'pii_reversible_unsupported', REVERSIBLE_UNSUPPORTED_MESSAGE);
  }
  const format = forwardedFormat(method, path);
  if (!format) {
    if (isListedPath(path)) return unreadable('method_not_supported');
    return unreadable(isForwardedPathAlias(path) ? 'path_alias' : 'path_not_supported');
  }
  const allowUnreadable = router.forwardUnreadableRequests === true;
  const read = await readRequest(format, request.headers['content-type'], request.headers['content-encoding'], request.body, allowUnreadable);
  if ('unreadable' in read) return unreadable(read.unreadable);
  // Redaction first: the judge must never see raw personal data.
  redact('request', read.groups, checks.piiInput);
  const stream = 'json' in read && read.json['stream'] === true;
  try {
    const block = await judge('request', judgedSegments(format, read));
    if (block) return blocked(block.rule, block.message, stream, 'guardrail');
  } catch (err) {
    return overBudget(err);
  }

  // ── Forward what was read ──
  const targetUrl = buildUpstreamUrl(model, url);
  const headers = buildUpstreamHeaders(model, request.headers);
  delete headers['content-encoding'];
  // The answer has to be read: let fetch ask only for encodings it can decode.
  if (checks.response) delete headers['accept-encoding'];
  let body: string | FormData;
  if ('form' in read) {
    body = read.form();
    delete headers['content-type']; // fetch writes it, with the new boundary
  } else {
    body = JSON.stringify(withUpstreamModelName(read.json, model));
  }

  if (read.unread) markUnread('request', read.unread);
  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, { method, headers, body });
  } catch (err) {
    log.error({ err, url: targetUrl }, 'pass-through upstream error');
    const message = err instanceof Error ? err.message : 'upstream request failed';
    record(502, { errorMessage: message });
    return reply.code(502).send({ error: 'upstream_error', message });
  }
  const latencyMs = Date.now() - startedAt;
  const status = upstream.status;
  const upstreamError = status < 400 ? {} : { errorMessage: `upstream responded ${status}` };
  // ── Answer ── A provider error is not an answer of the model: it passes as it is.
  const kind = responseKind(format, upstream.headers.get('content-type') ?? '');
  const judged = status < 400 && checks.response && format.response.length > 0 && !!upstream.body;
  // The whole answer unread says more than a part of the request: it names the call.
  if (judged && !kind && allowUnreadable) markUnread('response', 'response_content_type');
  log.info({ passthrough: true, method, path, upstreamHost: new URL(targetUrl).host, status, routerId: router.id, ...(forwardedUnread ? { unread: forwardedUnread } : {}) }, 'pass-through');
  emit('passthrough', 'passthrough:upstream', { lane: 'connection', status, durationMs: latencyMs, modelId: model.id, stream });

  if (!judged || (!kind && allowUnreadable)) {
    record(status, { ...upstreamError, latencyMs });
    relayHeaders(reply, upstream, model);
    reply.code(status);
    return upstream.body
      ? reply.send(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]))
      : reply.send();
  }

  if (!kind) {
    void upstream.body!.cancel().catch(() => {});
    return unreadable('response_content_type');
  }
  const relay = (payload: Buffer | string | Readable): unknown => {
    relayHeaders(reply, upstream, model);
    return reply.code(status).send(payload);
  };
  const upstreamFailed = (err: unknown): unknown => {
    log.error({ err, url: targetUrl }, 'pass-through upstream error');
    record(502, { errorMessage: 'upstream answer interrupted' });
    return reply.code(502).send({ error: 'upstream_error', message: 'upstream answer interrupted' });
  };

  if (kind !== 'sse') {
    let raw: Buffer;
    try {
      raw = Buffer.from(await upstream.arrayBuffer());
    } catch (err) {
      return upstreamFailed(err);
    }
    const answer = readResponse(format, kind, raw, !!checks.piiOutput);
    if ('unreadable' in answer) return unreadable(answer.unreadable);
    redact('response', answer.groups, checks.piiOutput);
    try {
      const block = await judge('response', responseSegments(textOf(answer.groups)));
      if (block) return blocked(block.rule, block.message, stream);
    } catch (err) {
      return overBudget(err);
    }
    record(status, { latencyMs });
    return relay(answer.serialize());
  }

  const reader = sseReader(format, checks.piiOutput);
  const decoder = new TextDecoder();
  const chunks = upstream.body as unknown as AsyncIterable<Uint8Array>;

  // A rule that can block holds the whole stream back until it has been judged.
  if (blocksResponseStreaming(router.guardrails?.rules)) {
    let out = '';
    try {
      for await (const chunk of chunks) {
        out += reader.push(decoder.decode(chunk, { stream: true }));
        if (reader.unreadable) break;
      }
    } catch (err) {
      return upstreamFailed(err);
    }
    out += reader.end();
    if (reader.unreadable) return unreadable('response_invalid');
    noteRedacted(reader.found);
    try {
      const block = await judge('response', responseSegments(reader.text()));
      if (block) return blocked(block.rule, block.message, stream);
    } catch (err) {
      return overBudget(err);
    }
    record(status, { latencyMs });
    return relay(out);
  }

  /** The headers are gone: a cut answer is said inside the stream, in the protocol's error shape. */
  const errorEvent = (httpStatus: number, code: string, message: string): string =>
    `data: ${JSON.stringify(protocolError(protocol, httpStatus, message, code))}\n\n`;

  async function* redacted(): AsyncGenerator<string> {
    let interrupted = false;
    try {
      try {
        for await (const chunk of chunks) {
          const out = reader.push(decoder.decode(chunk, { stream: true }));
          if (out) yield out;
          if (reader.unreadable) break;
        }
      } catch (err) {
        interrupted = !reader.unreadable;
        log.error({ err, url: targetUrl }, 'pass-through upstream stream interrupted');
      }
      const rest = reader.end();
      if (rest) yield rest;
      // An interruption leaves half an event behind: that is the cut, not a format that cannot be read.
      if (interrupted) yield errorEvent(502, 'upstream_error', 'upstream answer interrupted');
      else if (reader.unreadable) yield errorEvent(422, UNREADABLE_CODE, unreadableMessage(method, path, 'response_invalid'));
    } finally {
      noteRedacted(reader.found);
      const unread = !interrupted && reader.unreadable;
      if (unread) emit('response', 'passthrough:unreadable', { reason: 'response_invalid', method, path });
      // No blocking rule: the rules that only log judge the answer once it has gone out.
      await judge('response', responseSegments(reader.text())).catch((err: unknown) => log.warn({ err }, 'pass-through response check failed'));
      // A truncated answer is never a success.
      if (unread) record(status, { blockedBy: UNREADABLE_CODE, errorMessage: UNREADABLE_CODE, latencyMs });
      else if (interrupted) record(502, { errorMessage: 'upstream answer interrupted', latencyMs });
      else record(status, { latencyMs });
    }
  }
  return relay(Readable.from(redacted()));

  function noteRedacted(found: ReadonlySet<string>): void {
    if (found.size === 0) return;
    emit('response', 'pii:scrubbed', { entities: [...found] });
    piiRedacted = [...new Set([...piiRedacted, ...found])];
  }
}

/**
 * Fastify not-found handler that proxies unmatched paths to the router's
 * upstream provider. Authenticates explicitly (never relying solely on the
 * auth preHandler firing for the 404 lifecycle) so the proxy can never run
 * unauthenticated.
 */
export async function passthroughHandler(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<unknown> {
  const { method, url } = request;
  const path = url.split('?')[0] ?? url;

  // Reserved namespaces are never proxied — return a normal 404.
  if (isReservedPath(path)) {
    return reply.code(404).send({ error: 'not_found', message: `Route ${method}:${url} not found` });
  }

  // Authenticate. The auth preHandler usually resolves request.router already;
  // resolve here too as a safeguard for the not-found lifecycle.
  let router = request.router;
  let callerToken: RequestToken | undefined = request.token;
  if (!router) {
    const incomingToken = extractRouterToken(request.headers);
    if (!incomingToken) {
      return reply.code(401).send({
        error: 'unauthorized',
        message: 'Missing or invalid Authorization header. Expected: Bearer <router-token>',
      });
    }
    const resolved = await resolveRouterByToken(incomingToken);
    if (!resolved) {
      return reply.code(401).send({ error: 'unauthorized', message: 'Invalid router token.' });
    }
    if (resolved.token.expiresAt && new Date(resolved.token.expiresAt) < new Date()) {
      return reply.code(401).send({ error: 'token_expired', message: 'Token expired' });
    }
    router = await applyProfiles(resolved.router);
    callerToken = resolved.token;
  }

  const checks = textChecks(router);
  const checking = checks.request || checks.response;
  // A body the JSON parser refused (broken, empty, compressed) answers as it always did; with
  // checks on it is refused below as a format that cannot be read.
  if (!checking && request.bodyParseError) throw request.bodyParseError;

  // execution: only route to models on enabled connections
  const allModels = await listEffectiveModels();
  const model = pickUpstreamModel(router, allModels, request.body as IncomingBody);
  if (!model || !model.endpoint) {
    return reply.code(502).send({
      error: 'no_upstream',
      message: 'router has no resolvable models for pass-through',
    });
  }

  // The picked model is never swapped for an eligible one: the client addressed this model.
  const privacy = await resolvePrivacyRequirements(router);
  if (isActive(privacy)) {
    const { eligible, reasons } = evaluatePrivacy(model.effectivePrivacy, privacy);
    if (!eligible) {
      request.log.warn({ routerId: router.id, modelId: model.id, reasons }, 'pass-through refused: model does not satisfy the privacy requirements');
      const refusal = privacyRefusal('openai');
      return reply.code(refusal.status).send(refusal.body);
    }
  }

  // RLY-702: a path the checks cannot read, and that is no other address of one they can, goes out
  // unread when the router authorises it.
  const authorised = checking && router.forwardUnreadableRequests === true && !isListedPath(path) && !isForwardedPathAlias(path);
  if (checking && !authorised) return forwardChecked(request, reply, { router, model, token: callerToken, checks, path });
  return forwardUnchecked(request, reply, { router, model, token: callerToken, path, ...(authorised ? { unread: 'path_not_supported' } : {}) });
}

/** The request as it came, with only the key (and the registered model id) swapped, and the answer as it comes. */
async function forwardUnchecked(
  request: FastifyRequest,
  reply: FastifyReply,
  call: Pick<CheckedCall, 'router' | 'model' | 'token' | 'path'> & { unread?: ForwardedUnreadReason },
): Promise<unknown> {
  const { method, url } = request;
  const { router, model, token: callerToken, path, unread } = call;
  const targetUrl = buildUpstreamUrl(model, url);
  const headers = buildUpstreamHeaders(model, request.headers);

  let body: Buffer | string | undefined;
  const outgoing = withUpstreamModelName(request.body as IncomingBody, model);
  if (method !== 'GET' && method !== 'HEAD' && outgoing != null) {
    if (Buffer.isBuffer(outgoing)) body = outgoing;
    else if (typeof outgoing === 'string') body = outgoing;
    else body = JSON.stringify(outgoing);
  }

  const taskId = turnTaskId(router.id, callerToken?.id, request.body);
  // Only an authorised unread forward has a trace: with the checks off nothing new is recorded.
  const events = unread ? request.server.kernel?.events : undefined;
  const correlationId = correlationIdFrom(request.headers);
  const trace = events
    ? startTrace(events, { routerId: router.id, phase: 'passthrough', ...(correlationId ? { correlationId } : {}) })
    : undefined;
  const emit = (panel: TraceEntry['panel'], message: string, details: Record<string, unknown>): void =>
    trace?.emit({ panel, message, details });
  emit('passthrough', 'passthrough:request', { method, path });
  if (unread) emit('request', FORWARDED_UNREAD_TRACE, { reason: unread, method, path });

  const startedAt = Date.now();
  const record = (status: number, errorMessage?: string): void => {
    const outcome = status < 400 ? 'success' : 'error';
    emit('passthrough', 'passthrough:outcome', { lane: 'connection', outcome, modelId: model.id });
    void trackPassthroughCall(router.id, model, method, path, status, Date.now() - startedAt, outcome, errorMessage,
      callerToken, taskId, { ...(unread ? { forwardedUnread: unread } : {}), ...(trace ? { traceId: trace.traceId } : {}) })
      .finally(() => trace?.finish());
  };

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, {
      method,
      headers,
      ...(body !== undefined ? { body, duplex: 'half' } : {}),
    } as RequestInit);
  } catch (err) {
    request.log.error({ err, url: targetUrl }, 'pass-through upstream error');
    record(502, err instanceof Error ? err.message : 'upstream request failed');
    return reply.code(502).send({
      error: 'upstream_error',
      message: err instanceof Error ? err.message : 'upstream request failed',
    });
  }

  relayHeaders(reply, upstream, model);

  request.log.info(
    {
      passthrough: true,
      method,
      path,
      upstreamHost: new URL(targetUrl).host,
      status: upstream.status,
      routerId: router.id,
      ...(unread ? { unread } : {}),
    },
    'pass-through',
  );

  // Latency is time to response headers: the body is streamed, not awaited.
  emit('passthrough', 'passthrough:upstream', { lane: 'connection', status: upstream.status, durationMs: Date.now() - startedAt, modelId: model.id });
  record(upstream.status, upstream.status < 400 ? undefined : `upstream responded ${upstream.status}`);

  reply.code(upstream.status);
  if (upstream.body) {
    return reply.send(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]));
  }
  return reply.send();
}
