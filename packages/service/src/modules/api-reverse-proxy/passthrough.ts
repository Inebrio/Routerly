import type { FastifyReply, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import type { ModelConfig, RouterConfig } from '@routerly/shared';
import { requestTypeFromPath } from '@routerly/shared';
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
 */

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
): void {
  const requestType = requestTypeFromPath(path);
  if (!requestType) {
    void appendActivity({
      kind: 'proxy',
      outcome,
      durationMs: latencyMs,
      name: `${method} ${path}`,
      status,
      routerId,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(token?.id ? { tokenId: token.id } : {}),
    }).catch(() => {}); // ponytail: activity logging never blocks the proxied response
    return;
  }
  void trackUsage({
    routerId,
    model,
    inputTokens: 0,
    outputTokens: 0,
    latencyMs,
    outcome,
    requestType,
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    ...(outcome === 'error' ? { errorStatus: status } : {}),
    token,
    ...(taskId ? { taskId } : {}),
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
    router = resolved.router;
    callerToken = resolved.token;
  }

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
  const startedAt = Date.now();
  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, {
      method,
      headers,
      ...(body !== undefined ? { body, duplex: 'half' } : {}),
    } as RequestInit);
  } catch (err) {
    request.log.error({ err, url: targetUrl }, 'pass-through upstream error');
    trackPassthroughCall(router.id, model, method, path, 502, Date.now() - startedAt, 'error',
      err instanceof Error ? err.message : 'upstream request failed', callerToken, taskId);
    return reply.code(502).send({
      error: 'upstream_error',
      message: err instanceof Error ? err.message : 'upstream request failed',
    });
  }

  upstream.headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if (HOP_BY_HOP_RESPONSE.has(k)) return;
    // claude.ai cookies and Cloudflare headers are not the gateway's (ROUT-454).
    if (model.provider === 'anthropic-web' && !WEB_RESPONSE_HEADERS.has(k)) return;
    reply.header(key, value);
  });

  request.log.info(
    {
      passthrough: true,
      method,
      path,
      upstreamHost: new URL(targetUrl).host,
      status: upstream.status,
      routerId: router.id,
    },
    'pass-through',
  );

  // Latency is time to response headers: the body is streamed, not awaited.
  trackPassthroughCall(router.id, model, method, path, upstream.status, Date.now() - startedAt,
    upstream.status < 400 ? 'success' : 'error',
    upstream.status < 400 ? undefined : `upstream responded ${upstream.status}`,
    callerToken, taskId);

  reply.code(upstream.status);
  if (upstream.body) {
    return reply.send(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]));
  }
  return reply.send();
}
