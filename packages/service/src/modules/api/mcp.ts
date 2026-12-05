import type { FastifyPluginAsync } from 'fastify';
import type { McpToolAccessKind, Permission } from '@routerly/shared';
import { MCP_TOOLS } from '../../core/tokens.js';
import { readConfig } from '../config/loader.js';
import { toolAccess, toolAccessKind, toolPermissions } from '../mcp/access.js';
import type { McpToolEntry } from '../mcp/registry.js';
import { authorizeToken } from '../tokens/tokens.js';

/** Dashboard-facing view of a registry entry. Never exposes the handler or DI token. */
interface McpToolView {
  name: string;
  scope: 'read' | 'write';
  description: string;
  sourceModule: string;
  permission: string;
  alsoAllowed?: Permission[];
  access: McpToolAccessKind;
}

function toView(entry: McpToolEntry): McpToolView {
  return {
    name: entry.name,
    scope: entry.scope,
    description: entry.description,
    // The DI token key is the backing module marker (e.g. 'catalog.registry').
    sourceModule: entry.requires.key,
    permission: entry.permission,
    ...(entry.alsoAllowed ? { alsoAllowed: entry.alsoAllowed } : {}),
    access: toolAccessKind(entry),
  };
}

/**
 * Personal MCP surface, mounted inside apiRoutes so the JWT preHandler (which
 * populates req.dashUser) applies.
 *
 * MCP is per-user, not per-router, so these routes need no permission of their
 * own beyond being authenticated, like the rest of `/api/me`. Without a
 * `tokenId` the list holds the tools the caller's permissions open (`access`
 * says which tokens can use each); with one, exactly what `tools/list` returns
 * to that token of the caller.
 */
export const mcpApiRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get<{ Querystring: { tokenId?: string } }>('/api/me/mcp-tools', async (req, reply) => {
    // tryResolve, not resolve: mounting apiRoutes without a bootstrapped kernel
    // (some route tests) must yield an empty list, never throw.
    const entries = fastify.kernel?.container.tryResolve(MCP_TOOLS)?.ordered() ?? [];
    const { tokenId } = req.query;
    if (tokenId === undefined) {
      const permissions = req.dashUser?.permissions ?? [];
      return reply.send(entries.filter(e => toolPermissions(e).some(p => permissions.includes(p))).map(toView));
    }
    const user = (await readConfig('users')).find(u => u.id === req.dashUser?.id);
    const token = user?.accessTokens?.find(t => t.id === tokenId && t.audience === 'mcp');
    if (!user || !token) return reply.status(404).send({ error: 'token_not_found', message: 'MCP token not found' });
    const auth = await authorizeToken(user, token);
    // An unusable token has no list: say why instead of answering an empty one.
    if (!auth.ok) return reply.status(422).send({ error: 'token_expired', message: 'This MCP token has expired' });
    return reply.send(entries.filter(e => toolAccess(e, auth).status === 'ok').map(toView));
  });
};
