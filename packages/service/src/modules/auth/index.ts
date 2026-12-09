import { defineModule } from '../../core/index.js';
import { AUTH } from '../../core/tokens.js';
import { signToken, verifyToken, createSessionToken, generateRawToken } from './jwt.js';
import { extractRouterToken, resolveRouterByToken } from './auth.js';
import { getEffectiveRoles } from './roles.js';
import { auditStoredTokens } from '../tokens/router-token.js';

/**
 * Auth module: owns the real auth implementation (jwt.ts, auth.ts, roles.ts)
 * and exposes it behind the AUTH DI token. The Fastify `authPlugin` default
 * export from auth.ts is registered directly in server.ts, not through this
 * token; other files still import jwt.ts/auth.ts/roles.ts directly by path.
 */
export const authModule = defineModule({
  manifest: { id: 'auth', version: '0.6.1', dependsOn: { config: '^0.6.1' } },
  register({ container }) {
    container.register(AUTH, {
      signToken,
      verifyToken,
      createSessionToken,
      generateRawToken,
      extractRouterToken,
      resolveRouterByToken,
      getEffectiveRoles,
    });
  },
  // Hand-edited routers.json / experiments.json bypass the routes' token checks: log what they let through (ROUT-1026).
  async start() {
    await auditStoredTokens().catch(err => console.error('[tokens] stored token check failed:', (err as Error).message));
  },
});
