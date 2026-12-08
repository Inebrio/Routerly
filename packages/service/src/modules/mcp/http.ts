import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js'
import { extractRouterToken } from '../auth/auth.js'
import { MCP_TOOLS } from '../../core/tokens.js'
import { buildMcpServer } from './server.js'
import { buildAuthContext } from './auth-context.js'

/**
 * MCP Streamable HTTP entrypoint at POST /mcp.
 *
 * This route is self-authenticating (authPlugin's preHandler skips /mcp): it
 * resolves the caller's personal MCP token itself, rejects on missing token
 * (401) or expired/unknown token (401), then hands off to the SDK's
 * StreamableHTTPServerTransport. It attaches an `AuthInfo` to the raw Node
 * request as `req.auth` before the handoff, the shape buildMcpServer's handlers
 * read via `extra.authInfo` (see server.ts toAuthContext). Transport and Server
 * are built fresh per request: stateless mode (no sessionIdGenerator) has no
 * persistent state to reuse, and each request is an independent authenticated
 * call.
 */
export const mcpHttpRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/mcp', async (request, reply) => {
    const incomingToken = extractRouterToken(request.headers)
    if (!incomingToken) {
      return reply.status(401).send({
        error: 'unauthorized',
        message: 'Missing or invalid Authorization header. Expected: Bearer <mcp-token>',
      })
    }

    const resolved = await buildAuthContext(incomingToken)
    if ('error' in resolved) {
      return reply.status(401).send({ error: 'unauthorized', message: resolved.error })
    }

    const container = fastify.kernel.container
    const registry = container.resolve(MCP_TOOLS)
    // Internal API calls carry this request's origin, so addresses they compute (detectedUrl, gateway endpoints) are the client's.
    const origin = Object.fromEntries(['host', 'x-forwarded-proto', 'x-forwarded-host'].flatMap((h) => (typeof request.headers[h] === 'string' ? [[h, request.headers[h] as string]] : [])))
    const server = buildMcpServer(registry, (options) => fastify.inject({ ...options, headers: { ...origin, ...options.headers } }))
    const transport = new StreamableHTTPServerTransport({
      // Omitting sessionIdGenerator selects stateless mode (no session tracking).
      // enableJsonResponse returns a plain JSON HTTP response instead of an SSE
      // stream (simple request/response). sessionIdGenerator is left off rather
      // than set to undefined to satisfy exactOptionalPropertyTypes.
      enableJsonResponse: true,
    })

    const auth: AuthInfo = {
      token: incomingToken,
      clientId: resolved.context.user.id,
      scopes: resolved.context.permissions,
      extra: { mcpContext: resolved.context },
    }
    ;(request.raw as typeof request.raw & { auth?: AuthInfo }).auth = auth

    // handleRequest writes directly to the raw Node response, so Fastify must
    // release the reply. Pass Fastify's already-parsed body as parsedBody.
    reply.hijack()
    // SDK-boundary cast: the concrete transport's optional members (onclose?)
    // trip exactOptionalPropertyTypes against connect()'s Transport param.
    await server.connect(transport as Parameters<typeof server.connect>[0])
    await transport.handleRequest(request.raw, reply.raw, request.body)
  })

  // Explicit "no OAuth here" answers (ROUT-1285). Recent MCP SDKs and
  // mcp-remote probe these discovery endpoints after a 401 and open the
  // browser when they get a live response; Routerly serves none, so each
  // answers 404 with a stable code immediately. Registered before the global
  // catch-all (passthroughHandler), which would answer HTML 404 instead.
  const oauthUnsupported = (_request: FastifyRequest, reply: FastifyReply) =>
    reply.status(404).send({
      error: 'mcp_oauth_unsupported',
      message: 'Routerly does not offer an OAuth flow for the MCP server. Authenticate with a personal MCP token in the Authorization header.',
    })
  fastify.get('/.well-known/oauth-protected-resource', oauthUnsupported)
  fastify.get('/.well-known/oauth-protected-resource/mcp', oauthUnsupported)
  fastify.get('/.well-known/oauth-authorization-server', oauthUnsupported)
  fastify.get('/.well-known/oauth-authorization-server/mcp', oauthUnsupported)
  fastify.get('/.well-known/openid-configuration', oauthUnsupported)
  fastify.get('/.well-known/openid-configuration/mcp', oauthUnsupported)
  fastify.get('/mcp/.well-known/openid-configuration', oauthUnsupported)
  fastify.get('/authorize', oauthUnsupported)
  fastify.post('/token', oauthUnsupported)
  fastify.post('/register', oauthUnsupported)
}
