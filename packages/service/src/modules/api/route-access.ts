// The one place that says which access rule applies to a management API request.
// Every rule reads the route Fastify matched and its parsed parameters, never the
// text of the address. A route is authenticated unless it is listed here.

import type { FastifyRequest } from 'fastify';

/** Route pattern of the request, empty when no route matched. */
export const matchedRoute = (req: FastifyRequest): string => req.routeOptions.url ?? '';

/** Routes that need no sign-in. */
export const PUBLIC_ROUTES: ReadonlySet<string> = new Set([
  '/api/auth/login',
  '/api/auth/refresh',
  '/api/auth/2fa/verify',
  '/api/setup/status',
  '/api/setup/first-admin',
  // SSO login flow (ROUT-626)
  '/api/auth/sso/config',
  '/api/auth/sso/start',
  '/api/auth/sso/callback',
  '/api/auth/sso/device',
  '/api/auth/sso/device/lookup',
  '/api/auth/sso/device/token',
  '/api/auth/sso/exchange',
  '/api/auth/sso/login',
  // OAuth redirect from an MCP authorization server (ROUT-886)
  '/api/mcp-servers/oauth/callback',
]);

/** Public but reduced: a valid session gets the full payload, a stale token counts as anonymous (ROUT-408). */
export const isAuthOptionalRoute = (route: string) => route === '/api/system/info';

/** Routes with no authentication step for the permission guard to follow: it runs before them. */
export const isPreAuthRoute = (route: string) => route === '/api/auth/2fa/verify' || route.startsWith('/api/setup/');

/** Never blocked by the permission guard: sign-in, the status and fix routes (RTR-04), the inbox that reports the block. */
const GUARD_EXEMPT_ROUTES: ReadonlySet<string> = new Set([
  '/api/auth/login',
  '/api/auth/refresh',
  '/api/system/permissions',
  '/api/system/permissions/fix',
]);
export const isGuardExemptRoute = (route: string) => GUARD_EXEMPT_ROUTES.has(route) || route.startsWith('/api/notifications/inbox');

/** What a user without 2FA may still reach when 2FA is required. */
const MFA_ENROLMENT_ROUTES: ReadonlySet<string> = new Set([
  '/api/me',
  '/api/me/language',
  '/api/auth/2fa/setup',
  '/api/auth/2fa/confirm',
]);
export const isMfaEnrolmentRoute = (route: string) => MFA_ENROLMENT_ROUTES.has(route);

/** Tokens, credentials and 2FA are for dashboard sessions; a token may only read who it is. */
export function isClosedToTokens(method: string, route: string): boolean {
  if (route === '/api/me') return method !== 'GET';
  return route.startsWith('/api/me/') || route.startsWith('/api/auth/');
}

/** The router a request acts on, when the route names one in its path. */
export function routerIdOf(req: FastifyRequest): string | undefined {
  const route = matchedRoute(req);
  if (route !== '/api/routers/:id' && !route.startsWith('/api/routers/:id/')) return undefined;
  return (req.params as { id: string }).id;
}
