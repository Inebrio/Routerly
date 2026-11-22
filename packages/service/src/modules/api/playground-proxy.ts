import type { FastifyPluginAsync } from 'fastify';
import { Readable } from 'node:stream';
import { readConfig, effectivePort } from '../config/loader.js';

/**
 * Playground without copy/paste (ROUT-589): the dashboard picks a router and sends the chat
 * request here with its own session; the service adds one of the router's tokens and forwards
 * to the local gateway. The token never leaves the service (not in DOM, history, network or logs).
 * Permissions: `router:read` + `token:read` (who may see tokens); router scope is enforced by
 * the global /api/routers/:id guard.
 */
export const playgroundProxyRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Params: { id: string }; Body: unknown }>('/api/routers/:id/playground/chat/completions', async (req, reply) => {
    const perms = req.dashUser?.permissions ?? [];
    for (const perm of ['router:read', 'token:read'] as const) {
      if (!perms.includes(perm)) return reply.status(403).send({ error: 'Forbidden', message: `Required permission: ${perm}` });
    }
    const router = (await readConfig('routers')).find(r => r.id === req.params.id);
    if (!router) return reply.status(404).send({ error: 'router_not_found', message: 'Router not found' });
    const now = Date.now();
    const token = (router.tokens ?? []).find(t => !t.expiresAt || Date.parse(t.expiresAt) > now);
    if (!token) {
      return reply.status(422).send({ error: 'router_has_no_token', message: 'This router has no valid token: create one in its Tokens tab to use it in the playground.' });
    }

    const settings = await readConfig('settings');
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: `Bearer ${token.token}` };
    for (const h of ['x-routerly-trace', 'x-routerly-capture'] as const) {
      const v = req.headers[h];
      if (typeof v === 'string') headers[h] = v;
    }
    const controller = new AbortController();
    req.raw.on('close', () => controller.abort());
    let upstream: Response;
    try {
      upstream = await fetch(`http://127.0.0.1:${effectivePort(settings)}/v1/chat/completions`, {
        method: 'POST', headers, body: JSON.stringify(req.body), signal: controller.signal,
      });
    } catch {
      return reply.status(502).send({ error: 'gateway_unreachable', message: 'The local gateway did not answer' });
    }
    reply.status(upstream.status).header('content-type', upstream.headers.get('content-type') ?? 'application/json');
    if (!upstream.body) return reply.send();
    return reply.send(Readable.fromWeb(upstream.body as never));
  });
};
