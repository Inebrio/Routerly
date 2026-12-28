import type { FastifyRequest } from 'fastify';
import type { Limit, OrchestratorCandidateRef, RouterConfig, RouterKind } from '@routerly/shared';
import { describeEffectiveRouting } from '../routing/profiles/store.js';
import { routerRoutingWarnings, routingWarningsContext, type RoutingWarningsContext } from '../routing/routing-warnings.js';
import { routerSwitchView } from './router-switches.js';
import { memberRevision, routerRevision, tokenRevision } from './revision.js';

/**
 * The one wire shape of a router (ROUT-1112): `GET /api/routers`, `GET`, `POST` and `PUT /api/routers/:id` and
 * `PUT /api/routers/:id/profiles` all answer with it, so a field derived at read time (`effectiveRouting`,
 * `routingWarnings`) is on every one of them.
 */

/**
 * Resolves an Orchestrator's stored candidates (routerId/limits) to the wire
 * shape `{routerId, name, limits?}` — no other field of the candidate Router
 * is ever included (AC7). Array order is preserved and is the sole priority
 * signal; no numeric field is added or returned.
 */
export function resolveCandidatesForResponse(
  candidates: OrchestratorCandidateRef[] | undefined,
  routers: RouterConfig[],
): { routerId: string; name: string; limits?: Limit[] }[] {
  return (candidates ?? []).map(c => ({
    routerId: c.routerId,
    name: routers.find(r => r.id === c.routerId)?.name ?? c.routerId,
    ...(c.limits !== undefined ? { limits: c.limits } : {}),
  }));
}

/**
 * What the routing warnings of one request read, built once: the connections and the routable models, and whether the
 * caller may read the model registry (`model:read`): without it a suggestion can only be one of the router's own targets.
 */
export function routerResponseContext(req: FastifyRequest): Promise<RoutingWarningsContext> {
  return routingWarningsContext(req.dashUser?.permissions.includes('model:read') === true);
}

/**
 * Shapes a router for the wire: strips raw token values, and opacity-limits
 * an Orchestrator's candidates via {@link resolveCandidatesForResponse}.
 * Non-orchestrators never expose a raw `candidates` array even if one is
 * somehow stored. `routingWarnings` and `effectiveRouting` are derived here, never stored.
 */
export async function toRouterResponse(router: RouterConfig, routers: RouterConfig[], warningsContext: RoutingWarningsContext, showTokens = true): Promise<Record<string, unknown>> {
  const revision = routerRevision(router); // of the stored router, before the view below adds defaults
  // A stored copy of a derived field (hand-edited file, old write) is never echoed back.
  const { candidates, routingWarnings: _stored, effectiveRouting: _storedEffective, ...rest } = router;
  const kind: RouterKind = router.kind ?? 'router';
  return {
    ...rest,
    revision,
    kind,
    // ROUT-923: always explicit, so clients never guess what an absent field means.
    optimizersEnabled: router.optimizersEnabled === true,
    // ROUT-924: always explicit; only `true` runs guardrails and PII.
    securityEnabled: router.securityEnabled === true,
    // RLY-702: always explicit, like the security switch it belongs to.
    forwardUnreadableRequests: router.forwardUnreadableRequests === true,
    // ROUT-1075: always explicit; absent reads as false.
    keepModelInToolLoop: router.keepModelInToolLoop === true,
    // ROUT-1093: always explicit, like the switches around it; absent reads as false.
    quotaPriority: router.quotaPriority === true,
    // ROUT-1149: always explicit, under both names; absent reads as not inhibited.
    ...routerSwitchView(router),
    ...(kind === 'router' ? { effectiveRouting: await describeEffectiveRouting(router) } : {}),
    // ROUT-1112: [] = nothing to say; absent on an orchestrator, which serves no model itself.
    ...(kind !== 'orchestrator' ? { routingWarnings: await routerRoutingWarnings(router, warningsContext) } : {}),
    tokens: showTokens ? router.tokens?.map(t => ({ ...t, token: undefined, revision: tokenRevision(t) })) || [] : [],
    ...(router.members ? { members: router.members.map(m => ({ ...m, revision: memberRevision(m) })) } : {}),
    ...(kind === 'orchestrator' ? { candidates: resolveCandidatesForResponse(candidates, routers) } : {}),
  };
}
