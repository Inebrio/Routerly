import type { FastifyReply, FastifyRequest } from 'fastify';

/** True when the caller may reach `routerId` (no assignment = every router). One rule for every management surface. */
export function inRouterScope(req: FastifyRequest, routerId: string | undefined): boolean {
  const ids = req.dashUser?.routerIds;
  return !ids || (!!routerId && ids.has(routerId));
}

export function notAssigned(reply: FastifyReply) {
  return reply.status(403).send({ error: 'router_not_assigned', message: 'Router not assigned to this user' });
}
