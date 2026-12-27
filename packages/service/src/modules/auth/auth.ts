import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { fastifyPlugin as fp } from 'fastify-plugin';
import type { RouterConfig, RouterToken } from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { touchLastUsed } from '../config/touch-last-used.js';
import { findAllByToken, warnDuplicateMatchOnce } from '../tokens/router-token.js';
import { emitEvent } from '../notifications/emitter.js';
import { applyProfiles } from '../routing/profiles/store.js';
import { resolveExperimentRequest } from '../experiments/resolve.js';
import { conversationPrefix } from '../experiments/rotation.js';
import { protocolError, protocolForUrl } from '../../lib/protocol-errors.js';
import type { RequestToken } from './request-token.js';

// Augment FastifyRequest to carry the resolved router and token
declare module 'fastify' {
  interface FastifyRequest {
    router: RouterConfig;
    /** Set on every authenticated request: the attribution (experiment, variant) travels with it. */
    token: RequestToken;
  }
}

/**
 * Extract the router token from the request headers, accepting either auth
 * style so SDK clients work drop-in (wire transparency, CLAUDE.md):
 *  - `Authorization: Bearer <token>` (OpenAI SDK), takes precedence;
 *  - `x-api-key: <token>` (Anthropic SDK).
 * Returns null if neither carries a usable token.
 */
export function extractRouterToken(
  headers: Record<string, string | string[] | undefined>,
): string | null {
  const authHeader = headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const t = authHeader.slice(7).trim();
    if (t) return t;
  }
  const apiKey = headers['x-api-key'];
  const key = Array.isArray(apiKey) ? apiKey[0] : apiKey;
  if (typeof key === 'string' && key.trim()) return key.trim();
  return null;
}

/**
 * Resolve a raw bearer token to its owning router and token entry.
 * Returns null if no router owns the token. Shared by the auth preHandler
 * and the pass-through proxy handler so both authenticate identically.
 */
export async function resolveRouterByToken(
  incomingToken: string,
): Promise<{ router: RouterConfig; token: RouterToken } | null> {
  const routers = await readConfig('routers');
  // Constant time (ROUT-1313): every stored token is compared, the loop never stops at the match.
  const hits = routers.flatMap(router => findAllByToken(router.tokens ?? [], incomingToken).map(token => ({ router, token })));
  if (hits.length === 0) return null;
  // The same value in an experiment is as much a duplicate as in two routers; the router still wins, as before.
  const experiments = await readConfig('experiments');
  const holders = [
    ...hits.map(h => `router ${h.router.id} token ${h.token.id}`),
    ...experiments.flatMap(e => findAllByToken(e.tokens ?? [], incomingToken).map(t => `experiment ${e.id} token ${t.id}`)),
  ];
  if (holders.length > 1) warnDuplicateMatchOnce(holders);
  return hits[0]!;
}

const authPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.decorateRequest('router', null as unknown as RouterConfig);
  fastify.decorateRequest('token', null as unknown as RequestToken);

  fastify.addHook('preHandler', async (request: FastifyRequest, reply) => {
    // Skip auth for non-LLM-proxy routes (health check, dashboard UI, dashboard API)
    const url = request.url;
    // /v1/models answers in Anthropic shape for Anthropic clients (anthropic-version header): so does its 401.
    const proto = () => (url.split('?')[0]!.startsWith('/v1/models') && request.headers['anthropic-version'] !== undefined ? 'anthropic' : protocolForUrl(url));
    // /mcp is self-authenticating (see modules/mcp/http.ts): it resolves the
    // router token and enforces the mcp scope itself, so skip the proxy auth here.
    // /passthrough/* authenticates nothing of its own (RTR-03): the client's own
    // upstream credential is forwarded byte-for-byte, never checked against a
    // Routerly-issued token.
    // The OAuth probe endpoints (mcpHttpRoutes) answer 404 mcp_oauth_unsupported
    // themselves; proxy auth must not 401 them first (ROUT-1285).
    // Decided on the matched route; a path with no route has only its address (the catch-all authenticates itself).
    const route = request.routeOptions.url ?? url;
    if (route === '/' || route === '/health' || route === '/metrics' || route.startsWith('/dashboard') || route.startsWith('/api/') || route.startsWith('/mcp') || route.startsWith('/passthrough/') || route.startsWith('/.well-known/') || route === '/authorize' || route === '/token' || route === '/register') return;

    const incomingToken = extractRouterToken(request.headers);
    if (!incomingToken) {
      return reply.status(401).send(protocolError(proto(), 401,
        'Missing or invalid Authorization header. Expected: Bearer <router-token>', 'invalid_api_key'));
    }

    const resolved = await resolveRouterByToken(incomingToken);
    if (resolved) {
      const { router, token } = resolved;

      // Enforce expiry
      if (token.expiresAt && new Date(token.expiresAt) < new Date()) {
        void emitEvent('auth.token_invalid', 'warning', { routerId: router.id, reason: 'expired' }, {});
        return reply.status(401).send(protocolError(proto(), 401, 'Token expired', 'token_expired'));
      }

      // lastUsedAt: fire-and-forget, at most once a minute per token (never blocks the request).
      touchLastUsed('routers', incomingToken, (routers, at) => {
        const entry = routers.find(p => p.id === router.id)?.tokens?.find(t => t.id === token.id);
        if (!entry) return false;
        entry.lastUsedAt = at;
        return true;
      });

      // Bound optimizer/security profiles are folded into the router once, here,
      // so every downstream consumer keeps reading router.optimizers /
      // .guardrails / .pii and needs no knowledge of profiles at all.
      request.router = await applyProfiles(router);
      request.token = token;
      return;
    }

    // Not a router token: it may be an experiment's own token, in which case
    // the experiment picks one of its variant routers and the request
    // continues as if that router's token had been used (T71).
    const body = request.body as { user?: unknown } | undefined;
    const experiment = await resolveExperimentRequest(incomingToken, {
      ...(typeof body?.user === 'string' ? { endUserId: body.user } : {}),
      ...(conversationPrefix(request.body) ? { conversationPrefix: conversationPrefix(request.body)! } : {}),
      ...(request.ip ? { ip: request.ip } : {}),
      ...(typeof request.headers['user-agent'] === 'string' ? { userAgent: request.headers['user-agent'] } : {}),
    });

    if (experiment) {
      if (experiment.status === 'expired') {
        void emitEvent('auth.token_invalid', 'warning', { experimentId: experiment.experiment.id, reason: 'expired' }, {});
        return reply.status(401).send(protocolError(proto(), 401, 'Token expired', 'token_expired'));
      }
      if (experiment.status === 'misconfigured') {
        return reply.status(503).send(protocolError(proto(), 503,
          `Experiment "${experiment.experiment.name}" has no variant pointing at an existing router.`, 'experiment_misconfigured'));
      }
      request.router = await applyProfiles(experiment.router);
      // A copy: the experiment's stored token never carries the runtime attribution (T71, ROUT-1121).
      request.token = { ...experiment.token, experiment: { id: experiment.experiment.id, variantId: experiment.variant.id, pick: experiment.pick } };
      return;
    }

    void emitEvent('auth.token_invalid', 'warning', { reason: 'not_found' }, {});
    return reply.status(401).send(protocolError(proto(), 401, 'Invalid router token.', 'invalid_api_key'));
  });
};

export default fp(authPlugin, { name: 'auth' });
