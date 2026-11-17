import type { FastifyPluginAsync } from 'fastify';
import { MCP_TOOLS } from '../../core/tokens.js';
import type { McpToolEntry } from '../mcp/registry.js';

/** Dashboard-facing view of a registry entry. Never exposes the handler or DI token. */
interface McpToolView {
  name: string;
  scope: 'read' | 'write';
  description: string;
  sourceModule: string;
  permission: string;
}

function toView(entry: McpToolEntry): McpToolView {
  return {
    name: entry.name,
    scope: entry.scope,
    description: entry.description,
    // The DI token key is the backing module marker (e.g. 'catalog.registry').
    sourceModule: entry.requires.key,
    permission: entry.permission,
  };
}

/**
 * Personal MCP surface, mounted inside apiRoutes so the JWT preHandler (which
 * populates req.dashUser) applies.
 *
 * MCP is per-user, not per-router: a token grants exactly its owner's
 * permissions, so these routes need no permission of their own beyond being
 * authenticated, exactly like the rest of `/api/me`. The tool list is the list
 * the caller's own token would expose, filtered by the caller's permissions.
 */
export const mcpApiRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/me/mcp-tools', async (req, reply) => {
    // tryResolve, not resolve: mounting apiRoutes without a bootstrapped kernel
    // (some route tests) must yield an empty list, never throw.
    const registry = fastify.kernel?.container.tryResolve(MCP_TOOLS);
    const permissions = req.dashUser?.permissions ?? [];
    const view = (registry?.ordered() ?? [])
      .filter(e => permissions.includes(e.permission))
      .map(toView);
    return reply.send(view);
  });
};
