import { turnTaskId } from '../routing/routingMemoryStore.js';
import type { FastifyPluginAsync, FastifyReply, FastifyBaseLogger } from 'fastify';
import { auxiliaryTraceEntry, recognizeAuxiliary } from '../routing/auxiliary-request.js';
import { getTraceAuxiliary, setTraceAuxiliary } from '../trace/store.js';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { RouterConfig, TraceEntry } from '@routerly/shared';
import { PASSTHROUGH_MODEL_ID, forwardedFormat, requestTypeFromPath } from '@routerly/shared';
import type { RequestType } from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { trackUsage, type TrackUsageParams } from '../usage/tracker.js';
import type { RequestToken } from '../auth/request-token.js';
import { appendActivity } from '../usage/activity.js';
import { checkGuardrails } from '../guardrails/guardrails.js';
import type { GuardrailRouterCtx } from '../guardrails/guardrails.js';
import { judgeLayers, mergePolicies, scrubMessages, scrubText } from '../pii/piiScrubber.js';
import { requestSegments, responseSegments, type TextSegment } from '../guardrails/request-text.js';
import { checkRequest, protocolRefusal, requestRefusal } from '../guardrails/request-check.js';
import { UNREADABLE_CODE, judgedSegments, readRequest, textChecks, unreadableMessage, type UnreadableReason } from './inspect.js';
import { REVERSIBLE_UNSUPPORTED_MESSAGE, reversiblePiiActive } from '../pii/reversible.js';
import { wrapWithStreamingScrubber, wrapWithResponseGuardrail } from '../reverse-proxy/helpers.js';
import type { ProxyContext } from '../reverse-proxy/context.js';
import { isActive, privacyRefusal, resolvePrivacyRequirements } from '../routing/privacy.js';
import { startTrace, correlationIdFrom } from '../trace/index.js';
import { toolUsageFlags } from '../routing/request-content.js';
import { classifyUpstreamError } from '../resilience/classifier.js';
import { applyProfiles } from '../routing/profiles/store.js';

/** Where the raw forward reports what it did. `finish` is set only when the caller owns the trace (slug lane). */
export interface PassthroughTrace {
  traceId: string;
  /** Turn already computed by the pipeline that fell back to this lane. */
  taskId?: string;
  emit: (entry: TraceEntry) => void;
  finish?: () => void;
}

/** What the pipeline already decided on the request side, when it falls back to this lane (RLY-613). */
export interface PassthroughJudged {
  /** Log-only rule that triggered, for the usage record. */
  guardrailTriggered?: string;
  /** PII types the pipeline already redacted from the body. */
  piiRedacted?: string[];
}

/**
 * RTR-03 Passthrough: forwards the client's own upstream credential
 * byte-for-byte to the real OpenAI/Anthropic endpoint. No Routerly auth (see
 * modules/auth/auth.ts skip-list), no model resolution — the router only
 * selects which upstream family to hit and, optionally, which
 * guardrails/PII policy to apply on top.
 */

// NOT authorization/x-api-key — RTR-03 forwards the client's own credential
// untouched, unlike the model-execution passthrough.ts which swaps it out.
// `expect` is stripped too: Node's global fetch (undici) throws
// NotSupportedError on `Expect: 100-continue`, some client stacks add it
// automatically for larger bodies. Forwarding fails outright without this,
// so dropping it here is what lets those clients reach the real upstream at
// all — undici handles the body correctly without the header being present.
const HOP_BY_HOP_REQUEST = new Set(['host', 'content-length', 'connection', 'expect']);
const HOP_BY_HOP_RESPONSE = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection']);

const ANTHROPIC_BASE = 'https://api.anthropic.com';
const OPENAI_BASE = 'https://api.openai.com';

interface FamilyMatch {
  family: 'anthropic' | 'openai';
  base: string;
  requestType: RequestType;
}

/** Path-shape-only family detection — no model, no provider config to consult. */
function resolveFamily(path: string): FamilyMatch | null {
  if (path === '/v1/messages' || path.startsWith('/v1/messages/')) {
    return { family: 'anthropic', base: ANTHROPIC_BASE, requestType: 'chat' };
  }
  const requestType = requestTypeFromPath(path);
  if (requestType) return { family: 'openai', base: OPENAI_BASE, requestType };
  return null;
}

/** Minimal SSE line parser for OpenAI-shaped streams: `data: {json}\n\n`, terminated by `data: [DONE]`. */
async function* parseOpenAISSE(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = Readable.fromWeb(body as never);
  let buffer = '';
  for await (const chunk of reader) {
    buffer += (chunk as Buffer).toString('utf8');
    let sep: number;
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const line = frame.split('\n').find((l) => l.startsWith('data:'));
      if (!line) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') return;
      try { yield JSON.parse(payload); } catch { /* not a JSON chunk — ignore, wire-transparency has no place to put it anyway */ }
    }
  }
}

function serializeOpenAISSE(chunk: unknown): string {
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/**
 * Raw-forward logic shared by the unauthenticated `/passthrough/:slug/*` route and
 * `routing/index.ts`'s authenticated-lane fallback (RTR-03/PR-E). `requestHeaders` is
 * consumed the same way regardless of caller: lower-cased and hop-by-hop-filtered
 * here, so neither caller needs to pre-normalize its own headers object.
 *
 * `path` may carry a trailing `?query` (as `/passthrough/:slug/*`'s own route derives
 * it from `request.url`, byte-for-byte preserved by this extraction) — family
 * resolution below always matches against the query-stripped form, while the
 * upstream target URL forwards `path` verbatim, query string included.
 */
export async function forwardPassthroughRaw(
  router: RouterConfig,
  path: string,
  method: string,
  requestHeaders: Record<string, unknown>,
  body: Buffer | undefined,
  reply: FastifyReply,
  log: FastifyBaseLogger,
  token: RequestToken | undefined,
  trace?: PassthroughTrace,
  /** Called once the provider accepted the request (2xx), before the answer reaches the client (ROUT-1069). */
  onAccepted?: () => void,
  /** Set when the request side was already judged: the request rules are not run a second time. */
  judged?: PassthroughJudged,
): Promise<void> {
  let taskId: string | undefined;
    const pathOnly = path.includes('?') ? path.slice(0, path.indexOf('?')) : path;
    const match = resolveFamily(pathOnly);
    // Every outcome ends in `track`: the usage record carries the trace id, and the
    // trace (when this lane owns it) closes only once the record is handed over.
    // Metadata only: the query string, headers and body never enter the trace.
    const emit = (message: string, details: Record<string, unknown>): void =>
      trace?.emit({ panel: 'passthrough', message, details });
    // `passthrough:outcome` repeats the usage record's verdict in the trace, so the
    // recap reports the same ok/error/blocked the usage shows (ROUT-667).
    const track = (params: Omit<TrackUsageParams, 'token'>): void => {
      emit('passthrough:outcome', {
        outcome: params.outcome, modelId: params.modelId,
        ...(params.blockedBy ? { blockedBy: params.blockedBy } : {}),
      });
      // The usage block of the answer is not read here: no tokens and no cache fields, only the turn.
      void trackUsage({ ...params, token, ...(taskId ? { taskId } : {}), ...(trace ? { traceId: trace.traceId } : {}) })
        .catch(() => {})
        .finally(() => trace?.finish?.());
    };
    emit('passthrough:request', { method, path: pathOnly, family: match?.family ?? 'unknown' });
    if (!match) {
      // Not a model call: no usage record, but the attempt shows up in the timeline
      // (method + path only — no query string, headers or body; ROUT-563).
      void appendActivity({
        kind: 'proxy', outcome: 'error', durationMs: 0, name: `${method} ${pathOnly}`, status: 400,
        routerId: router.id, errorMessage: 'unrecognized_wire_format',
      }).catch(() => {});
      emit('passthrough:error', { error: 'unrecognized_wire_format', status: 400 });
      emit('passthrough:outcome', { outcome: 'error' });
      trace?.finish?.();
      reply.code(400).send({
        error: 'unrecognized_wire_format',
        message: 'Could not match this request to a known upstream wire format',
      });
      return;
    }
    const { family, base, requestType } = match;

    // The client's own credential goes straight to the real endpoint: Routerly cannot see its plan,
    // region or retention, so under active privacy requirements this destination is never eligible.
    if (isActive(await resolvePrivacyRequirements(router))) {
      log.warn({ routerId: router.id }, 'passthrough refused: router has privacy requirements');
      trace?.emit({ panel: 'router-request', message: 'privacy:blocked', details: { modelId: PASSTHROUGH_MODEL_ID, reasons: ['passthrough_unverifiable'] } });
      emit('passthrough:outcome', { outcome: 'blocked', blockedBy: 'privacy' });
      trace?.finish?.();
      const refusal = privacyRefusal(family);
      reply.code(refusal.status).send(refusal.body);
      return;
    }

    const targetUrl = base + path;

    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(requestHeaders)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_REQUEST.has(lower)) continue;
      headers[lower] = Array.isArray(value) ? value.join(', ') : String(value);
    }

    const hasBody = body !== undefined;

    // Best-effort JSON parse for model id / guardrails / PII / usage — a parse
    // failure never blocks forwarding (EC2: malformed body goes out as-is).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let parsed: any;
    if (hasBody && body) {
      try { parsed = JSON.parse(body.toString('utf8')); } catch { parsed = undefined; }
    }
    const modelId: string = typeof parsed?.model === 'string' ? parsed.model : 'unknown';
    // From the body as received, before any redaction.
    taskId = trace?.taskId ?? turnTaskId(router.id, token?.id, parsed);
    const isStream = parsed?.stream === true;
    // A request with tools is scored as its own class by health (ROUT-1128).
    const toolFlag = toolUsageFlags(parsed);

    const auxiliary = trace ? getTraceAuxiliary(trace.traceId) : undefined;
    const guardrailPctx: GuardrailRouterCtx = { routerId: router.id, router, ...(auxiliary ? { auxiliary } : {}) };
    let outBody: Buffer | undefined = hasBody ? body : undefined;
    let piiRedactedRequest: string[] = judged?.piiRedacted ?? [];
    let guardrailTriggeredName: string | undefined = judged?.guardrailTriggered;
    let blockedBy: string | undefined;

    // ---- Request-side guardrails + PII (both families — request.preprocess has no protocol gate on a plain Router) ----
    const checks = textChecks(router);

    /** A request this lane does not let out: said in the protocol of the path, recorded and traced. */
    const refuse = (code: string, message: string): void => {
      track({
        routerId: router.id, modelId, inputTokens: 0, outputTokens: 0, latencyMs: 0,
        outcome: 'blocked', blockedBy: code, errorMessage: code, callType: 'guardrail', requestType,
      });
      const refusal = protocolRefusal(pathOnly, 422, code, message);
      reply.code(refusal.status).send(refusal.body);
    };
    const unreadable = (reason: UnreadableReason): void => {
      trace?.emit({ panel: 'request', message: 'passthrough:unreadable', details: { reason, method, path: pathOnly } });
      refuse(UNREADABLE_CODE, unreadableMessage(method, pathOnly, reason));
    };

    // A compressed body is not read: refused wherever something here would have to read it. The answer
    // is checked on chat completions only.
    const encoding = String(requestHeaders['content-encoding'] ?? '').trim().toLowerCase();
    if (!judged && hasBody && encoding && encoding !== 'identity'
      && (checks.request || (checks.response && pathOnly.toLowerCase().includes('/chat/completions')))) {
      return unreadable('body_compressed');
    }

    // Rerank keeps its text in `query` and `documents`, which the forwarded formats table reads.
    let segments: TextSegment[] = [];
    if (requestType === 'rerank' && checks.request && hasBody && !judged) {
      const format = forwardedFormat('POST', '/v1/rerank')!;
      const read = await readRequest(format, headers['content-type'], headers['content-encoding'], body);
      if ('unreadable' in read) return unreadable(read.unreadable);
      segments = judgedSegments(format, read);
    } else {
      segments = requestSegments(parsed);
    }

    // Refused before any judge is called: this lane cannot restore what a reversible policy masks.
    if (reversiblePiiActive(router) && (Array.isArray(parsed?.messages) || segments.length > 0)) {
      return refuse('pii_reversible_unsupported', REVERSIBLE_UNSUPPORTED_MESSAGE);
    }

    // Every body that carries text is judged, by the reader and the check the pipeline uses.
    // ponytail: prompt-injection steering (buildRequestInjection) is a plain-Router
    // guardrails feature too, deliberately not wired here — Task 3 scope named
    // checkGuardrails/scrubMessages/StreamingScrubber only. Add if Passthrough
    // needs injection parity.
    let blockMessage = '';
    if (parsed && router.guardrails && !judged) {
      const result = await checkRequest({
        segments,
        piiLayers: judgeLayers(router.pii?.policies),
        guardrails: router.guardrails,
        pctx: { ...guardrailPctx, ...(trace ? { traceId: trace.traceId, emit: trace.emit } : {}) },
        log,
      });
      if (result.triggered) {
        blockMessage = result.message;
        if (result.block) blockedBy = result.triggered;
        else if (result.log) guardrailTriggeredName = result.triggered;
      }
    }
    if (parsed && Array.isArray(parsed.messages)) {
      if (!blockedBy && router.pii?.policies?.length) {
        const effective = mergePolicies(router.pii.policies, 'input');
        if (effective.entities?.length || effective.customPatterns?.length) {
          const { messages, redacted } = scrubMessages(parsed.messages, effective);
          if (redacted.length > 0) {
            piiRedactedRequest = [...new Set([...piiRedactedRequest, ...redacted])];
            parsed = { ...parsed, messages };
            outBody = Buffer.from(JSON.stringify(parsed));
          }
        }
      }
    }

    if (blockedBy) {
      const refusal = requestRefusal({ endpoint: pathOnly, stream: isStream, id: randomUUID(), model: modelId, request: parsed, message: blockMessage });
      emit('passthrough:blocked', { modelId, blockedBy });
      track({
        routerId: router.id, modelId, inputTokens: 0, outputTokens: 0, latencyMs: 0,
        outcome: 'blocked', blockedBy, requestType, ...toolFlag,
        ...(piiRedactedRequest.length ? { piiRedacted: piiRedactedRequest } : {}),
      });
      reply.code(refusal.status);
      if (refusal.stream) reply.type('text/event-stream').send(Readable.from(refusal.events));
      else reply.send(refusal.body);
      return;
    }

    const startedAt = Date.now();
    let upstream: Response;
    try {
      upstream = await fetch(targetUrl, {
        method,
        headers,
        ...(outBody !== undefined ? { body: outBody, duplex: 'half' } : {}),
      } as RequestInit);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'upstream request failed';
      log.error({ err, url: targetUrl }, 'passthrough upstream error');
      emit('passthrough:error', { error: 'upstream_error', status: 502, durationMs: Date.now() - startedAt });
      track({
        routerId: router.id, modelId, inputTokens: 0, outputTokens: 0,
        latencyMs: Date.now() - startedAt, outcome: 'error', errorMessage: message, errorStatus: 502, requestType, ...toolFlag,
        ...(piiRedactedRequest.length ? { piiRedacted: piiRedactedRequest } : {}),
      });
      reply.code(502).send({ error: 'upstream_error', message });
      return;
    }

    if (upstream.status < 300) onAccepted?.();
    upstream.headers.forEach((value, key) => {
      if (!HOP_BY_HOP_RESPONSE.has(key.toLowerCase())) reply.header(key, value);
    });
    reply.code(upstream.status);
    emit('passthrough:upstream', { status: upstream.status, durationMs: Date.now() - startedAt, modelId, stream: isStream });

    // Response-side guardrails/PII: OpenAI-lane only, matching the plain-Router
    // asymmetry (modules/guardrails/index.ts, modules/pii/index.ts — Anthropic
    // response processors are gated off by design, "routes/anthropic.ts has
    // none"). Passthrough matches that parity rather than adding new coverage.
    const piiOutput = family === 'openai' && router.pii?.policies?.length ? mergePolicies(router.pii.policies, 'output') : undefined;
    const wantsOutputPii = !!piiOutput && ((piiOutput.entities?.length ?? 0) > 0 || (piiOutput.customPatterns?.length ?? 0) > 0);
    const wantsOutputGuardrail = family === 'openai' && !!router.guardrails;
    const contentType = upstream.headers.get('content-type') ?? '';

    // The provider's own 400 on a request with tools is not a model outage. The error body is read
    // from a clone, so the client still receives the upstream bytes.
    let failedFlag = toolFlag;
    if (toolFlag.withTools && upstream.status === 400) {
      const errorBody: unknown = await upstream.clone().json().catch(() => undefined);
      failedFlag = toolUsageFlags(parsed, classifyUpstreamError(new Error('Upstream returned 400'), { status: 400, body: errorBody }));
    }

    const finalizeUsage = (outcome: 'success' | 'error' | 'blocked', extra?: { redacted?: string[]; blockedBy?: string }) => {
      track({
        routerId: router.id, modelId, inputTokens: 0, outputTokens: 0,
        latencyMs: Date.now() - startedAt, outcome, requestType, ...(outcome === 'error' ? { errorStatus: upstream.status, ...failedFlag } : toolFlag),
        ...(extra?.blockedBy ? { blockedBy: extra.blockedBy } : {}),
        ...(!extra?.blockedBy && guardrailTriggeredName ? { guardrailTriggered: guardrailTriggeredName } : {}),
        ...((piiRedactedRequest.length || extra?.redacted?.length)
          ? { piiRedacted: [...new Set([...piiRedactedRequest, ...(extra?.redacted ?? [])])] }
          : {}),
      });
    };

    if (!upstream.body) {
      finalizeUsage(upstream.status < 400 ? 'success' : 'error');
      reply.send();
      return;
    }

    if (!wantsOutputPii && !wantsOutputGuardrail) {
      finalizeUsage(upstream.status < 400 ? 'success' : 'error');
      reply.send(Readable.fromWeb(upstream.body as never));
      return;
    }

    // From here on: guardrails and/or PII are configured for this router's response side.
    const fakeCtx = { traceId: randomUUID(), request: { model: modelId }, blockedBy: undefined } as unknown as ProxyContext;

    if (!isStream && contentType.includes('application/json')) {
      const buf = Buffer.concat(await collectStream(upstream.body));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let json: any;
      try { json = JSON.parse(buf.toString('utf8')); } catch { json = undefined; }
      const content = json?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') {
        finalizeUsage(upstream.status < 400 ? 'success' : 'error');
        reply.send(buf);
        return;
      }
      let text = content;
      let redacted: string[] = [];
      if (wantsOutputPii && piiOutput) {
        const scrub = scrubText(text, piiOutput);
        text = scrub.text; redacted = scrub.found;
      }
      let responseBlockedBy: string | undefined;
      let responseLoggedOnly: string | undefined;
      if (wantsOutputGuardrail && router.guardrails) {
        const result = await checkGuardrails('response', responseSegments(text), router.guardrails, guardrailPctx, log);
        if (result.triggered) {
          if (result.block) responseBlockedBy = result.triggered;
          else if (result.log) responseLoggedOnly = result.triggered;
        }
      }
      if (responseBlockedBy) {
        json.choices[0].message.content = '';
        json.choices[0].finish_reason = 'content_filter';
      } else if (redacted.length > 0) {
        json.choices[0].message.content = text;
      }
      guardrailTriggeredName = responseLoggedOnly ?? guardrailTriggeredName;
      finalizeUsage(responseBlockedBy ? 'blocked' : (upstream.status < 400 ? 'success' : 'error'), { redacted, ...(responseBlockedBy ? { blockedBy: responseBlockedBy } : {}) });
      reply.send(Buffer.from(JSON.stringify(json)));
      return;
    }

    if (isStream && contentType.includes('text/event-stream')) {
      let iter: AsyncIterable<unknown> = parseOpenAISSE(upstream.body as never);
      if (wantsOutputPii && piiOutput) iter = wrapWithStreamingScrubber(iter, piiOutput, fakeCtx);
      if (wantsOutputGuardrail) iter = wrapWithResponseGuardrail(iter, router, guardrailPctx, log, fakeCtx);
      // finalizeUsage must run after the stream is fully drained: fakeCtx.blockedBy
      // is only set (by wrapWithResponseGuardrail) once the buffered guardrail
      // check completes, which happens mid-iteration, not before it starts.
      const out = (async function* (): AsyncGenerator<string> {
        try {
          for await (const chunk of iter) yield serializeOpenAISSE(chunk);
          yield 'data: [DONE]\n\n';
        } finally {
          finalizeUsage(fakeCtx.blockedBy ? 'blocked' : (upstream.status < 400 ? 'success' : 'error'), fakeCtx.blockedBy ? { blockedBy: fakeCtx.blockedBy } : undefined);
        }
      })();
      reply.send(Readable.from(out));
      return;
    }

    // Neither a recognized JSON nor SSE response shape (e.g. a binary/other
    // content-type on an OpenAI-family path) — no place to apply guardrails/PII,
    // forward untouched.
    finalizeUsage(upstream.status < 400 ? 'success' : 'error');
    reply.send(Readable.fromWeb(upstream.body as never));
}

/** This lane skips the pipeline: it recognises an accessory request itself (ROUT-1110). A body that is not JSON is work. */
function markAccessory(trace: PassthroughTrace, headers: Record<string, unknown>, body: Buffer): void {
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString('utf8')); } catch { return; }
  const found = recognizeAuxiliary(headers, parsed);
  if (!found) return;
  setTraceAuxiliary(trace.traceId, found.kind);
  trace.emit(auxiliaryTraceEntry(found));
}

export const routerPassthroughRoutes: FastifyPluginAsync = async (fastify) => {
  // Raw bytes in — Fastify's default JSON parser would 400 a malformed/empty
  // body before this handler ever runs, which breaks EC2 ("forward as-is").
  // Scoped to this plugin only (Fastify content-type parsers are per-instance).
  const rawParser = (_req: unknown, body: Buffer, done: (err: null, body: Buffer) => void) => done(null, body);
  fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, rawParser);
  fastify.addContentTypeParser('*', { parseAs: 'buffer' }, rawParser);

  // Unauthenticated and raw-forward only: it never enters the proxy pipeline, so the router's
  // `exceptions` (routed to a model paid with Routerly's credentials) are never evaluated here.
  fastify.all('/passthrough/:slug/*', async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const rest = (request.params as Record<string, string>)['*'] ?? '';
    const search = request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : '';
    const path = `/${rest}${search}`;

    const routers = await readConfig('routers');
    const router = routers.find((r: RouterConfig) => r.kind === 'passthrough' && r.slug === slug);
    if (!router) {
      return reply.code(404).send({ error: 'not_found', message: 'No passthrough router at this path' });
    }

    const rawBody = Buffer.isBuffer(request.body) ? request.body : undefined;
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && rawBody !== undefined && rawBody.length > 0;

    // This lane never enters the pipeline, so it opens (and closes) its own trace;
    // without a kernel bus (bare test apps) it simply runs untraced.
    const events = fastify.kernel?.events;
    const correlationId = correlationIdFrom(request.headers);
    const trace = events ? startTrace(events, { routerId: router.id, phase: 'passthrough', ...(correlationId ? { correlationId } : {}) }) : undefined;
    if (trace && hasBody) markAccessory(trace, request.headers, rawBody);
    // The unauthenticated lane applies the security switch and bound profile too (ROUT-924), as the pipeline does.
    await forwardPassthroughRaw(await applyProfiles(router), path, request.method, request.headers, hasBody ? rawBody : undefined, reply, request.log, undefined, trace);
    return reply;
  });
};

async function collectStream(body: ReadableStream<Uint8Array>): Promise<Buffer[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of Readable.fromWeb(body as never)) chunks.push(chunk as Buffer);
  return chunks;
}
